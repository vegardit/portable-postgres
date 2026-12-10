/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Validates and compares local extracted candidates or release artifacts without executing their native programs. */
import { appendFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type ArtifactManifest,
  artifactManifestName,
  parseArtifactManifest,
  pendingReview,
  ReviewPendingError,
  validateArtifact,
  verifyArtifactArchive,
} from "./artifact/artifact.ts";
import { compareTargets } from "./artifact/compare.ts";
import { pendingReviewAdvice } from "./artifact/review.ts";
import { artifactTargets, isArtifactTarget } from "./artifact/runtime-layout.ts";
import { readOptionalText } from "./files.ts";

const [mode, targetOrArchive, pathOrDigest] = process.argv.slice(2);
// act reports a hosted run too, but its artifact server takes no uploads.
const reader = process.env["GITHUB_ACTIONS"] === "true" && !process.env["ACT"] ? "ci" : "local";
if (mode === "archive") {
  if (!targetOrArchive || !pathOrDigest) {
    throw new Error("Expected archive path and trusted SHA-256.");
  }
  await verifyArtifactArchive(resolve(targetOrArchive), pathOrDigest);
  console.log("Archive bytes match the independently supplied SHA-256.");
} else if (mode === "compare") {
  if (!targetOrArchive || !pathOrDigest) {
    throw new Error("Expected two installation paths or --require-all-targets <downloads>.");
  }
  const readManifest = async (path: string): Promise<ArtifactManifest> =>
    parseArtifactManifest(await readFile(join(resolve(path), artifactManifestName), "utf8"));
  const manifests: ArtifactManifest[] = [];
  const missing: string[] = [];
  if (targetOrArchive === "--require-all-targets") {
    // Each hosted upload has its target in its directory name. Require both the upload and its identity.
    for (const target of artifactTargets) {
      const text = await readOptionalText(
        join(resolve(pathOrDigest), "manifest-" + target, artifactManifestName),
      );
      if (text === undefined) {
        missing.push(target);
        continue;
      }
      const manifest = parseArtifactManifest(text);
      if (manifest.target !== target) {
        throw new Error(`Manifest describes ${manifest.target}, expected ${target}`);
      }
      manifests.push(manifest);
    }
  } else {
    manifests.push(...await Promise.all([targetOrArchive, pathOrDigest].map(readManifest)));
  }
  if (missing.length > 0) {
    // A target job that failed or never got a runner uploads nothing. Its own log is where to look.
    console.error(
      "Cannot compare the targets: no manifest from "
        + missing.map(target => '"Build (' + target + ')"').join(", ")
        + ". That job failed or did not start; nothing is wrong in this one.\n"
        + "Who acts: whoever looks after this run. Open the job named above. If it did not start"
        + " (for example, GitHub found no runner), re-run the failed jobs; otherwise fix what its log"
        + " reports.",
    );
    process.exitCode = 1;
  } else {
    const [first, ...others] = manifests;
    const differences = compareTargets(first!, ...others);
    for (const difference of differences) console.error(difference);
    if (differences.length > 0) throw new Error("The installations ship different contents.");
    console.log(
      "The installations ship the same PostgreSQL version, source pins, and extension files.",
    );
  }
} else if (mode === "reviewed") {
  if (!targetOrArchive) throw new Error("Expected the directory of the downloaded manifests.");
  // Without proposed review files nothing finishes a pending review, so each one needs its author.
  let pending = false;
  for (const target of artifactTargets) {
    const manifest = parseArtifactManifest(
      await readFile(join(resolve(targetOrArchive), "manifest-" + target, artifactManifestName),
        "utf8"),
    );
    const open = pendingReview(manifest);
    if (open === undefined) continue;
    pending = true;
    console.error(pendingReviewAdvice(target, open, reader) + "\n");
  }
  if (pending) process.exitCode = 1;
  else console.log("Every target has a finished license and host review.");
} else {
  if (
    (mode !== "candidate" && mode !== "release") || !isArtifactTarget(targetOrArchive)
    || !pathOrDigest
  ) {
    throw new Error(
      `Expected candidate|release, ${artifactTargets.join("|")}, and installation path.`,
    );
  }
  try {
    const manifest = await validateArtifact(resolve(pathOrDigest), targetOrArchive, { mode });
    console.log(
      "Validated " + mode + " artifact: " + manifest.target + ", PostgreSQL "
        + manifest.postgresqlVersion,
    );
  } catch (error) {
    if (!(error instanceof ReviewPendingError)) throw error;
    // A pending review is the expected result of a build whose review is not finished, not a crash.
    // Release validation stops here, so the checks that follow a finished review have not run yet.
    const byUpdater = mode === "release" && process.env["REVIEW_BY_UPDATER"] === "true";
    console.error(
      pendingReviewAdvice(error.target, error.pending, byUpdater ? "updater" : reader,
        resolve(pathOrDigest)),
    );
    const output = process.env["GITHUB_OUTPUT"];
    if (byUpdater && output) {
      // The updater's pull request gets its review files from the comparison of all targets, which stops
      // with its own findings when it cannot write them. A red job here would only repeat that or mislead.
      await appendFile(output, "pending=true\n");
    } else process.exitCode = 1;
  }
}
