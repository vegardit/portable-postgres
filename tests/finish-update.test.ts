/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/** Exercises source evidence, failed native jobs and stale-base merge recovery without publishing a PR. */
import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { create } from "tar";
import { afterEach, expect, it, vi } from "vitest";
import {
  parseReview,
  reviewFileFor,
  reviewFiles,
  type Review,
} from "../binaries/artifact/review.ts";
import { artifactTargets, isIcuDataLibrary } from "../binaries/artifact/runtime-layout.ts";
import { fileSha256 } from "../binaries/hash.ts";
import * as processTools from "../binaries/process.ts";
import {
  proposeReviews,
  sourceChanges,
  stopSummary,
  windowsReceipts,
} from "../binaries/sources/build-reviews.ts";
import { requireCurrentReleasePins } from "../binaries/sources/git-pins.ts";
import {
  finish,
  nativeResult,
  pendingReviewFilesStep,
  pendingReviewStep,
  trackedReviewsStep,
} from "../binaries/sources/finish-update.ts";
import { cachedArchivePath, type Source, sources } from "../binaries/sources/sources.ts";
import { archiveUrl, type Upstream } from "../binaries/sources/update.ts";
import { refreshedReview, type SourceChange } from "../binaries/sources/update-review.ts";
import { UpdateStoppedError } from "../binaries/sources/update-rules.ts";
import { compareLinkReceipts } from "../binaries/windows/review-links.ts";
import { createCandidate, hostRequirementsFixture, reviewedFixture } from "./candidate.ts";
import { temporaryDirectories } from "./temporary-directories.ts";

const { directory, cleanup } = temporaryDirectories("finish-source-update");
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await cleanup();
});

function successfulJobs() {
  return [
    "Compare targets",
    "Select native checks",
    "Native release readiness",
    ...artifactTargets.map(t => "Build (" + t + ")"),
  ].map(name => ({
    name,
    conclusion: "success",
    steps: ["Check: release review", trackedReviewsStep].map(step => ({
      name: step,
      conclusion: "success",
    })),
  }));
}

const updaterAssociation = (number: number, head: string, baseId = 10, baseRef = "main") => ({
  number,
  base: { ref: baseRef, repo: { id: baseId } },
  head: { ref: "dependencies/sources", repo: { id: 10 }, sha: head },
});

function buildEvent(head: string, pulls: unknown[]): string {
  return JSON.stringify({
    repository: { id: 10 },
    workflow_run: { head_sha: head, pull_requests: pulls },
  });
}

it("selects exactly one local PR association before checking the updater refs", async () => {
  const head = "a".repeat(40);
  const local = updaterAssociation(7, head);
  const foreign = updaterAssociation(19, head, 20);
  const runner = await directory();
  const event = join(runner, "event.json");
  const output = join(runner, "outputs");
  await writeFile(output, "");
  for (const [key, value] of Object.entries({
    GH_REPO: "o/r",
    RUN_ID: "1",
    HEAD_SHA: head,
    RUNNER_TEMP: runner,
    GITHUB_EVENT_PATH: event,
    GITHUB_OUTPUT: output,
  })) vi.stubEnv(key, value);
  const api = vi.spyOn(processTools, "capture").mockReturnValue('{"state":"closed"}');
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const cases: Array<[string, unknown[], boolean]> = [
    ["single local", [local], true],
    ["foreign first", [foreign, local], true],
    ["local first", [local, foreign], true],
    ["foreign only, colliding number", [updaterAssociation(7, head, 20)], false],
    ["no associations", [], false],
    ["local sibling after main", [local, updaterAssociation(8, head, 10, "maintenance")], false],
    ["local sibling before main", [updaterAssociation(8, head, 10, "maintenance"), local], false],
    ["unidentified base", [local, { base: { repo: null } }], false],
    ["missing head repository", [{ ...local, head: { ...local.head, repo: null } }], false],
    ["foreign head", [{ ...local, head: { ...local.head, repo: { id: 20 } } }], false],
    ["different head branch", [{ ...local, head: { ...local.head, ref: "other" } }], false],
    ["different head commit", [updaterAssociation(7, "b".repeat(40))], false],
    ["different local base", [updaterAssociation(7, head, 10, "maintenance")], false],
  ];
  for (const [name, associations, selected] of cases) {
    api.mockClear();
    log.mockClear();
    await writeFile(event, buildEvent(head, associations));
    await finish("prepare");
    expect(api.mock.calls.map(([, args]) => args), name)
      .toEqual(selected ? [["api", "repos/o/r/pulls/7"]] : []);
    if (!selected) {
      expect(log, name).toHaveBeenCalledWith(expect.stringContaining("Skipping publication"));
    }
  }
  await expect(readFile(output, "utf8")).resolves.toBe("");
});

it("requires all six native results and reads a pending review from its marker steps", async () => {
  const jobs = successfulJobs();
  expect(nativeResult(jobs)).toBe("green");
  expect(nativeResult(jobs.slice(0, -1))).toBeUndefined();
  // A finished Build has also checked the reviews of all targets together.
  const compare = jobs[0]!;
  const checked = compare.steps.pop()!;
  expect(nativeResult(jobs)).toBeUndefined();
  compare.steps.push({ ...checked, conclusion: "skipped" });
  expect(nativeResult(jobs)).toBeUndefined();
  compare.steps.at(-1)!.conclusion = "success";
  expect(nativeResult(jobs)).toBe("green");
  // A pending review of the updater's pull request fails nothing: a step that only runs then marks it,
  // and the check of the tracked reviews is skipped.
  compare.steps.at(-1)!.conclusion = "skipped";
  compare.steps.push({ name: pendingReviewFilesStep, conclusion: "success" });
  expect(nativeResult(jobs)).toBe("review");
  const build = jobs.at(-1)!;
  build.steps.push({ name: pendingReviewStep, conclusion: "success" });
  expect(nativeResult(jobs)).toBe("review");
  // A target with a pending review needs proposed review files in the same Build.
  compare.steps.pop();
  expect(nativeResult(jobs)).toBeUndefined();
  compare.steps.push({ name: pendingReviewFilesStep, conclusion: "skipped" });
  expect(nativeResult(jobs)).toBeUndefined();
  compare.steps.at(-1)!.conclusion = "success";
  // Any failure ends the automatic path, as a stopped update does.
  compare.steps.push({ name: "Prepare: source update reviews", conclusion: "failure" });
  compare.conclusion = "failure";
  expect(nativeResult(jobs)).toBeUndefined();
  compare.steps.pop();
  compare.conclusion = "success";
  build.steps.push({ name: "Test: native SQL", conclusion: "failure" });
  build.conclusion = "failure";
  expect(nativeResult(jobs)).toBeUndefined();
  // The finalizer reads the steps by the names that the Build workflow gives them.
  const workflow = await readFile(new URL("../.github/workflows/build.yml", import.meta.url),
    "utf8");
  for (
    const name of [
      pendingReviewStep,
      pendingReviewFilesStep,
      trackedReviewsStep,
      "Check: release review",
    ]
  ) {
    expect(workflow).toContain('- name: "' + name + '"');
  }
});

it("checks pinned archive bytes even when the shipped file and notice inventory is identical", {
  timeout: 60_000,
}, async () => {
  const cwd = await directory();
  const source = sources.find(pin => pin.id === "pg_textsearch")!;
  const pin = async (
    version: string,
    code: string,
    controlVersion = version,
    license: string | Buffer = "PostgreSQL License",
    files: Readonly<Record<string, string | Buffer>> = {},
  ): Promise<Source> => {
    await mkdir(join(cwd, version));
    await writeFile(join(cwd, version, "extension.c"), code);
    await writeFile(join(cwd, version, "LICENSE"), license);
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(cwd, version, path)), { recursive: true });
      await writeFile(join(cwd, version, path), text);
    }
    await writeFile(join(cwd, version, "pg_textsearch.control"),
      "default_version = '" + controlVersion + "'\n");
    await writeFile(join(cwd, version, "pg_textsearch--" + version + ".sql"), "SELECT 1;");
    const file = join(cwd, version + ".tgz");
    await create({ file, cwd, gzip: true }, [version]);
    const sha256 = await fileSha256(file);
    await rename(file, cachedArchivePath(cwd, source.id, sha256));
    return { ...source, version, sha256, url: archiveUrl(source.upstream as Upstream, version) };
  };
  const old = await pin("1.0", "existing implementation");
  const repacked = await pin("1.1", "existing implementation");
  const modified = await pin("1.2", "added implementation");
  const sameControl = await pin("1.3", "existing implementation", "1.0");
  const identical = {
    id: source.id,
    reasons: [],
    notes: [],
    licenceFiles: [],
    refreshedNotices: {},
  };
  const [controlOnly] = await sourceChanges([old], [sameControl], cwd);
  expect(controlOnly).toMatchObject(identical);
  expect(controlOnly?.evidence).toContain("All entries match");
  const [same] = await sourceChanges([old], [repacked], cwd);
  expect(same).toMatchObject(identical);
  expect(same?.evidence).toContain("All entries match");
  const approved = new Map([[source.id, ["PostgreSQL"]]]);
  const reasons = async (from: Source, to: Source): Promise<string[]> =>
    (await sourceChanges([from], [to], cwd, approved))[0]!.reasons;
  // Code changes under unchanged license terms need no maintainer decision.
  const [automatic] = await sourceChanges([old], [modified], cwd, approved);
  expect(automatic).toMatchObject({
    fromSha256: old.sha256,
    toSha256: modified.sha256,
    licenses: ["PostgreSQL"],
    reasons: [],
    licenceFiles: [],
  });
  expect(automatic?.evidence).toContain(
    "1 changed path. No license file is new or has a changed text, every file that ships as a notice"
      + " keeps its notice text",
  );
  // A GPL header copied to an existing file stops, in prose and in its short form.
  const relicensed = await pin("1.4", "/* GNU General Public License */ added implementation");
  await expect(reasons(old, relicensed)).resolves.toEqual([
    "license name new to its path: GPL in extension.c",
  ]);
  const short = await pin("1.41", "/* Released under the GPLv2. */ added implementation");
  await expect(reasons(old, short)).resolves.toEqual([
    "license name new to its path: GPL in extension.c",
  ]);
  // Prose that names no single license stops as well; a license that the reviews approve is a note.
  const vague = await pin("1.42", "/* Distributed under a BSD license. */ added implementation");
  await expect(reasons(old, vague)).resolves.toEqual([
    "license name new to its path: BSD (variant not stated) in extension.c",
  ]);
  const [named] = await sourceChanges(
    [old],
    [await pin("1.43", "/* Released under the PostgreSQL License. */ added implementation")],
    cwd,
    approved,
  );
  expect(named).toMatchObject({
    reasons: [],
    notes: ["approved license named at a new place: PostgreSQL in extension.c"],
  });
  // The license file ships as a notice: other terms stop, a moved year or spacing refreshes its hash.
  const newLicense = await pin("1.5", "existing implementation", "1.5", "MIT License");
  const [changedLicense] = await sourceChanges([old], [newLicense], cwd, approved);
  expect(changedLicense).toMatchObject({
    reasons: [
      "shipped notice text changed: LICENSE",
      "license name new to its path: MIT in LICENSE",
    ],
    licenceFiles: ["LICENSE"],
    diffs: { LICENSE: expect.stringContaining("+MIT License") },
  });
  const dated = await pin("1.51", "existing implementation", "1.51", "Copyright (c) 2025 Example");
  const [redated] = await sourceChanges(
    [dated],
    [await pin("1.52", "existing implementation", "1.52", "Copyright (c)  2026 Example\n")],
    cwd,
    approved,
  );
  expect(redated).toMatchObject({
    reasons: [],
    refreshedNotices: {
      ["notices/" + source.id + ".txt"]: expect.stringMatching(/^[0-9a-f]{64}$/),
    },
  });
  // The spelling of the Apache Software Foundation names version 2.0 as well.
  const apache = await pin("1.44",
    "/* Licensed under the Apache Software License, Version 2.0 */ added implementation");
  await expect(reasons(old, apache)).resolves.toEqual([
    "license name new to its path: Apache-2.0 in extension.c",
  ]);
  // A stated BSD variant and ISC are named exactly; "New BSD License" is not a BSD license of unknown variant.
  for (const [version, wording, name] of [
    ["1.46", "the BSD 3-Clause License", "BSD-3-Clause"],
    ["1.47", "the New BSD License", "BSD-3-Clause"],
    ["1.48", "the ISC License", "ISC"],
    // A name that the list does not know stops under the wording of the text.
    ["1.49", "the Example Public License", "Unrecognized (Example Public License)"],
    // lz4 1.10.0 names BSD-2-Clause-Patent, which is not the BSD-2-Clause that its reviews approve.
    ["1.4901", "the BSD-2-Clause-Patent License", "BSD (other variant)"],
    ["1.4902", "the BSD 4-Clause License", "BSD (other variant)"],
    ["1.4903", "the 2-Clause BSD License", "BSD-2-Clause"],
    // The GPL also goes by its name without "GNU"; a longer name that ends alike is another license.
    ["1.4904", "the General Public License", "GPL"],
    [
      "1.4905",
      "the Example General Public License",
      "Unrecognized (Example General Public License)",
    ],
  ] as const) {
    const worded = await pin(version, "/* Licensed under " + wording + ". */ added implementation");
    await expect(reasons(old, worded)).resolves.toEqual([
      "license name new to its path: " + name + " in extension.c",
    ]);
  }
  const opening = await pin("1.4906",
    "/* Under the Example Public License. */ added implementation");
  await expect(reasons(old, opening)).resolves.toEqual([
    "license name new to its path: Unrecognized (Example Public License) in extension.c",
  ]);
  // A file that drops its approved alternative adds no name, and still changes its terms.
  const dual = await pin("1.491",
    "/* MIT License or GNU General Public License */ existing implementation");
  const single = await pin("1.492", "/* GNU General Public License */ existing implementation");
  const [narrowed] = await sourceChanges([dual], [single], cwd, new Map([[source.id, ["MIT"]]]));
  expect(narrowed?.reasons).toEqual([
    "approved license no longer named: MIT in extension.c, which still names GPL",
  ]);
  // The diff shows a text in the encoding that the comparison read it in.
  const latin = (holder: string) =>
    Buffer.from("Copyright (c) 2020 " + holder + " Example", "latin1");
  const [recoded] = await sourceChanges(
    [await pin("1.493", "existing implementation", "1.493", latin("Andr\u00E9"))],
    [await pin("1.494", "existing implementation", "1.494", latin("Andr\u00E8"))],
    cwd,
    approved,
  );
  expect(recoded?.diffs).toEqual({
    LICENSE: expect.stringContaining("+Copyright (c) 2020 Andr\u00E8 Example"),
  });
  // A UTF-16 file is read as the notice scan reads it.
  const wide = await pin("1.45", "existing implementation", "1.45", undefined, {
    "resource.rc": Buffer.from("\uFEFF// SPDX-License-Identifier: GPL-2.0-only\n", "utf16le"),
  });
  await expect(reasons(old, wide)).resolves.toEqual([
    "license name new to its path: GPL in resource.rc",
    "license name new to its path: GPL-2.0-only in resource.rc",
  ]);
  // A further license file stops at any path, also one with a space.
  const second = await pin("1.53", "existing implementation", "1.53", undefined, {
    "my docs/COPYING": "Permission to use",
  });
  await expect(reasons(old, second)).resolves.toEqual(["new license file: my docs/COPYING"]);
  // Ordinary one-line SPDX headers are followed by code, with either line ending.
  for (const [version, eol] of [["1.6", "\n"], ["1.7", "\r\n"]] as const) {
    const header = await pin(version,
      "// SPDX-License-Identifier: GPL-2.0-only" + eol + "int x;" + eol);
    // The short form inside the identifier is a finding of its own.
    await expect(reasons(old, header)).resolves.toEqual([
      "license name new to its path: GPL in extension.c",
      "license name new to its path: GPL-2.0-only in extension.c",
    ]);
  }
  // Terms used by excluded examples or tools do not cover a new location elsewhere in the tree.
  const gpl = "/* SPDX-License-Identifier: GPL-2.0-only */\nint x;\n";
  const layout = { "src/a.c": "int a;\n", "src/tools/gen.c": gpl, "examples/demo.c": gpl };
  const tree = await pin("2.0", "existing implementation", "2.0", undefined, layout);
  for (const [version, path] of [["2.1", "runtime/x.c"], ["2.2", "src/new/x.c"]] as const) {
    const added = await pin(version, "existing implementation", version, undefined, {
      ...layout,
      [path]: gpl,
    });
    await expect(reasons(tree, added)).resolves.toEqual([
      "license name new to its path: GPL in " + path,
      "license name new to its path: GPL-2.0-only in " + path,
    ]);
  }
  // A new file in a directory whose own files already use the same terms is still accepted.
  const sibling = await pin("2.3", "existing implementation", "2.3", undefined, {
    ...layout,
    "src/tools/more.c": gpl,
  });
  await expect(reasons(tree, sibling)).resolves.toEqual([]);
});

it("recognizes contrib SQL and Windows linker changes only for the producing source", async () => {
  const target = "windows-x64";
  const manifest = await createCandidate(await directory(), target);
  const review = {
    licenseInventory: reviewedFixture(manifest),
    hostRequirements: hostRequirementsFixture(target),
  };
  const tracked = (r: Review) => ({ file: reviewFileFor(target, r), review: r });
  const change = (id: string, findings: Partial<SourceChange> = {}): SourceChange[] => [{
    id,
    from: "1.0",
    to: "1.1",
    fromSha256: "1".repeat(64),
    toSha256: "2".repeat(64),
    evidence: "Fixture evidence",
    licenses: ["PostgreSQL"],
    reasons: [],
    notes: [],
    licenceFiles: [],
    refreshedNotices: {},
    changedNotices: [],
    diffs: {},
    ...findings,
  }];
  const old = structuredClone(review);
  const pg = old.licenseInventory.components.find(c => c.id === "postgresql")!;
  const sql = "share/extension/pg_stat_statements--1.0--1.1.sql";
  expect(pg.files).toContain(sql);
  pg.files = pg.files.filter(path => path !== sql);
  expect.soft(() =>
    refreshedReview(tracked(old), tracked(review), manifest, change("postgresql"), "base")
  ).not.toThrow();
  const unexpected = structuredClone(review);
  unexpected.licenseInventory.components.find(c => c.id === "postgresql")!.files.push(
    "share/extension/pg_stat_statements--9.9.sql",
  );
  expect(() =>
    refreshedReview(tracked(old), tracked(unexpected), manifest, change("postgresql"), "base")
  )
    .toThrow("unexplained file");

  const images = manifest.files.filter(file => file.kind === "file").filter(file =>
    /\.(exe|dll)$/.test(file.path)
  );
  const hashes = images.map(file => file.path + " " + file.sha256).join("\n");
  for (const [source, path] of [
    ["zlib", "bin/libz.dll"],
    ["postgresql", "bin/postgres.exe"],
  ] as const) {
    const snapshot = (prior: boolean) => {
      const classified = images.filter(file => !isIcuDataLibrary(file.path, target))
        .map(file =>
          file.path + " crt.a(base.o)" + (prior && file.path === path ? " crt.a(old.o)" : "")
        ).join("\n");
      const measured = structuredClone(review);
      measured.licenseInventory.components.find(c => c.id === "mingw-runtime")!.toolchain =
        "clang64 packages / " + hash("sha256", classified);
      return { tracked: tracked(measured), text: hashes + "\n\n" + classified + "\n" };
    };
    const before = snapshot(true);
    const after = snapshot(false);
    const receipts = { previous: before.text, current: after.text };
    const proposal = (id: string) =>
      refreshedReview(before.tracked, after.tracked, manifest, change(id), "base", receipts);
    expect.soft(() => proposal(source)).not.toThrow();
    expect(() => proposal("pgvector")).toThrow("Unexpected change to linker inputs of " + path);
  }
});

it("proposes reviews only when no source and no target has a reason to stop", async () => {
  const target = "windows-x64";
  const manifest = await createCandidate(await directory(), target);
  const review = {
    licenseInventory: reviewedFixture(manifest),
    hostRequirements: hostRequirementsFixture(target),
  };
  const tracked = (r: Review) => ({ file: reviewFileFor(target, r), review: r });
  const change = (id: string, findings: Partial<SourceChange> = {}): SourceChange => ({
    id,
    from: "1.0",
    to: "1.1",
    fromSha256: "1".repeat(64),
    toSha256: "2".repeat(64),
    evidence: "Fixture evidence",
    licenses: ["PostgreSQL"],
    reasons: [],
    notes: [],
    licenceFiles: [],
    refreshedNotices: {},
    changedNotices: [],
    diffs: {},
    ...findings,
  });
  const previous = structuredClone(review);
  const reviewed = previous.licenseInventory.components.find(c => c.id === "pgvector")!;
  reviewed.noticeSignatures = [
    "Copyright (c) YYYY, Example Group | Permission to use is hereby granted",
    "licence file LICENSE sha256:" + "1".repeat(64),
  ];
  const measured = (edit: (component: typeof reviewed, all: Review) => void): Review => {
    const draft = structuredClone(previous);
    edit(draft.licenseInventory.components.find(c => c.id === "pgvector")!, draft);
    return draft;
  };
  const propose = (draft: Review, ...changes: SourceChange[]) =>
    proposeReviews([{
      target,
      previous: tracked(previous),
      draft: tracked(draft),
      manifest,
      tracked: tracked(previous).file,
    }], changes, "base");
  const stopped = (draft: Review, ...changes: SourceChange[]): UpdateStoppedError => {
    try {
      propose(draft, ...changes);
    } catch (error) {
      if (error instanceof UpdateStoppedError) return error;
      throw error;
    }
    throw new Error("Expected the update to stop");
  };

  // Notice lines of a known holder in another combination are recorded, not a reason.
  const rearranged = measured(component => {
    component.noticeSignatures = [
      "Portions Copyright (c) YYYY, Example Group",
      "licence file LICENSE sha256:" + "1".repeat(64),
    ];
  });
  const accepted = propose(rearranged, change("pgvector"));
  expect(accepted.notes).toEqual([
    target + ": pgvector: notice signatures: 1 added, 1 gone, no new copyright holder",
  ]);
  const proposal = accepted.proposals.get(target) as ReturnType<typeof tracked>["file"];
  const refreshed = proposal.licenseInventory.components.find(c => c.id === "pgvector")!;
  expect(refreshed.noticeSignatures).toEqual(
    rearranged.licenseInventory.components.find(c => c.id === "pgvector")!.noticeSignatures,
  );
  expect(refreshed.evidence[0]).toContain("add no copyright holder and no license file.");
  // The same difference in a component that is not an updated source still stops.
  expect(stopped(rearranged, change("hypopg"))).toMatchObject({
    reasons: [],
    blockers: [target + ": licenses or notices changed for pgvector"],
  });

  // Every stop is an error before any proposal exists: a new holder, a reason of the archive comparison
  // of any source, and a license file that only the built tree shows.
  const holder = measured(component => {
    component.noticeSignatures!.push("Copyright YYYY Acme Corp. All rights reserved.");
  });
  expect(stopped(holder, change("pgvector")).reasons).toEqual([
    target + ": pgvector: new copyright holder: acme corp",
  ]);
  expect(stopped(previous, change("hypopg", { reasons: ["new license file: COPYING"] })).reasons)
    .toEqual(["hypopg 1.0 to 1.1: new license file: COPYING"]);
  // One entry that stops leaves no proposal for the entry that would have passed.
  const entry = (draft: Review) => ({
    target,
    previous: tracked(previous),
    draft: tracked(draft),
    manifest,
    tracked: tracked(previous).file,
  } as const);
  expect(proposeReviews([entry(rearranged)], [change("pgvector")], "base").proposals.size).toBe(1);
  expect(() => proposeReviews([entry(rearranged), entry(holder)], [change("pgvector")], "base"))
    .toThrow(
      expect.objectContaining({
        reasons: [target + ": pgvector: new copyright holder: acme corp"],
        blockers: [],
      }),
    );
  const licence = measured(component => {
    component.noticeSignatures![1] = "licence file LICENSE sha256:" + "2".repeat(64);
  });
  expect(stopped(licence, change("pgvector")).blockers).toEqual([
    "The built tree has a new or changed license file that the archive comparison did not report: LICENSE",
  ]);
  expect(
    stopped(licence, change("pgvector", {
      reasons: ["license file text changed: LICENSE"],
      licenceFiles: ["LICENSE"],
    })),
  ).toMatchObject({
    reasons: ["pgvector 1.0 to 1.1: license file text changed: LICENSE"],
    blockers: [],
  });

  // A shipped notice may change its bytes only when the archive comparison read the new ones, also for
  // another component that cites the same notice.
  const notice = "notices/pgvector.txt";
  const citing = previous.licenseInventory.components.find(c => c.id === "hypopg")!;
  citing.notices.push(notice);
  citing.noticeSha256[notice] = reviewed.noticeSha256[notice]!;
  const shippedSha256 = reviewed.noticeSha256[notice]!;
  // The reviews on the base still record the bytes of the previous release.
  const stale = structuredClone(previous);
  for (const id of ["pgvector", "hypopg"]) {
    stale.licenseInventory.components.find(c => c.id === id)!.noticeSha256[notice] = "3".repeat(64);
  }
  const renew = (...changes: SourceChange[]) =>
    proposeReviews([{
      target,
      previous: tracked(stale),
      draft: tracked(previous),
      manifest,
      tracked: tracked(stale).file,
    }], changes, "base");
  const blockers = (run: () => unknown): readonly string[] => {
    try {
      run();
    } catch (error) {
      if (error instanceof UpdateStoppedError) return error.blockers;
      throw error;
    }
    return [];
  };
  expect(blockers(() => renew(change("pgvector")))).toEqual([
    target + ": licenses or notices changed for pgvector",
  ]);
  // The payload must hold the bytes that the comparison read, not any new bytes at that path.
  expect(
    blockers(() => renew(change("pgvector", { refreshedNotices: { [notice]: "4".repeat(64) } }))),
  ).toEqual([target + ": shipped notice does not have the compared source bytes: " + notice]);
  expect(
    renew(change("pgvector", { refreshedNotices: { [notice]: shippedSha256 } })).proposals.size,
  ).toBe(1);
  // A cited notice that no longer ships is never a refreshed notice: the citation must not vanish unseen.
  const dropped = measured(component => {
    component.notices = component.notices.filter(path => path !== notice);
    delete component.noticeSha256[notice];
  });
  expect(stopped(dropped, change("pgvector")).blockers).toEqual([
    target + ": licenses or notices changed for pgvector",
  ]);

  // A maintainer can accept a changed license text, a changed shipped notice and a new holder together.
  const relicensed = structuredClone(previous);
  const changed = relicensed.licenseInventory.components.find(c => c.id === "pgvector")!;
  changed.noticeSignatures![1] = "licence file LICENSE sha256:" + "2".repeat(64);
  changed.noticeSignatures!.push("Copyright YYYY Acme Corp. All rights reserved.");
  const relicensing = change("pgvector", {
    reasons: ["shipped notice text changed: LICENSE"],
    licenceFiles: ["LICENSE"],
    refreshedNotices: { [notice]: shippedSha256 },
    changedNotices: [notice],
  });
  const decideOn = (branch: unknown, changes: SourceChange[], ...codes: string[]) =>
    proposeReviews(
      [{
        target,
        previous: tracked(stale),
        draft: tracked(relicensed),
        manifest,
        tracked: branch,
      }],
      changes,
      "base",
      undefined,
      () => new Map(codes.map(code => [code, { by: "someone", url: "https://comment" }])),
    );
  const decide = (changes: SourceChange[], ...codes: string[]) =>
    decideOn(tracked(stale).file, changes, ...codes);
  const open = (changes: SourceChange[], ...codes: string[]): UpdateStoppedError => {
    try {
      decide(changes, ...codes);
    } catch (error) {
      if (error instanceof UpdateStoppedError) return error;
      throw error;
    }
    throw new Error("Expected the update to stop");
  };
  const undecided = open([relicensing]);
  expect(undecided.blockers).toEqual([]);
  expect(undecided.reasons).toHaveLength(2);
  expect(undecided.acceptable).toEqual({
    code: expect.stringMatching(/^[0-9a-f]{16}$/),
    licenses: [{ source: "pgvector", names: ["PostgreSQL"] }],
  });
  const { code } = undecided.acceptable!;
  const decided = decide([relicensing], code);
  const completed = (decided.proposals.get(target) as ReturnType<typeof tracked>["file"])
    .licenseInventory.components.find(c => c.id === "pgvector")!;
  expect(completed.noticeSignatures).toEqual(changed.noticeSignatures);
  expect(completed.noticeSha256[notice]).toBe(shippedSha256);
  expect(completed.licenses).toEqual(reviewed.licenses);
  // The next Build reads the published file and must propose nothing, or the update never merges.
  // The file is JSON text, which drops an undefined field, so a clone of the proposal would not show such a difference.
  const published = JSON.stringify(decided.proposals.get(target));
  expect(decideOn(JSON.parse(published), [relicensing], code).proposals.size).toBe(0);
  // The review says who accepted which findings of which archives.
  expect(completed.evidence).toEqual([
    "Continues the pgvector review for " + target + " at base."
    + " The acceptance below covers what changed in its licenses and notices.",
    `Source review for 1.0 (${"1".repeat(64)}) to 1.1 (${"2".repeat(64)}): someone accepted in`
    + " https://comment that the recorded licenses still apply with these changes:"
    + " new copyright holder: acme corp; shipped notice text changed: LICENSE.",
  ]);
  // So does the review of a component that cites the changed notice, whether it is updated as well or not.
  const citingEvidence = ({ proposals }: ReturnType<typeof decide>) =>
    (proposals.get(target) as ReturnType<typeof tracked>["file"])
      .licenseInventory.components.find(c => c.id === "hypopg")!.evidence;
  const shared = "Continues the hypopg review for " + target + " at base."
    + " The acceptance below covers the changed notice that it shares with pgvector."
    + " The text of every other shipped notice matches, and the source notice signatures add no"
    + " copyright holder and no license file.";
  expect(citingEvidence(decided)).toEqual([shared, completed.evidence[1]]);
  expect(citingEvidence(decide([relicensing, change("hypopg")], code)))
    .toEqual([shared, "Fixture evidence", completed.evidence[1]]);
  // A notice that changed only its year needed no decision, so a component that cites it records none.
  const redatedNotice = {
    ...relicensing,
    reasons: ["license name new to its path: GPL in a.c"],
    changedNotices: [],
  };
  const unrelated = decide([redatedNotice], open([redatedNotice]).acceptable!.code);
  expect(citingEvidence(unrelated)).toEqual(
    stale.licenseInventory.components.find(c => c.id === "hypopg")!.evidence,
  );
  // The acceptance covers neither another archive, nor a further finding, nor other licenses in the review files.
  for (const other of [
    { ...relicensing, toSha256: "3".repeat(64) },
    { ...relicensing, fromSha256: "3".repeat(64) },
    {
      ...relicensing,
      reasons: [...relicensing.reasons, "license name new to its path: GPL in a.c"],
    },
    { ...relicensing, licenses: ["MIT", "PostgreSQL"] },
  ]) {
    expect(open([other], code).acceptable!.code).not.toBe(code);
  }
  // One acceptance covers all sources. A finding of a further source needs a new one, which covers both.
  const second = change("hypopg", { reasons: ["new license file: COPYING"] });
  const both = open([relicensing, second], code);
  expect(both.reasons).toHaveLength(3);
  expect(both.acceptable!.licenses.map(({ source }) => source)).toEqual(["pgvector", "hypopg"]);
  expect(citingEvidence(decide([relicensing, second], both.acceptable!.code))).toEqual([
    "Continues the hypopg review for " + target + " at base."
    + " The acceptances below cover what changed in its licenses and notices.",
    expect.stringContaining("with these changes: new license file: COPYING."),
    completed.evidence[1],
  ]);
  // Nobody can accept a shipped notice whose new bytes the comparison has not read.
  const unread = open([{ ...relicensing, refreshedNotices: {} }], code);
  expect(unread.blockers).toEqual([target + ": licenses or notices changed for pgvector"]);
  expect(unread.acceptable).toBeUndefined();

  // A difference outside the rules does not hide a reason found before it on the same target.
  const unexplained = measured(component => {
    component.noticeSignatures!.push("Copyright YYYY Acme Corp. All rights reserved.");
    component.files.push("share/extension/unexpected.txt");
  });
  expect(stopped(unexplained, change("pgvector"))).toMatchObject({
    reasons: [target + ": pgvector: new copyright holder: acme corp"],
    blockers: [target + ": unexplained file in pgvector: share/extension/unexpected.txt"],
  });

  // One run reports the findings of all sources and targets. Upstream text is shown as data, in a
  // preformatted block that its own backticks cannot end.
  const archive = change("hypopg", {
    reasons: ["license file text changed: COPYING"],
    diffs: { COPYING: "-old terms\n+``` @maintainer new terms" },
  });
  const credited = measured(component => {
    component.noticeSignatures!.push("Copyright YYYY Acme Corp. All rights reserved.");
  });
  const all = stopped(credited, change("pgvector"), archive);
  expect(all.reasons).toEqual([
    "hypopg 1.0 to 1.1: license file text changed: COPYING",
    target + ": pgvector: new copyright holder: acme corp",
  ]);
  const summary = stopSummary(all, [archive]);
  // A stop says who has to act and what to do.
  expect(summary).toContain("### Action needed by a maintainer");
  expect(summary).toContain('"Updating license and host evidence in your PR" in `CONTRIBUTING.md`');
  // A comment can accept a license finding, but nothing outside the rules.
  expect(summary).toContain("\n  /accept-licenses\n");
  const outside = stopSummary(new UpdateStoppedError([], ["unexplained payload file"]), []);
  expect(outside).toContain("### Action needed by a maintainer");
  expect(outside).not.toContain("/accept-license");
  expect(summary).toContain("<pre>" + all.reasons[0] + "\n" + all.reasons[1] + "</pre>");
  expect(summary).toContain("<pre>COPYING\n-old terms\n+``` @maintainer new terms</pre>");
});

it("binds Windows member reuse to reviewed receipts and current image bytes", () => {
  const path = "lib/example.dll";
  const sha256 = "1".repeat(64);
  const manifest = { files: [{ path, sha256, kind: "file" as const, executable: false }] };
  const snapshot = (inputs: string, digest: string = sha256) => ({
    text: path + " " + digest + "\n\n" + path + " " + inputs + "\n",
    toolchain: "clang64 packages / " + hash("sha256", path + " " + inputs),
  });
  const previous = snapshot("crt.a(member.o)");
  const check = (current: typeof previous) =>
    compareLinkReceipts(previous, current, manifest, new Map(), image => image === path);
  expect(check(previous).size).toBe(0);
  expect(() => check(snapshot("crt.a(unknown.o)"))).toThrow("Previously unreviewed linker input");
  expect(() => check(snapshot("crt.a(member.o)", "2".repeat(64)))).toThrow("does not cover");
  expect(() => check({ ...previous, text: previous.text.replace("member.o", "other.o") }))
    .toThrow("does not match the reviewed toolchain digest");
  expect(() => check({ ...previous, text: previous.text.replace(sha256, "invalid") }))
    .toThrow("Invalid image hash");
});

it("continues past unusable historical Windows receipts and requires the current receipt", async () => {
  const temp = await directory();
  const artifacts = join(temp, "artifacts");
  const target = "windows-x64";
  const name = "windows-linked-inputs.txt";
  const inputs = "bin/example.exe crt.a(example.o)";
  const receipt = "bin/example.exe " + "1".repeat(64) + "\n\n" + inputs + "\n";
  const newInputs = "bin/example.exe crt.a(updated.o)";
  const currentReceipt = receipt.replace(inputs, newInputs);
  const reviewPath = reviewFiles[target];
  const { file } = parseReview(await readFile(reviewPath, "utf8"), reviewPath, target);
  const runtime = file.licenseInventory.components.find(component =>
    component.id === "mingw-runtime"
  )!;
  runtime.toolchain = "clang64 packages / " + hash("sha256", inputs);
  const baseReview = JSON.stringify(file);
  runtime.toolchain = "clang64 packages / " + hash("sha256", newInputs);
  const draft = "review-draft-" + target;
  await mkdir(join(artifacts, draft), { recursive: true });
  await writeFile(join(artifacts, draft, draft + ".json"), JSON.stringify(file));
  const current = join(artifacts, "windows-linked-inputs");
  await mkdir(current);
  await writeFile(join(current, name), currentReceipt);
  const historical = (id: number) => join(temp, "base-windows-" + id);
  for (const id of [1, 2, 3, 4, 5]) await mkdir(historical(id));
  await mkdir(join(historical(2), "extra"));
  await writeFile(join(historical(2), name), receipt);
  await writeFile(join(historical(2), "extra", name), receipt);
  // A matching member digest alone does not make the rest of a retained file readable.
  await writeFile(join(historical(3), name), "invalid-row\n\n" + inputs + "\n");
  await mkdir(join(historical(4), name));
  await writeFile(join(historical(5), name), receipt);
  let ids = "1\n2\n3\n4\n5";
  vi.spyOn(processTools, "capture").mockImplementation((cmd, args) => {
    if (cmd === "git" && args.includes("show")) return baseReview;
    if (cmd === "gh" && args[0] === "api") return ids;
    if (cmd === "gh" && args[0] === "run" && args[1] === "download") return "";
    throw new Error("Unexpected command: " + cmd + " " + args.join(" "));
  });
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const find = () => windowsReceipts("base", artifacts, temp);
  await expect(find()).resolves.toEqual({ previous: receipt, current: currentReceipt });
  expect(warning).toHaveBeenCalledTimes(4);
  await rename(join(current, name), join(current, "missing.txt"));
  await expect(find()).rejects.toThrow("Expected one Windows linker receipt in " + current);
  ids = "1\n2\n3";
  await expect(find()).rejects.toThrow("No retained Windows linker receipt matches");
});

it.each(["main advanced", "revision released"])(
  "refreshes and repairs the tested PR when %s",
  async reason => {
    const cwd = await directory();
    const origin = await directory();
    const capture = processTools.capture;
    const git = (...args: string[]): string => capture("git", ["-C", cwd, ...args]).trim();
    capture("git", ["init", "--bare", "-q", origin]);
    git("init", "-q", "-b", "main");
    git("config", "user.name", "github-actions[bot]");
    git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
    git("config", "commit.gpgsign", "false");
    git("remote", "add", "origin", origin);
    await mkdir(join(cwd, "binaries/sources"), { recursive: true });
    const pins = join(cwd, "binaries/sources/sources.json");
    const pinText = (ext: string) =>
      JSON.stringify([{ id: "postgresql", version: "18.7" }, { id: "extension", version: ext }]);
    const revision = join(cwd, "binaries/sources/revision.json");
    await writeFile(pins, pinText("1.0"));
    await writeFile(revision, '{"packagingRevision":1}');
    git("add", "binaries");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    git("checkout", "-qb", "dependencies/sources");
    await writeFile(pins, pinText("1.1"));
    git("commit", "-qam", "chore: Update pinned sources");
    let head = git("rev-parse", "HEAD");
    git("push", "-q", "origin", "HEAD");
    git("checkout", "-q", "main");
    // A real updater process on the advanced base needs a dependency absent from the first checkout.
    await mkdir(join(cwd, "recipe"));
    await writeFile(join(cwd, "recipe/package.json"),
      JSON.stringify({ name: "refresh-recipe", version: "1.0.0", exports: "./index.mjs" }));
    await writeFile(join(cwd, "recipe/index.mjs"), 'export default "1.2";');
    await writeFile(join(cwd, "package.json"),
      JSON.stringify({
        name: "refresh-fixture",
        type: "module",
        dependencies: { "refresh-recipe": "link:./recipe" },
      }));
    await writeFile(join(cwd, "binaries/sources/update.ts"), [
      'import version from "refresh-recipe";',
      'import { writeFileSync } from "node:fs";',
      'writeFileSync(new URL("./sources.json", import.meta.url), JSON.stringify([',
      '  { id: "postgresql", version: "18.7" }, { id: "extension", version }',
      "]));",
      'writeFileSync(process.argv.at(-1), "new pins");',
    ].join("\n"));
    if (reason === "main advanced") {
      git("-c", "alias.fixture-lock=!pnpm install --offline --lockfile-only --no-frozen-lockfile",
        "fixture-lock");
      git("add", "pnpm-lock.yaml");
    }
    git("add", "recipe", "package.json", "binaries/sources/update.ts");
    git("commit", "-qm", "advance main");
    const advanced = git("rev-parse", "HEAD");
    git("push", "-q", "origin",
      (reason === "main advanced" ? advanced : base) + ":refs/heads/main");
    if (reason === "revision released") {
      git("tag", "native-v18.7-r1", base);
      git("push", "-q", "origin", "refs/tags/native-v18.7-r1");
    }

    // The inverse ordering: the pending release built the old pins before this PR reached main.
    expect(() => requireCurrentReleasePins(cwd, base, head)).toThrow(/same release tag/);
    expect(() => requireCurrentReleasePins(cwd, base, advanced)).not.toThrow();

    let target = base;
    let attempts = 0;
    let body = "";
    let failBodyWrite = false;
    let loseLease = false;
    let losingPush = false;
    const runner = await directory();
    const downloads = join(runner, "source-reviews");
    const output = join(runner, "outputs");
    await mkdir(downloads);
    let merged = false;
    let jobs = successfulJobs();
    vi.spyOn(processTools, "capture").mockImplementation((cmd, args, options) => {
      if (cmd !== "gh") {
        if (args[2] === "push" && args.includes(head + ":refs/heads/main")) {
          attempts++;
          // A push to main after the last PR read: GitHub reports the new base, and Git rejects the
          // tested head because it no longer fast-forwards main.
          if (reason === "main advanced" && target === base) target = advanced;
          const response = capture(cmd, args, options);
          merged = true; // GitHub marks the PR merged once its head reaches main.
          return response;
        }
        if (loseLease && args[2] === "push") {
          losingPush = true;
          throw new Error("lease lost");
        }
        if (losingPush && args[2] === "ls-remote") {
          return advanced + "\trefs/heads/dependencies/sources";
        }
        return capture(cmd, args, options);
      }
      if (args.includes("PATCH")) {
        if (failBodyWrite) throw new Error("description write failed");
        const file = args.find(arg => arg.startsWith("body=@"))!.slice(6);
        body = readFileSync(file, "utf8");
        return "";
      }
      if (args.some(arg => arg.startsWith("repos/{owner}/{repo}/activity"))) {
        return JSON.stringify([{
          activity_type: "push",
          after: head,
          ref: "refs/heads/dependencies/sources",
          actor: { type: "Bot", login: "pins[bot]" },
        }]);
      }
      if (args.includes("repos/o/r/actions/runs/1/jobs?per_page=100")) {
        return JSON.stringify([{ jobs }]);
      }
      if (args[0] === "run") {
        expect(args).toEqual([
          "run",
          "download",
          "1",
          "--name",
          "source-update-reviews",
          "--dir",
          downloads,
        ]);
        return "";
      }
      if (args.includes("repos/{owner}/{repo}/pulls")) return "main";
      expect(args).toEqual(["api", "repos/o/r/pulls/1"]);
      const ref = (name: string, sha: string) => ({ repo: { full_name: "o/r" }, ref: name, sha });
      return JSON.stringify({
        state: merged ? "closed" : "open",
        draft: false,
        body,
        user: { login: "pins[bot]" },
        base: ref("main", target),
        head: ref("dependencies/sources", head),
      });
    });
    const publish = async () => {
      await finish("publish", cwd);
      const decision = await readFile(output, "utf8");
      expect(decision).toContain("refresh_base=" + target);
      expect(git("rev-parse", "HEAD")).toBe(target);
      vi.stubEnv("REFRESH_BASE", target);
      const summary = join(runner, "stale-source-update.md");
      if (reason === "main advanced") {
        // The tested head has extension 1.1, but main still has 1.0. An empty update does not prove inclusion.
        await finish("refresh", cwd);
        await expect(readFile(output, "utf8")).resolves.toContain("no_update_base=" + target);
        vi.stubEnv("NO_UPDATE_BASE", target);
        await finish("summary", cwd);
        expect(body).toContain("No newer upstream pins were found");
        expect(body).toContain(target);
        expect(body).toContain(head);
        vi.stubEnv("NO_UPDATE_BASE", "");
        git("-c", "alias.fixture-install=!pnpm install --offline --frozen-lockfile",
          "fixture-install");
        capture(process.execPath, [join(cwd, "binaries/sources/update.ts"), "--summary", summary]);
      } else {
        await writeFile(pins, pinText("1.2"));
        await writeFile(revision, '{"packagingRevision":2}');
        await writeFile(summary, "new pins");
      }
      await finish("refresh", cwd);
    };
    for (const [key, value] of Object.entries({
      GH_REPO: "o/r",
      APP_SLUG: "pins",
      GITHUB_EVENT_PATH: join(runner, "build-event.json"),
      RUN_ID: "1",
      RUNNER_TEMP: runner,
      GITHUB_OUTPUT: output,
      RUN_CONCLUSION: "success",
      HEAD_SHA: head,
    })) vi.stubEnv(key, value);
    const prepare = async () => {
      await writeFile(join(runner, "build-event.json"),
        buildEvent(head, [updaterAssociation(1, head)]));
      await writeFile(join(downloads, "tested-parents.txt"), target + "\n" + head + "\n");
      await writeFile(output, "");
      await finish("prepare", cwd);
      return readFile(output, "utf8");
    };
    const prepareMerge = async () => {
      const decision = await prepare();
      expect(decision).toBe("action=merge\n");
      vi.stubEnv("UPDATE_ACTION", decision.trim().split("=")[1]);
    };
    // The first Build of an update is green and announces review files, which are published, not merged.
    jobs[0]!.steps.find(step => step.name === trackedReviewsStep)!.conclusion = "skipped";
    jobs[0]!.steps.push({ name: pendingReviewFilesStep, conclusion: "success" });
    await expect(prepare()).rejects.toThrow("proposed none");
    const proposal = join(downloads, "windows-x64.json");
    await copyFile(reviewFiles["windows-x64"], proposal);
    await expect(prepare()).resolves.toBe("action=reviews\n");
    await rm(proposal);
    jobs = successfulJobs();
    await prepareMerge();
    await finish("summary", cwd);
    expect(body).toContain("| extension | 1.0 | 1.1 |");
    if (reason === "revision released") {
      loseLease = true;
      await publish();
      await expect(readFile(output, "utf8")).resolves.not.toContain("summary_head=");
      expect(body).toContain("| extension | 1.0 | 1.1 |");
      loseLease = false;
      losingPush = false;
    }
    await publish();
    const next = git("ls-remote", "origin", "refs/heads/dependencies/sources").split(/\s/)[0]!;
    expect(next).not.toBe(head);
    expect(git("rev-parse", next + "^")).toBe(target);
    if (reason === "revision released") {
      expect(() => requireCurrentReleasePins(cwd, base, next)).not.toThrow();
    }
    await expect(readFile(output, "utf8")).resolves.toContain("summary_head=" + next);
    const initialAttempts = reason === "main advanced" ? 1 : 0;
    expect(attempts).toBe(initialAttempts);
    head = next;
    vi.stubEnv("HEAD_SHA", head);
    failBodyWrite = true;
    await expect(finish("summary", cwd)).rejects.toThrow("description write failed");
    await prepareMerge();
    await expect(finish("publish", cwd)).rejects.toThrow(/description/);
    expect(attempts).toBe(initialAttempts);
    failBodyWrite = false;
    await finish("summary", cwd);
    expect(body).toContain("| extension | 1.0 | 1.2 |");
    expect(body).toContain(reason === "revision released" ? "18.7-r2" : "18.7-r1");
    await finish("publish", cwd);
    expect(attempts).toBe(initialAttempts + 1);
    // Main fast-forwards to the tested commit itself, so the merged tree is the tree Build tested.
    expect(git("ls-remote", "origin", "refs/heads/main").split(/\s/)[0]).toBe(head);
  },
  60_000,
);

it.each([
  "marked merged",
  "not marked merged",
  "main rewound",
  "branch moved",
  "PR changed after push",
  "PR changed during the final wait",
])(
  "publishes the tested head only onto its tested parent when %s",
  async scenario => {
    const cwd = await directory();
    const origin = await directory();
    const capture = processTools.capture;
    const git = (...args: string[]): string => capture("git", ["-C", cwd, ...args]).trim();
    capture("git", ["init", "--bare", "-q", origin]);
    git("init", "-q", "-b", "main");
    git("config", "user.name", "github-actions[bot]");
    git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
    git("config", "commit.gpgsign", "false");
    git("remote", "add", "origin", origin);
    await mkdir(join(cwd, "binaries/sources"), { recursive: true });
    const pins = join(cwd, "binaries/sources/sources.json");
    const pinText = (ext: string) =>
      JSON.stringify([{ id: "postgresql", version: "18.7" }, { id: "extension", version: ext }]);
    await writeFile(pins, pinText("1.0"));
    await writeFile(join(cwd, "binaries/sources/revision.json"), '{"packagingRevision":1}');
    git("add", "binaries");
    git("commit", "-qm", "root");
    const root = git("rev-parse", "HEAD");
    await writeFile(join(cwd, "README.md"), "base");
    git("add", "README.md");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    git("checkout", "-qb", "dependencies/sources");
    await writeFile(pins, pinText("1.1"));
    git("commit", "-qam", "chore: Update pinned sources");
    const head = git("rev-parse", "HEAD");
    const reviewed = git("commit-tree", head + "^{tree}", "-p", head, "-m", "review");
    git("push", "-q", "origin", base + ":refs/heads/main",
      head + ":refs/heads/dependencies/sources");

    const runner = await directory();
    const output = join(runner, "outputs");
    await writeFile(output, "");
    await writeFile(join(runner, "build-event.json"),
      buildEvent(head, [updaterAssociation(1, head)]));
    for (const [key, value] of Object.entries({
      GH_REPO: "o/r",
      APP_SLUG: "pins",
      GITHUB_EVENT_PATH: join(runner, "build-event.json"),
      RUN_ID: "1",
      RUNNER_TEMP: runner,
      GITHUB_OUTPUT: output,
      HEAD_SHA: head,
      UPDATE_ACTION: "merge",
    })) vi.stubEnv(key, value);
    let target = base;
    let prHead = head;
    let state = "open";
    let body = "";
    let closed = false;
    vi.spyOn(processTools, "capture").mockImplementation((cmd, args, options) => {
      if (cmd !== "gh") {
        if (args[2] !== "push" || !args.includes(head + ":refs/heads/main")) {
          return capture(cmd, args, options);
        }
        // Other writers act between the last PR read and the push.
        if (scenario === "main rewound") {
          git("push", "-qf", "origin", root + ":refs/heads/main");
          target = root;
        } else if (scenario === "branch moved") {
          git("push", "-q", "origin", reviewed + ":refs/heads/dependencies/sources");
          prHead = reviewed;
        }
        const response = capture(cmd, args, options);
        if (scenario === "marked merged") state = "closed";
        if (scenario === "PR changed after push") prHead = reviewed;
        return response;
      }
      if (args.includes("PATCH")) {
        if (args.includes("state=closed")) {
          closed = true;
          state = "closed";
        } else {
          body = readFileSync(args.find(arg => arg.startsWith("body=@"))!.slice(6), "utf8");
        }
        return "";
      }
      if (args.some(arg => arg.startsWith("repos/{owner}/{repo}/activity"))) {
        return JSON.stringify([{
          activity_type: "push",
          after: head,
          ref: "refs/heads/dependencies/sources",
          actor: { type: "Bot", login: "pins[bot]" },
        }]);
      }
      expect(args).toEqual(["api", "repos/o/r/pulls/1"]);
      const ref = (name: string, sha: string) => ({ repo: { full_name: "o/r" }, ref: name, sha });
      return JSON.stringify({
        state,
        draft: false,
        body,
        user: { login: "pins[bot]" },
        base: ref("main", target),
        head: ref("dependencies/sources", prHead),
      });
    });
    await finish("summary", cwd);
    // The fallback waits up to a minute for GitHub to mark the PR merged.
    let waitedMs = 0;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(
      ((callback: () => void, delay: number) => {
        waitedMs += delay;
        if (scenario === "PR changed during the final wait" && waitedMs >= 60_000) {
          prHead = reviewed;
        }
        callback();
        return 0;
      }) as unknown as typeof setTimeout,
    );
    await finish("publish", cwd);

    const main = git("ls-remote", "origin", "refs/heads/main").split(/\s/)[0];
    const expected: Record<string, [string, boolean, string]> = {
      "marked merged": [head, false, ""],
      "not marked merged": [head, true, ""],
      // A fast-forward alone would restore the commits removed from main.
      "main rewound": [root, false, "refresh_base=" + root + "\n"],
      // The reviewer's newer commit stays on its open PR instead of the tested head reaching main.
      "branch moved": [base, false, ""],
      // The work pushed after publication is not in main, so the PR stays open.
      "PR changed after push": [head, false, ""],
      "PR changed during the final wait": [head, false, ""],
    };
    expect([main, closed, await readFile(output, "utf8")]).toEqual(expected[scenario]);
  },
  60_000,
);
