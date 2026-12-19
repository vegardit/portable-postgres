/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Refuses archives that break what the README promises within one PostgreSQL major version: a new minor version or
 * packaging revision never removes an extension and never needs more from the host. On npm, such a release is a minor
 * version or a patch, which update tools install as compatible.
 *
 * Usage: node binaries/compatibility.ts [--publish] <owner/repository> <native-artifact.json of each target>...
 * With `--publish`, it also refuses archives that are older than the newest release: that one was never compared with
 * them, so an update from them to it could take something away. Without it, a branch that is behind must still pass.
 */
import { mkdtempDisposable, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  type ArtifactManifest,
  measuredHostRequirements,
  parseArtifactManifest,
} from "./artifact/artifact.ts";
import { capture } from "./process.ts";
import { compareVersions } from "./sources/compare-versions.ts";
import { nativeReleaseTag } from "./sources/version.ts";

/** The part of a published manifest that the promise covers. An old manifest need not have today's full shape. */
const publishedSchema = z.object({
  target: z.string(),
  extensions: z.array(z.object({ name: z.string() })),
  hostRequirements: z.object({
    libraries: z.array(z.object({ name: z.string(), requirement: z.string() })),
  }),
});
export type PublishedManifest = z.infer<typeof publishedSchema>;

type Archive = Pick<
  ArtifactManifest,
  "target" | "extensions" | "hostEvidence" | "hostRequirements"
>;

/** The requirements that name a version of the host, in the forms that `measuredHostRequirements` writes. */
const minimums = [
  { library: "glibc", label: "glibc", form: /^GLIBC_(\d+(?:\.\d+)*) or newer$/ },
  {
    library: "musl",
    label: "the tested musl baseline",
    form: /^(\d+(?:\.\d+)*) \(tested baseline\)$/,
  },
  {
    library: "/usr/lib/libSystem.B.dylib",
    label: "macOS",
    form: /^macOS (\d+(?:\.\d+)*) or newer$/,
  },
];

/** `native-v18.7-r1` as `18.7.1`, which can be compared, or `undefined` for the tag of something else. */
function releaseNumber(tag: string): string | undefined {
  return /^native-v(\d+\.\d+)-r(\d+)$/.exec(tag)?.slice(1).join(".");
}

/** Compares the releases of the version's PostgreSQL major version with it, from the oldest to the newest release. */
function releasesOfMajor(
  tags: readonly string[],
  version: string,
): Array<{ tag: string; order: number }> {
  const current = releaseNumber(nativeReleaseTag(version));
  if (current === undefined) throw new Error("Not a native version: " + version);
  return tags
    .flatMap(tag => {
      const number = releaseNumber(tag);
      return number !== undefined && number.split(".")[0] === current.split(".")[0]
        ? [{ tag, number }]
        : [];
    })
    .sort((left, right) => compareVersions(left.number, right.number))
    .map(({ tag, number }) => ({ tag, order: compareVersions(number, current) }));
}

/**
 * Returns the tag of the release that these archives follow: the newest of the same PostgreSQL major version that is
 * not newer than they are. It is `undefined` for the first release of a major version.
 */
export function previousReleaseTag(tags: readonly string[], version: string): string | undefined {
  return releasesOfMajor(tags, version).findLast(({ order }) => order <= 0)?.tag;
}

/** Returns the tag of the newest release of the same PostgreSQL major version if it is newer than `version`. */
export function newerReleaseTag(tags: readonly string[], version: string): string | undefined {
  return releasesOfMajor(tags, version).findLast(({ order }) => order > 0)?.tag;
}

/** Lists what the archives need or lack that the previous release did not, one line for each break of the promise. */
export function compatibilityBreaks(
  previous: readonly PublishedManifest[],
  archives: readonly Archive[],
): string[] {
  return previous.flatMap(published => {
    const archive = archives.find(candidate => candidate.target === published.target);
    if (archive === undefined) return [`${published.target}: no archive for this target any more`];
    const breaks: string[] = [];
    const shipped = new Set(archive.extensions.map(extension => extension.name));
    for (const { name } of published.extensions) {
      if (!shipped.has(name)) breaks.push(`the extension ${name} is missing`);
    }
    // A pending review leaves the requirements open, but the build has measured them already.
    const needed = archive.hostRequirements?.libraries ?? measuredHostRequirements(archive);
    const before = published.hostRequirements.libraries;
    for (const { library, label, form } of minimums) {
      const then = minimum(before, library, form);
      // Another target's library.
      if (then === undefined) continue;
      const now = minimum(needed, library, form);
      // Passing without a requirement, or with one that it cannot read, would turn the check off without a sign.
      if (now === undefined) {
        throw new Error(`${published.target} names no requirement for ${library}`);
      }
      if (compareVersions(now, then) > 0) breaks.push(`${label} rose from ${then} to ${now}`);
    }
    if (archive.target === "windows-x64") {
      // Windows resolves DLL names without regard to case.
      const known = new Set(before.map(library => library.name.toLowerCase()));
      for (const { name } of needed) {
        if (!known.has(name.toLowerCase())) breaks.push(`needs the further system DLL ${name}`);
      }
    }
    return breaks.map(text => `${published.target}: ${text}`);
  });
}

function minimum(
  libraries: ReadonlyArray<{ name: string; requirement: string }>,
  name: string,
  form: RegExp,
): string | undefined {
  // Release validation accepts a reviewed library in any case, too.
  const requirement = libraries.find(library => library.name.toLowerCase() === name.toLowerCase())
    ?.requirement;
  if (requirement === undefined) return undefined;
  const version = form.exec(requirement)?.[1];
  if (version === undefined) {
    throw new Error(`The requirement for ${name} has an unknown form: ${requirement}`);
  }
  return version;
}

/** Runs the GitHub CLI, again after a short wait, because nobody has to act on a failure that is over by then. */
async function gh(...args: string[]): Promise<string> {
  for (let attempt = 1;; attempt++) {
    try {
      return capture("gh", args, { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
    } catch (error) {
      if (attempt === 3) {
        throw new Error(
          "Could not read the published releases in 3 attempts."
            + " Who acts: whoever looks after this run. Re-run the failed job later.",
          { cause: error },
        );
      }
      await delay(attempt * 10_000);
    }
  }
}

async function publishedManifests(repository: string, tag: string): Promise<PublishedManifest[]> {
  await using directory = await mkdtempDisposable(join(tmpdir(), "published-manifests-"));
  await gh("release", "download", tag, "--repo", repository, "--dir", directory.path, "--clobber",
    "--pattern", "portable-postgres-*.native-artifact.json");
  return await Promise.all(
    (await readdir(directory.path)).sort().map(async name =>
      publishedSchema.parse(JSON.parse(await readFile(join(directory.path, name), "utf8")))
    ),
  );
}

if (import.meta.main) {
  const publishing = process.argv[2] === "--publish";
  const [repository, ...files] = process.argv.slice(publishing ? 3 : 2);
  if (!repository || files.length === 0) {
    throw new Error("Expected owner/repository and the manifest of each target.");
  }
  const archives = await Promise.all(
    files.map(async file => parseArtifactManifest(await readFile(file, "utf8"))),
  );
  const { postgresqlVersion, packagingRevision } = archives[0]!;
  const version = `${postgresqlVersion}-r${packagingRevision}`;
  const listed = await gh("api", "--paginate", `repos/${repository}/releases?per_page=100`, "--jq",
    ".[] | select((.draft or .prerelease) | not) | .tag_name");
  const tags = listed.split(/\r?\n/);
  const newer = publishing ? newerReleaseTag(tags, version) : undefined;
  const tag = previousReleaseTag(tags, version);
  const major = postgresqlVersion.split(".")[0];
  if (newer !== undefined) {
    console.error(
      `${newer} is published already, so ${version} can no longer be published: an update from it to ${newer}`
        + ` could take something away. Who acts: whoever started this release. ${newer} contains its changes, too.`
        + " For another release, change the version in .ci/release-trigger.sh.",
    );
    process.exitCode = 1;
  } else if (tag === undefined) {
    console.log(`PostgreSQL ${major} has no earlier release to stay compatible with.`);
  } else {
    const breaks = compatibilityBreaks(await publishedManifests(repository, tag), archives);
    if (breaks.length === 0) {
      console.log(
        `Compared with ${tag}, these archives lack no extension and raise no host requirement.`,
      );
    } else {
      console.error(
        `Compared with ${tag}, these archives break what the README promises within PostgreSQL`
          + ` ${major} (section "Versions"):\n`
          + breaks.map(line => `- ${line}\n`).join("")
          + "Who acts: the author of this change, or a maintainer if the source updater made it. Undo what"
          + " causes it, or keep the change for the next major version of PostgreSQL.",
      );
      process.exitCode = 1;
    }
  }
}
