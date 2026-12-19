/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Which run of the Release workflow publishes what, and how `main` gets the next version afterwards. */
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareNextRevision, prepareNextWrapper } from "../binaries/next-version.ts";
import { root } from "../binaries/paths.ts";
import {
  planRelease,
  releaseRun,
  requestedVersion,
  triggerFile,
} from "../binaries/release-trigger.ts";
import { sources } from "../binaries/sources/sources.ts";
import { temporaryDirectories } from "./temporary-directories.ts";

const { directory, cleanup } = temporaryDirectories("release-trigger");
const pins = "binaries/sources/sources.json";
const revision = "binaries/sources/revision.json";
const manifest = "wrappers/node/package.json";
const binaries = "BINARIES_RELEASE_VERSION";
const wrapper = "NODE_WRAPPER_RELEASE_VERSION";

/** A clone of `remote`, as the workflow checks it out. */
let repository: string;
let remote: string;

function git(where: string, ...args: string[]): string {
  return execFileSync("git", ["-C", where, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
}

/** Commits the given files to the repository and pushes them to `main`. Returns the commit before the push. */
async function push(where: string, files: Readonly<Record<string, string>>): Promise<string> {
  const before = git(where, "rev-parse", "HEAD");
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(where, path)), { recursive: true });
    await writeFile(join(where, path), text);
  }
  git(where, "add", "--all");
  git(where, "commit", "--quiet", "--message", "change");
  git(where, "push", "--quiet", "origin", "HEAD:refs/heads/main");
  return before;
}

async function clone(): Promise<string> {
  const path = await directory();
  git(path, "clone", "--quiet", remote, ".");
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@example.invalid"],
    ["core.autocrlf", "false"],
  ]) {
    git(path, "config", key!, value!);
  }
  return path;
}

const trigger = (version: string, node = "0.0.0"): Record<string, string> => ({
  [triggerFile]: `# A comment\n${binaries}="${version}"\n${wrapper}="${node}"\n`,
});
const packaged = (version: string): string =>
  `{\n  "name": "w", "version": "${version}",\n  "a": ["b"]\n}\n`;
const pinned = (postgresql: string): string =>
  JSON.stringify([{ ...sources.find(source => source.id === "postgresql"), version: postgresql }]);
const counted = (packagingRevision: number): string => JSON.stringify({ packagingRevision });

beforeEach(async () => {
  remote = await directory();
  git(remote, "init", "--quiet", "--bare", "--initial-branch=main");
  repository = await clone();
  git(repository, "commit", "--quiet", "--allow-empty", "--message", "first");
  await push(repository, {
    ...trigger("18.7-r1"),
    [pins]: pinned("18.7"),
    [revision]: counted(2),
    [manifest]: packaged("0.1.0-dev"),
  });
  git(repository, "tag", "native-v18.7-r1");
  git(repository, "push", "--quiet", "--tags");
  vi.spyOn(console, "log").mockReturnValue(undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

const onPush = (before: string) =>
  planRelease(repository, { event: "push", before, ref: "refs/heads/main", dryRun: false });
const byHand = (dryRun: boolean, ref = "refs/heads/main", product = "binaries") =>
  planRelease(repository, { event: "workflow_dispatch", before: "", ref, dryRun, product });
const nothing = { binaries: false, wrapper: "", publish: false, version: "18.7-r2" };
const everything = { ...nothing, binaries: true, publish: true };

it("releases on a push that changes the version, and only then", async () => {
  expect(onPush(await push(repository, trigger("18.7-r2")))).toEqual(everything);
  // Neither a later push, with the release still running or failed, nor another comment or line ending.
  expect(onPush(await push(repository, { "another.txt": "" }))).toEqual(nothing);
  const text =
    `# Another comment\r\n${binaries}="18.7-r2" # this one, too\r\n${wrapper}="0.0.0"\r\n`;
  expect(onPush(await push(repository, { [triggerFile]: text }))).toEqual(nothing);
});

it("releases the wrapper with the version of its own line, alone or together with the binaries", async () => {
  const alone = await push(repository, trigger("18.7-r1", "0.1.0"));
  expect(onPush(alone)).toEqual({ ...nothing, wrapper: "0.1.0", publish: true });
  expect(onPush(await push(repository, trigger("18.7-r2", "0.2.0")))).toEqual({
    ...everything,
    wrapper: "0.2.0",
  });
  // By hand, each product on its own or both. A trial has the version that a release would have.
  expect(byHand(true, "refs/heads/main", "node-wrapper")).toEqual({ ...nothing, wrapper: "0.2.0" });
  expect(byHand(false, "refs/heads/main", "node-wrapper")).toEqual({
    ...nothing,
    wrapper: "0.2.0",
    publish: true,
  });
  expect(byHand(true, "refs/heads/main", "both")).toEqual({
    ...everything,
    wrapper: "0.2.0",
    publish: false,
  });
  expect(byHand(false, "refs/heads/main", "both")).toEqual({ ...everything, wrapper: "0.2.0" });
});

it("releases nothing when a push takes back a version that was never released", async () => {
  await push(repository, trigger("18.7-r2", "0.1.0"));
  expect(onPush(await push(repository, trigger("18.7-r1", "0.0.0")))).toEqual(nothing);
  // Git would find the tag of 18.7-r1 for this one, too.
  await push(repository, trigger("18.7-r2"));
  const typo = await push(repository, trigger("18.7-r*"));
  expect(() => onPush(typo)).toThrow("asks for 18.7-r*");
  // One line does not hold up the other, and the same version can be requested again.
  await push(repository, trigger("18.7-r2"));
  expect(onPush(await push(repository, trigger("18.7-r1", "0.1.0")))).toEqual({
    ...nothing,
    wrapper: "0.1.0",
    publish: true,
  });
  expect(onPush(await push(repository, trigger("18.7-r2", "0.1.0")))).toEqual(everything);
});

it.each([
  ["0.0.0", "is no version to release"],
  ["1.0", "is no version to release"],
  ["0.02.0", "is no version to release"],
  ["0.2.0-dev", "is no version to release"],
  ["0.1.0", "0.1.0 of the Node.js wrapper is released already"],
])("refuses %s for the wrapper", async (version, message) => {
  for (const tag of ["node-v0.1.0", "node-v0.1.1"]) git(repository, "tag", tag);
  git(repository, "push", "--quiet", "--tags");
  // From a released version: from any other one, the first and the last case would take that request back.
  await push(repository, trigger("18.7-r1", "0.1.1"));
  const before = await push(repository, trigger("18.7-r1", version));
  expect(() => onPush(before)).toThrow(message);
});

it("releases nothing on the push that introduces the file", async () => {
  git(repository, "rm", "--quiet", triggerFile);
  await push(repository, { "another.txt": "" });
  expect(onPush(await push(repository, trigger("18.7-r2")))).toEqual(nothing);
});

it("finds the version among several commits of one push", async () => {
  const before = await push(repository, trigger("18.7-r2"));
  await push(repository, { "another.txt": "" });
  expect(onPush(before)).toEqual(everything);
});

it("refuses a version that is released, or that main does not contain, and names the right one", async () => {
  git(repository, "tag", "native-v18.6-r1");
  git(repository, "push", "--quiet", "--tags");
  const older = await push(repository, trigger("18.6-r1"));
  expect(() => onPush(older)).toThrow(
    /18\.6-r1 is released already[\s\S]*"Re-run failed jobs"[\s\S]*"18\.7-r2"/,
  );
  const wrong = await push(repository, trigger("18.7-r3"));
  expect(() => onPush(wrong)).toThrow(/main contains 18\.7-r2[\s\S]*asks for 18\.7-r3/);
  const unreadable = await push(repository, { [triggerFile]: `${binaries}=18.7-r2\n` });
  expect(() => onPush(unreadable)).toThrow(
    /no line BINARIES_RELEASE_VERSION="\.\.\."[\s\S]*That push releases nothing\.[\s\S]*start Release by hand/,
  );
  // As the message says. Nobody can tell which version the line had before, so the correction does not release.
  expect(onPush(await push(repository, trigger("18.7-r2")))).toEqual(nothing);
  expect(byHand(false)).toEqual(everything);
});

it("names the product that the correction of the other one leaves out", async () => {
  const wrong = await push(repository, trigger("18.7-r3", "0.1.0"));
  expect(() => onPush(wrong)).toThrow(
    /Set BINARIES_RELEASE_VERSION to "18\.7-r2"[\s\S]*The other product was not released either\.[\s\S]*by hand/,
  );
  expect(onPush(await push(repository, trigger("18.7-r2", "0.1.0")))).toEqual(everything);
  expect(byHand(false, "refs/heads/main", "node-wrapper")).toEqual({
    ...nothing,
    wrapper: "0.1.0",
    publish: true,
  });
});

it("releases nothing when somebody synchronizes a fork", async () => {
  // It gets our commits, but not our tags.
  const before = await push(repository, trigger("18.7-r2", "0.1.0"));
  const run = { event: "push", before, ref: "refs/heads/main", dryRun: false };
  expect(planRelease(repository, { ...run, fork: true })).toEqual(nothing);
});

it("never releases when act runs the workflow on somebody's computer", async () => {
  const before = await push(repository, trigger("18.7-r2", "0.1.0"));
  // With the variable that act sets, so that the test also notices when nothing reads it any more.
  const withAct = (env: Record<string, string>) =>
    planRelease(repository, releaseRun({ ACT: "true", GITHUB_REF: "refs/heads/main", ...env }));
  expect(withAct({ GITHUB_EVENT_NAME: "push", BEFORE: before })).toEqual(nothing);
  const manual = { GITHUB_EVENT_NAME: "workflow_dispatch", PRODUCT: "both" };
  expect(() => withAct(manual)).toThrow("Only GitHub can release");
  expect(withAct({ ...manual, DRY_RUN: "true" })).toEqual({
    ...everything,
    wrapper: "0.1.0",
    publish: false,
  });
});

it("refuses a release whose revision was not raised after the last one", async () => {
  const before = await push(repository, { ...trigger("18.7-r2"), [revision]: counted(1) });
  expect(() => onPush(before)).toThrow(
    /Raise packagingRevision in binaries\/sources\/revision\.json and push\. That push releases nothing\./,
  );
  expect(onPush(await push(repository, { [revision]: counted(2) }))).toEqual(nothing);
  expect(byHand(false)).toEqual(everything);
});

it("publishes by hand only from main, what the file asks for, and tries everything in a dry run", async () => {
  expect(byHand(true)).toEqual({ ...everything, publish: false });
  expect(byHand(true, "refs/heads/other")).toEqual({ ...everything, publish: false });
  // The file asks for no new version yet. So a trial of the wrapper has the one that main prepares.
  expect(byHand(true, "refs/heads/main", "node-wrapper")).toEqual({ ...nothing, wrapper: "0.1.0" });
  // The last version in the file is released. Without this check, an old one could be published by mistake.
  expect(() => byHand(false)).toThrow("18.7-r1 is released already");
  await push(repository, trigger("18.7-r2"));
  expect(byHand(false)).toEqual(everything);
  expect(() => byHand(false, "refs/heads/other")).toThrow("Only main");
  // A trial refuses what a release would refuse. But following the advice for a release on main would publish.
  await push(repository, trigger("18.7-r3"));
  expect(() => byHand(true)).toThrow(/asks for 18\.7-r3.* To only try it, push that to a branch/);
});

it("raises the revision on main after a release, beside what was pushed meanwhile", async () => {
  await push(await clone(), { "meanwhile.txt": "" });
  // As when somebody else pushes at the same moment.
  await writeFile(join(remote, "hooks", "pre-receive"),
    "#!/bin/sh\nif [ ! -f refused ]; then touch refused; exit 1; fi\n", { mode: 0o755 });
  await prepareNextRevision(repository, "18.7-r2");
  const now = await clone();
  expect(JSON.parse(await readFile(join(now, revision), "utf8"))).toEqual({ packagingRevision: 3 });
  expect(git(now, "log", "-1", "--format=%an: %s")).toBe(
    "github-actions[bot]: chore: start 18.7-r3 after the release of 18.7-r2",
  );
  expect(git(now, "ls-files")).toContain("meanwhile.txt");
  // Running the job again changes nothing more.
  await prepareNextRevision(repository, "18.7-r2");
  expect(git(await clone(), "rev-parse", "HEAD")).toBe(git(now, "rev-parse", "HEAD"));
});

it("prepares the next version only on GitHub", () => {
  // Without arguments, so that it cannot change anything even if nothing stopped it.
  const script = join(import.meta.dirname, "../binaries/next-version.ts");
  const { GITHUB_ACTIONS: _, ...env } = process.env;
  expect(() => execFileSync(process.execPath, [script], { env, encoding: "utf8", stdio: "pipe" }))
    .toThrow("Only the Release workflow runs this");
});

it.each([
  ["has the next revision already", { [revision]: counted(3) }],
  ["has a new PostgreSQL version", { [pins]: pinned("18.8"), [revision]: counted(1) }],
])("leaves main alone when it %s", async (_, files) => {
  await push(repository, files);
  const before = git(remote, "rev-parse", "main");
  await prepareNextRevision(repository, "18.7-r2");
  expect(git(remote, "rev-parse", "main")).toBe(before);
});

it("starts the wrapper's next patch version on main after a release", async () => {
  await prepareNextWrapper(repository, "0.1.0");
  const now = await clone();
  expect(git(now, "show", "HEAD:" + manifest)).toBe(packaged("0.1.1-dev").trim());
  expect(git(now, "log", "-1", "--format=%s")).toBe(
    "chore: start 0.1.1-dev of the Node.js wrapper after the release of 0.1.0",
  );
  // A correction of an older version must not set main back.
  await push(repository, { [manifest]: packaged("0.3.0-dev") });
  const before = git(remote, "rev-parse", "main");
  await prepareNextWrapper(repository, "0.2.5");
  expect(git(remote, "rev-parse", "main")).toBe(before);
});

it("reads a version from this repository's file", async () => {
  const text = await readFile(join(root, triggerFile), "utf8");
  expect(requestedVersion(text, binaries)).toMatch(/^\d+\.\d+-r\d+$/);
  expect(requestedVersion(text, wrapper)).toMatch(/^\d+\.\d+\.\d+$/);
});
