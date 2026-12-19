/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Decides what a run of the Release workflow does. A push to `main` releases when it changes a version in the trigger file.
 * "The version has no tag yet" would not do: after a failed release, the next merge of the source updater would publish
 * contents that nobody has decided to release.
 */
import { appendFileSync } from "node:fs";
import { root } from "./paths.ts";
import { capture } from "./process.ts";
import { releaseAt } from "./sources/git-pins.ts";
import { nativeReleaseTag } from "./sources/version.ts";
import { wrapperManifest } from "./next-version.ts";

export const triggerFile = ".ci/release-trigger.sh";
const binariesLine = "BINARIES_RELEASE_VERSION";
const wrapperLine = "NODE_WRAPPER_RELEASE_VERSION";

export interface ReleaseRun {
  /** Why GitHub started the run: `push` or `workflow_dispatch`. */
  readonly event: string;
  /** The commit that `main` had before the push. */
  readonly before: string;
  readonly ref: string;
  readonly dryRun: boolean;
  /** Whether the run is in a fork. */
  readonly fork?: boolean;
  /** Whether act runs the workflow on somebody's computer (https://github.com/nektos/act). */
  readonly local?: boolean;
  /** What somebody who started the run by hand has chosen: `binaries`, `node-wrapper` or `both`. */
  readonly product?: string;
}

export interface ReleasePlan {
  /** Whether to build and test everything that a release of the binaries contains. */
  readonly binaries: boolean;
  /** The version with which to pack and test the Node.js wrapper for a release, or an empty text. */
  readonly wrapper: string;
  /** Whether to publish what was built, too. */
  readonly publish: boolean;
  /** The version of the binaries in this checkout. */
  readonly version: string;
}

/** Reads a version from the trigger file, as text: the file is never run. */
export function requestedVersion(text: string, line: string): string | undefined {
  return new RegExp(`^${line}="([^"]*)"\\s*(?:#.*)?$`, "m").exec(text)?.[1];
}

export function planRelease(repository: string, run: ReleaseRun): ReleasePlan {
  const git = (...args: string[]): string => capture("git", ["-C", repository, ...args]);
  const { version } = releaseAt(repository, "HEAD");
  // Synchronizing a fork pushes our release commits to it, without our tags. Its owner has not asked for a release.
  // With act, nobody has pushed anything: it only imitates the event.
  if (run.event === "push" && (run.fork || run.local)) {
    return { binaries: false, wrapper: "", publish: false, version };
  }
  const now = git("show", "HEAD:" + triggerFile);
  let last = "";
  if (run.event === "push") {
    git("fetch", "--quiet", "--no-tags", "--depth=1", "origin", run.before);
    // The file can be new.
    if (git("ls-tree", "--name-only", run.before, "--", triggerFile) !== "") {
      last = git("show", run.before + ":" + triggerFile);
    }
  }
  const hasTag = (tag: string): boolean =>
    // Git takes the name as a pattern, so a typo such as 18.7-r* would find the tags of other versions.
    git("ls-remote", "--refs", "origin", "refs/tags/" + tag).split("\n")
      .some(line => line.endsWith("\trefs/tags/" + tag));
  const isBinariesRelease = (candidate: string): boolean => hasTag(nativeReleaseTag(candidate));
  // The trigger file starts with 0.0.0, which stands for "never released".
  const isWrapperRelease = (candidate: string): boolean =>
    candidate === "0.0.0" || hasTag("node-v" + candidate);
  /** Returns the version in the line if this run is for that product. */
  const asked = (
    line: string,
    product: string,
    isReleased: (candidate: string) => boolean,
  ): string | undefined => {
    const requested = requestedVersion(now, line);
    if (requested === undefined) {
      throw new Error(
        `${triggerFile} has no line ${line}="...". Who acts: whoever changed the file.`
          + ` Correct the line and push. ${byHand}`,
      );
    }
    if (run.event !== "push") {
      return run.product === product || run.product === "both" ? requested : undefined;
    }
    const previous = requestedVersion(last, line);
    // A line that is new only introduces its product.
    if (previous === undefined || previous === requested) return undefined;
    // From a version that never came out back to a released one: somebody takes the request back, for example after a
    // failed release. Nobody has to act on that, so it is no error. Between two released versions, it is a mistake.
    return !isReleased(previous) && isReleased(requested) ? undefined : requested;
  };
  const binaries = asked(binariesLine, "binaries", isBinariesRelease);
  const wrapper = asked(wrapperLine, "node-wrapper", isWrapperRelease);
  if (binaries === undefined && wrapper === undefined) {
    return { binaries: false, wrapper: "", publish: false, version };
  }
  if (run.dryRun) {
    const manifest = JSON.parse(git("show", "HEAD:" + wrapperManifest)) as { version: string };
    // A line with a released version asks for nothing yet. The trial then has the version that `main` prepares.
    const isPending = wrapper !== undefined && !isWrapperRelease(wrapper);
    try {
      if (binaries !== undefined && !isBinariesRelease(binaries)) {
        requireBinariesVersion(binaries, version, isBinariesRelease);
      }
      if (isPending) requireWrapperVersion(wrapper, isWrapperRelease);
    } catch (error) {
      // The advice is written for a release. On main, following it would publish what somebody only wants to try.
      throw new Error(
        (error as Error).message
          + " To only try it, push that to a branch other than main, and start the dry run there.",
        { cause: error },
      );
    }
    const trial = isPending ? wrapper : manifest.version.replace(/-.*/, "");
    return {
      binaries: binaries !== undefined,
      wrapper: wrapper === undefined ? "" : trial,
      publish: false,
      version,
    };
  }
  if (run.local) {
    throw new Error(
      "Only GitHub can release, not act. Who acts: whoever started this run. Start Release on GitHub.",
    );
  }
  if (run.ref !== "refs/heads/main") {
    throw new Error(
      "Only main can release. Who acts: whoever started this run. Choose main, or a dry run.",
    );
  }
  try {
    if (binaries !== undefined) requireBinariesVersion(binaries, version, isBinariesRelease);
    if (wrapper !== undefined) requireWrapperVersion(wrapper, isWrapperRelease);
  } catch (error) {
    if (binaries === undefined || wrapper === undefined) throw error;
    // The correction does not change the other line again, so its push would leave that product out without a word.
    throw new Error(
      (error as Error).message
        + " The other product was not released either. Start Release by hand for it from main afterwards.",
      { cause: error },
    );
  }
  return { binaries: binaries !== undefined, wrapper: wrapper ?? "", publish: true, version };
}

// The line is the same before and after such a push, or it could not be read before. So the push itself does not release.
const byHand =
  "That push releases nothing. To release, start Release by hand from main afterwards.";
const rerun =
  'If its run stopped halfway, open that run and choose "Re-run failed jobs". Otherwise:';

function requireBinariesVersion(
  requested: string,
  version: string,
  isReleased: (candidate: string) => boolean,
): void {
  const raise =
    `Raise packagingRevision in binaries/sources/revision.json, set ${binariesLine} to that version, and`
    + " push both.";
  const correct = `Set ${binariesLine} to "${version}" and push again.`;
  if (isReleased(requested)) {
    throw new Error(
      `${requested} is released already. Who acts: whoever wanted this release. ${rerun} ${
        requested === version || isReleased(version) ? raise : correct
      }`,
    );
  }
  if (requested !== version) {
    throw new Error(
      isReleased(version)
        ? `main still contains ${version}, which is released already. Who acts: a maintainer.`
          + ` Raise packagingRevision in binaries/sources/revision.json and push. ${byHand}`
        : `main contains ${version}, but ${triggerFile} asks for ${requested}. Who acts: whoever changed the file. ${correct}`,
    );
  }
}

function requireWrapperVersion(
  requested: string,
  isReleased: (candidate: string) => boolean,
): void {
  const who = "Who acts: whoever changed " + triggerFile + ".";
  // Without leading zeros: npm would publish 0.01.0 as 0.1.0.
  if (!/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(requested) || requested === "0.0.0") {
    throw new Error(
      `"${requested}" is no version to release. ${who} Set ${wrapperLine} to three numbers such as 0.2.0.`,
    );
  }
  if (isReleased(requested)) {
    throw new Error(
      `${requested} of the Node.js wrapper is released already. ${who} ${rerun} Set ${wrapperLine} to the next version.`,
    );
  }
}

/** Reads from the variables of the workflow's step what kind of run this is. */
export function releaseRun(env: Readonly<Record<string, string | undefined>>): ReleaseRun {
  return {
    event: env["GITHUB_EVENT_NAME"] ?? "",
    before: env["BEFORE"] ?? "",
    ref: env["GITHUB_REF"] ?? "",
    dryRun: env["DRY_RUN"] === "true",
    product: env["PRODUCT"] ?? "",
    fork: env["FORK"] === "true",
    local: env["ACT"] === "true",
  };
}

if (import.meta.main) {
  const env = process.env;
  const plan = planRelease(root, releaseRun(env));
  const products = [
    ...plan.binaries ? [plan.version] : [],
    ...plan.wrapper === "" ? [] : [plan.wrapper + " of the Node.js wrapper"],
  ].join(" and ");
  console.log(
    products === ""
      ? "This run releases nothing."
      : `This run ${plan.publish ? "releases" : "only tries"} ${products}.`,
  );
  appendFileSync(env["GITHUB_OUTPUT"]!,
    Object.entries(plan).map(([name, value]) => `${name}=${value}\n`).join(""));
}
