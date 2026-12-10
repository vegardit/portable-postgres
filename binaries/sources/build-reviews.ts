/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/** Derives all six updater reviews from one native Build and the tracked evidence on its tested base. */
import { appendFile, glob, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as z from "zod";
import { matchesReleaseSource, parseArtifactManifest } from "../artifact/artifact.ts";
import { parseReview, reviewFiles } from "../artifact/review.ts";
import {
  type ArtifactTarget,
  artifactTargets,
  extensionNames,
} from "../artifact/runtime-layout.ts";
import { readOptionalText } from "../files.ts";
import { repositoryPath, root } from "../paths.ts";
import { capture } from "../process.ts";
import { InvalidWindowsReceiptError, matchingReceipt } from "../windows/review-links.ts";
import { fetchSources, type Source } from "./sources.ts";
import { revisionFile, revisionPins } from "./git-pins.ts";
import { archiveUrl, type Upstream } from "./update.ts";
import { inspectUpdateCommit } from "./update-branch.ts";
import { refreshedReview, type SourceChange, type WindowsReceipts } from "./update-review.ts";
import {
  type ArchiveComparison,
  archiveFindings,
  approvedLicences,
  shippedNoticeFiles,
  UpdateStoppedError,
} from "./update-rules.ts";

// Only an assessment already present on the tested base can explain a substantive archive delta.
// Binding both digests prevents reusing a decision after a tag changes or a release is skipped.
const assessmentSchema = z.object({
  id: z.string().min(1),
  fromSha256: z.hash("sha256"),
  toSha256: z.hash("sha256"),
  releaseNotes: z.array(z.url({ protocol: /^https$/ })).min(1),
  evidence: z.string().trim().min(1),
});
type Assessment = z.infer<typeof assessmentSchema>;

const assessmentPath = "binaries/sources/reviewed-updates.json";
const parseAssessments = (text: string): Assessment[] =>
  z.array(assessmentSchema).parse(JSON.parse(text));

/** Checks proposed assessments in CI. Only the Git object on the tested base can authorize evidence reuse. */
export async function readCheckoutAssessments(
  file = join(root, assessmentPath),
): Promise<Assessment[]> {
  const text = await readOptionalText(file);
  return text === undefined ? [] : parseAssessments(text);
}

function baseAssessments(base: string): Assessment[] {
  if (!capture("git", ["ls-tree", "--name-only", base, "--", assessmentPath]).trim()) return [];
  return parseAssessments(revisionFile(root, base, assessmentPath));
}

/**
 * Compares both archives of every changed pin. A change that the rules stop comes back with its reasons
 * instead of an error, so that one run reports the reasons of all sources and all targets together.
 * `approved` holds, per source, the licenses that every target's review approves.
 */
export async function sourceChanges(
  previous: Source[],
  current: Source[],
  cache: string,
  assessments: readonly Assessment[] = [],
  approved: ReadonlyMap<string, readonly string[]> = new Map(),
): Promise<SourceChange[]> {
  if (!isDeepStrictEqual(previous.map(pin => pin.id), current.map(pin => pin.id))) {
    throw new Error("Source components changed");
  }
  const changes: SourceChange[] = [];
  const names: Readonly<Record<string, string>> = extensionNames;
  for (const [i, old] of previous.entries()) {
    const next = current[i]!;
    if (isDeepStrictEqual(old, next)) continue;
    if (!/^\d+(?:\.\d+)+$/.test(next.version) || !/^[a-f0-9]{64}$/.test(next.sha256)
      || old.version === next.version
      || next.url !== archiveUrl(old.upstream as Upstream, next.version)
      || !isDeepStrictEqual(next, {
        ...old,
        version: next.version,
        url: next.url,
        sha256: next.sha256,
      }))
    {
      throw new Error("Unexpected pin or license metadata change for " + old.id);
    }
    const before = (await fetchSources(cache, [old])).get(old.id)!;
    const after = (await fetchSources(cache, [next])).get(old.id)!;
    const comparison = JSON.parse(
      capture(process.platform === "win32" ? "python" : "python3", [
        join(root, "binaries/sources/compare-archives.py"),
        before,
        after,
        names[old.id] ?? "",
        old.version,
        next.version,
        JSON.stringify([...shippedNoticeFiles(old).keys()]),
        // Both texts of every changed license file and shipped notice come back in the output. The script
        // reads every file of both archives for license names, which takes minutes for the largest sources.
      ], { timeout: 900_000, maxBuffer: 256 * 1024 * 1024 }),
    ) as ArchiveComparison;
    const files = comparison.changed;
    const findings = archiveFindings(old, comparison, approved.get(old.id) ?? []);
    const pair = old.version + " (" + old.sha256 + ") to " + next.version + " (" + next.sha256
      + ")";
    let evidence = "Compared pinned source archives " + pair
      + ". All entries match after accounting for extension control versions and byte-identical versioned SQL renames.";
    let reasons = findings.reasons;
    if (files.length > 0 && reasons.length === 0) {
      // Each target checks its measured evidence before reusing the approved license identifiers.
      evidence = "Compared pinned source archives " + pair + " and found " + files.length
        + (files.length === 1 ? " changed path." : " changed paths.")
        + " No license file is new or has a changed text, every file that ships as a notice keeps its"
        + " notice text, and no changed path names a license that is new there and not approved for"
        + " this source.";
    } else if (files.length > 0) {
      const matches = assessments.filter(record =>
        record.id === old.id && record.fromSha256 === old.sha256 && record.toSha256 === next.sha256
      );
      if (matches.length === 1) {
        const assessment = matches[0]!;
        evidence = "Source review for " + pair + ": " + assessment.evidence + " Release notes: "
          + assessment.releaseNotes.join(", ");
        reasons = [];
      }
    }
    changes.push({
      id: old.id,
      from: old.version,
      to: next.version,
      fromSha256: old.sha256,
      toSha256: next.sha256,
      evidence,
      reasons,
      notes: findings.notes,
      licenceFiles: findings.licenceFiles,
      refreshedNotices: findings.refreshedNotices,
      diffs: findings.diffs,
    });
  }
  if (changes.length === 0) throw new Error("The updater PR contains no source update");
  return changes;
}

type TrackedReview = ReturnType<typeof parseReview>;

/** One target's evidence: its review on the tested base, its measured draft and what the head tracks. */
export type TargetEvidence = {
  target: ArtifactTarget;
  previous: TrackedReview;
  draft: TrackedReview;
  manifest: Parameters<typeof refreshedReview>[2];
  /** The parsed review file of the tested head, which a proposal replaces only when it differs. */
  tracked: unknown;
};

/**
 * The review files that the update needs, by target, with what changed without stopping it. Every target is
 * measured before anything is decided: one reason on one target stops all six reviews, and the error then
 * lists the reasons of all sources and targets.
 */
export function proposeReviews(
  targets: readonly TargetEvidence[],
  changes: readonly SourceChange[],
  base: string,
  receipts?: WindowsReceipts,
): { proposals: Map<ArtifactTarget, object>; notes: string[] } {
  const reasons = changes.flatMap(change =>
    change.reasons.map(reason => change.id + " " + change.from + " to " + change.to + ": " + reason)
  );
  const blockers: string[] = [];
  const notes: string[] = [];
  const proposals = new Map<ArtifactTarget, object>();
  for (const { target, previous, draft, manifest, tracked } of targets) {
    try {
      const refreshed = refreshedReview(previous, draft, manifest, changes, base, receipts);
      reasons.push(...refreshed.reasons.map(reason => target + ": " + reason));
      notes.push(...refreshed.notes.map(note => target + ": " + note));
      if (!isDeepStrictEqual(refreshed.file, tracked)) proposals.set(target, refreshed.file);
    } catch (error) {
      // A difference outside the rules needs the manual procedure. It is listed with the other findings.
      if (error instanceof UpdateStoppedError) {
        reasons.push(...error.reasons.map(reason => target + ": " + reason));
        blockers.push(...error.blockers);
      } else {
        blockers.push((error as Error).message);
      }
    }
  }
  if (reasons.length + blockers.length > 0) throw new UpdateStoppedError(reasons, blockers);
  return { proposals, notes };
}

export async function buildReviews(
  { repository, base, head, artifacts, output }: {
    repository: string;
    base: string;
    head: string;
    artifacts: string;
    output: string;
  },
  pins: Source[],
  changes: readonly SourceChange[],
  receipts?: WindowsReceipts,
): Promise<Map<string, string>> {
  const targets: TargetEvidence[] = [];
  for (const target of artifactTargets) {
    const path = repositoryPath(reviewFiles[target]);
    const manifest = parseArtifactManifest(
      await readFile(join(artifacts, "manifest-" + target, "native-artifact.json"), "utf8"),
    );
    if (manifest.target !== target || manifest.sources.length !== pins.length
      || pins.some(pin => !manifest.sources.some(source => matchesReleaseSource(source, pin))))
    {
      throw new Error("Manifest does not match the tested pins for " + target);
    }
    const name = "review-draft-" + target;
    targets.push({
      target,
      manifest,
      draft: parseReview(await readFile(join(artifacts, name, name + ".json"), "utf8"), name,
        target),
      previous: parseReview(revisionFile(repository, base, path), path, target),
      tracked: JSON.parse(revisionFile(repository, head, path)),
    });
  }
  const { proposals, notes } = proposeReviews(targets, changes, base, receipts);
  // Nothing is written before every target has passed: the finalizer publishes any proposal it finds.
  await mkdir(output, { recursive: true });
  const written = new Map<string, string>();
  for (const [target, proposal] of proposals) {
    const destination = join(output, target + ".json");
    await writeFile(destination, JSON.stringify(proposal, null, 2) + "\n");
    written.set(repositoryPath(reviewFiles[target]), destination);
  }
  // Records what the rules accepted for this pair of commits, also when no review file changes.
  await writeFile(
    join(output, "decisions.json"),
    JSON.stringify({
      base,
      head,
      sources: changes.map(({ id, from, to, fromSha256, toSha256, reasons, notes: found }) => ({
        id,
        from,
        to,
        fromSha256,
        toSha256,
        reasons,
        notes: found,
      })),
      notes,
    }, null, 2) + "\n",
  );
  return written;
}

/** A fence longer than any run of backticks in the text, so that upstream text cannot end it. */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(match => match[0].length));
  const fence = "`".repeat(longest + 1);
  return fence + "diff\n" + text + "\n" + fence;
}

/** The findings of a stopped update as Markdown for the job summary. */
export function stopSummary(stop: UpdateStoppedError, changes: readonly SourceChange[]): string {
  const lines = [
    "### Action needed by a maintainer: review this source update",
    "",
    "The updater could not carry the license review forward, so it proposed no review files."
    + " Nobody else has to act, and the pull request stays open until a maintainer does one of these:",
    "",
    "- **Accept the changes:** complete the review files on this pull request, as described under"
    + ' "Updating license and host evidence in your PR" in `CONTRIBUTING.md`.',
    // An assessment accepts findings of the rules, not a difference outside them.
    ...stop.reasons.length > 0
      ? [
        "- **Accept a license change of one archive for the updater:** record an assessment."
        + " It covers only some findings, for example not a new copyright holder; see"
        + ' "Reviewing an update from the bot" in `docs/maintaining.md`.',
      ]
      : [],
    "- **Reject the update:** close the pull request.",
    "",
  ];
  if (stop.reasons.length > 0) {
    lines.push("These changes need a license decision:", "",
      ...stop.reasons.map(reason => "- " + reason), "");
  }
  if (stop.blockers.length > 0) {
    lines.push("These differences are outside what the updater can carry forward"
      + " and need the manual review procedure:", "",
      ...stop.blockers.map(blocker => "- " + blocker), "");
  }
  for (const change of changes) {
    for (const [path, diff] of Object.entries(change.diffs)) {
      // Upstream text is shown as data: inside a fence, where neither markup nor a mention takes effect.
      lines.push("<details><summary>" + change.id + ": text change</summary>", "",
        fenced(path + "\n" + diff), "", "</details>", "");
    }
  }
  return lines.join("\n");
}

const gh = (...args: string[]): string => capture("gh", args, { timeout: 120_000 }).trim();

async function readReceipt(cwd: string): Promise<string> {
  const paths: string[] = [];
  for await (const entry of glob("**/windows-linked-inputs.txt", { cwd, withFileTypes: true })) {
    if (entry.isFile()) paths.push(resolve(cwd, entry.parentPath, entry.name));
  }
  if (paths.length !== 1) {
    throw new InvalidWindowsReceiptError("Expected one Windows linker receipt in " + cwd);
  }
  return readFile(paths[0]!, "utf8");
}

export async function windowsReceipts(
  base: string,
  artifacts: string,
  temp: string,
): Promise<WindowsReceipts | undefined> {
  const target = "windows-x64";
  const name = "review-draft-" + target;
  const path = repositoryPath(reviewFiles[target]);
  const digest = (text: string): string | undefined =>
    parseReview(text, path, target).review.licenseInventory.components.find(c =>
      c.id === "mingw-runtime"
    )?.toolchain;
  const before = digest(revisionFile(root, base, path));
  if (before === digest(await readFile(join(artifacts, name, name + ".json"), "utf8"))) {
    return undefined;
  }
  if (!before) throw new Error("Missing reviewed Windows toolchain digest");
  // A docs-only main commit has no Build receipt. An earlier main receipt with the reviewed digest is equivalent.
  const ids = gh("api", "--paginate",
    "repos/{owner}/{repo}/actions/artifacts?name=windows-linked-inputs&per_page=100", "--jq",
    '.artifacts[] | select(.expired == false) | .workflow_run | select(.head_branch == "main" and .repository_id != null and .head_repository_id == .repository_id) | .id');
  for (const id of new Set(ids.split(/\s+/).filter(Boolean))) {
    if (!/^\d+$/.test(id)) throw new Error("Invalid Windows receipt workflow run ID");
    const directory = join(temp, "base-windows-" + id);
    gh("run", "download", id, "--name", "windows-linked-inputs", "--dir", directory);
    let previous: string;
    try {
      previous = await readReceipt(directory);
      if (!matchingReceipt(previous, before)) continue;
    } catch (error) {
      if (!(error instanceof InvalidWindowsReceiptError)) throw error;
      console.warn("Skipping Windows linker receipt from run " + id + ": " + error.message);
      continue;
    }
    // Only historical format errors are recoverable. The current Build must provide its own receipt.
    return { previous, current: await readReceipt(join(artifacts, "windows-linked-inputs")) };
  }
  throw new Error("No retained Windows linker receipt matches the review on main");
}

async function prepareBuildReviews(): Promise<void> {
  const temp = process.env["RUNNER_TEMP"]!;
  const artifacts = join(temp, "manifests");
  const output = join(temp, "source-reviews");
  const [base, head] = capture("git", ["rev-parse", "HEAD^1", "HEAD^2"]).trim().split(/\s+/);
  if (!base || !head) throw new Error("Expected the tested PR merge parents");
  if (inspectUpdateCommit(root, base, head, process.env["PR_AUTHOR"] ?? "") !== head) {
    console.log("Reviewer commits use the contributor review procedure.");
    return;
  }
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "tested-parents.txt"), base + "\n" + head + "\n");
  if (capture("git", ["rev-parse", head + "^"]).trim() !== base) {
    // Regenerate pins on the new base before making any assertions about its source or license evidence.
    await appendFile(process.env["GITHUB_OUTPUT"]!, "changed=true\n");
    return;
  }
  const pins = revisionPins(root, head);
  const approved = approvedLicences(artifactTargets.map(target => {
    const path = repositoryPath(reviewFiles[target]);
    return parseReview(revisionFile(root, base, path), path, target).review;
  }));
  const changes = await sourceChanges(revisionPins(root, base), pins, join(temp, "source-archives"),
    baseAssessments(base), approved);
  const args = [
    "run",
    "download",
    process.env["GITHUB_RUN_ID"]!,
    "--dir",
    artifacts,
    "--name",
    "windows-linked-inputs",
  ];
  for (const target of artifactTargets) args.push("--name", "review-draft-" + target);
  gh(...args);
  // A missing receipt must not hide what the comparison already found, so the targets are still measured.
  let receipts: Awaited<ReturnType<typeof windowsReceipts>> | undefined;
  let receiptError: Error | undefined;
  try {
    receipts = await windowsReceipts(base, artifacts, temp);
  } catch (error) {
    receiptError = error as Error;
  }
  let proposals: Map<string, string>;
  try {
    proposals = await buildReviews({ repository: root, base, head, artifacts, output }, pins,
      changes, receipts);
    if (receiptError) throw receiptError;
  } catch (error) {
    if (!(error instanceof UpdateStoppedError)) throw error;
    const stop = receiptError
      ? new UpdateStoppedError(error.reasons, [receiptError.message, ...error.blockers])
      : error;
    // The expected outcome of an update that needs a person: the findings, without a stack trace.
    const report = stopSummary(stop, changes);
    const summary = process.env["GITHUB_STEP_SUMMARY"];
    if (summary) await appendFile(summary, report + "\n");
    console.error(report);
    process.exitCode = 1;
    return;
  }
  await appendFile(process.env["GITHUB_OUTPUT"]!, "changed=" + (proposals.size > 0) + "\n");
}

if (import.meta.main) await prepareBuildReviews();
