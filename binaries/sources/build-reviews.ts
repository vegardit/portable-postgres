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
import { artifactTargets, extensionNames } from "../artifact/runtime-layout.ts";
import { readOptionalText } from "../files.ts";
import { repositoryPath, root } from "../paths.ts";
import { capture } from "../process.ts";
import { InvalidWindowsReceiptError, matchingReceipt } from "../windows/review-links.ts";
import { fetchSources, type Source } from "./sources.ts";
import { revisionFile, revisionPins } from "./git-pins.ts";
import { archiveUrl, type Upstream } from "./update.ts";
import { inspectUpdateCommit } from "./update-branch.ts";
import { refreshedReview, type SourceChange, type WindowsReceipts } from "./update-review.ts";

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

export async function sourceChanges(
  previous: Source[],
  current: Source[],
  cache: string,
  assessments: readonly Assessment[] = [],
): Promise<SourceChange[]> {
  if (!isDeepStrictEqual(previous.map(pin => pin.id), current.map(pin => pin.id))) {
    throw new Error("Source components changed");
  }
  const changes: SourceChange[] = [];
  const gaps: string[] = [];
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
    const { changed: files, licensing } = JSON.parse(
      capture(process.platform === "win32" ? "python" : "python3", [
        join(root, "binaries/sources/compare-archives.py"),
        before,
        after,
        names[old.id] ?? "",
        old.version,
        next.version,
      ], { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }),
    ) as { changed: string[]; licensing: string[] };
    const pair = old.version + " (" + old.sha256 + ") to " + next.version + " (" + next.sha256
      + ")";
    let evidence = "Compared pinned source archives " + pair
      + ". All entries match after accounting for extension control versions and byte-identical versioned SQL renames.";
    if (files.length > 0 && licensing.length === 0) {
      // Each target checks its measured evidence before reusing the approved license identifiers.
      evidence = "Compared pinned source archives " + pair + " and found " + files.length
        + (files.length === 1 ? " changed path." : " changed paths.")
        + " The archive scan found no changes to recognized license or notice files"
        + " and no additional license terms matched by its rules.";
    } else if (files.length > 0) {
      const matches = assessments.filter(record =>
        record.id === old.id && record.fromSha256 === old.sha256 && record.toSha256 === next.sha256
      );
      if (matches.length !== 1) {
        gaps.push(old.id + " " + pair + ": upstream licensing changed in " + licensing.length
          + " paths, including " + licensing.slice(0, 10).join(", "));
        continue;
      }
      const assessment = matches[0]!;
      evidence = "Source review for " + pair + ": " + assessment.evidence + " Release notes: "
        + assessment.releaseNotes.join(", ");
    }
    changes.push({
      id: old.id,
      from: old.version,
      to: next.version,
      evidence,
    });
  }
  if (gaps.length > 0) throw new Error(gaps.join("\n"));
  if (changes.length === 0) throw new Error("The updater PR contains no source update");
  return changes;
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
  const proposals = new Map<string, string>();
  await mkdir(output, { recursive: true });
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
    const draft = parseReview(await readFile(join(artifacts, name, name + ".json"), "utf8"), name,
      target);
    const previous = parseReview(revisionFile(repository, base, path), path, target);
    const proposal = refreshedReview(previous, draft, manifest, changes, base, receipts);
    if (isDeepStrictEqual(proposal, JSON.parse(revisionFile(repository, head, path)))) continue;
    const destination = join(output, target + ".json");
    await writeFile(destination, JSON.stringify(proposal, null, 2) + "\n");
    proposals.set(path, destination);
  }
  return proposals;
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
  const changes = await sourceChanges(revisionPins(root, base), pins, join(temp, "source-archives"),
    baseAssessments(base));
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
  const receipts = await windowsReceipts(base, artifacts, temp);
  const proposals = await buildReviews({ repository: root, base, head, artifacts, output }, pins,
    changes, receipts);
  await appendFile(process.env["GITHUB_OUTPUT"]!, "changed=" + (proposals.size > 0) + "\n");
}

if (import.meta.main) await prepareBuildReviews();
