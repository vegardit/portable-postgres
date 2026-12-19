/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Prepares the next version on `main` after a release, so that nothing built later has the number of a published version.
 * GitHub starts no workflow for a push with the workflow's own token, so this causes no further run.
 *
 * Usage: node binaries/next-version.ts <binaries | node-wrapper> <released version>
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeJson } from "./files.ts";
import { repositoryPath, root } from "./paths.ts";
import { capture } from "./process.ts";
import { compareVersions } from "./sources/compare-versions.ts";
import { releaseAt } from "./sources/git-pins.ts";
import { botEmail } from "./sources/update-branch.ts";
import { pinFiles } from "./sources/update.ts";
import { versionForPins } from "./sources/version.ts";

export const wrapperManifest = "wrappers/node/package.json";

/** Changes the newest `main`. `change` edits the checkout and returns the commit's subject, or nothing to leave it. */
async function commitToMain(
  repository: string,
  change: () => Promise<string | undefined>,
): Promise<void> {
  const git = (...args: string[]): string => capture("git", ["-C", repository, ...args]);
  for (let attempt = 1;; attempt++) {
    git("fetch", "--quiet", "--no-tags", "--depth=1", "origin", "refs/heads/main");
    git("checkout", "--quiet", "--force", "--detach", "FETCH_HEAD");
    const subject = await change();
    if (subject === undefined) return;
    git("-c", "user.name=github-actions[bot]", "-c", "user.email=" + botEmail, "commit", "--quiet",
      "--all", "--message", subject);
    try {
      // Without force: somebody else's push in between is never overwritten.
      git("push", "--quiet", "origin", "HEAD:refs/heads/main");
      return;
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
}

export async function prepareNextRevision(repository: string, released: string): Promise<void> {
  await commitToMain(repository, async () => {
    const { pins, version } = releaseAt(repository, "HEAD");
    // The source updater can have moved on already, to the next revision or a new PostgreSQL version.
    if (version !== released) {
      console.log(`main contains ${version} already.`);
      return undefined;
    }
    const packagingRevision = Number(released.split("-r")[1]) + 1;
    await writeJson(join(repository, repositoryPath(pinFiles.revision)), { packagingRevision });
    return `chore: start ${
      versionForPins(pins, packagingRevision)
    } after the release of ${released}`;
  });
}

export async function prepareNextWrapper(repository: string, released: string): Promise<void> {
  await commitToMain(repository, async () => {
    const path = join(repository, wrapperManifest);
    const text = await readFile(path, "utf8");
    const { version } = JSON.parse(text) as { version: string };
    if (compareVersions(version.replace(/-.*/, ""), released) > 0) {
      console.log(`main contains ${version} already.`);
      return undefined;
    }
    const [major, minor, patch] = released.split(".").map(Number) as [number, number, number];
    // The suffix tells builds in between from the release, and marks them as older than it.
    const next = `${major}.${minor}.${patch + 1}-dev`;
    await writeFile(path, text.replace(`"version": "${version}"`, `"version": "${next}"`));
    return `chore: start ${next} of the Node.js wrapper after the release of ${released}`;
  });
}

if (import.meta.main) {
  // It throws away local changes and pushes to main, so it must not run in somebody's own clone.
  if (process.env["GITHUB_ACTIONS"] !== "true") {
    throw new Error(
      "Only the Release workflow runs this. Who acts: whoever started it. If its job has failed, repeat the job on GitHub.",
    );
  }
  const [product, released] = process.argv.slice(2);
  if (!released || (product !== "binaries" && product !== "node-wrapper")) {
    throw new Error(
      "Usage: node binaries/next-version.ts <binaries | node-wrapper> <released version>",
    );
  }
  await (product === "binaries" ? prepareNextRevision : prepareNextWrapper)(root, released);
}
