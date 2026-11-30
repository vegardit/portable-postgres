/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/** Exercises source evidence, failed native jobs and stale-base merge recovery without publishing a PR. */
import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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
  readCheckoutAssessments,
  sourceChanges,
  windowsReceipts,
} from "../binaries/sources/build-reviews.ts";
import { requireCurrentReleasePins } from "../binaries/sources/git-pins.ts";
import { finish, nativeResult } from "../binaries/sources/finish-update.ts";
import { cachedArchivePath, type Source, sources } from "../binaries/sources/sources.ts";
import { archiveUrl, type Upstream } from "../binaries/sources/update.ts";
import { refreshedReview } from "../binaries/sources/update-review.ts";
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
    steps: [{ name: "Check: release review", conclusion: "success" }],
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

it("requires all six native results and accepts only release-review failures for refresh", () => {
  const jobs = successfulJobs();
  expect(nativeResult(jobs)).toBe("green");
  expect(nativeResult(jobs.slice(0, -1))).toBeUndefined();
  jobs[2]!.conclusion = "failure";
  const compare = jobs[0]!;
  compare.conclusion = "failure";
  compare.steps.push({ name: "Check: tracked source reviews", conclusion: "failure" });
  expect(nativeResult(jobs)).toBe("review");
  compare.steps.push({ name: "Prepare: source update reviews", conclusion: "failure" });
  expect(nativeResult(jobs)).toBeUndefined();
  compare.steps.pop();
  const build = jobs.at(-1)!;
  build.conclusion = "failure";
  build.steps[0]!.conclusion = "failure";
  expect(nativeResult(jobs)).toBe("review");
  build.steps.push({ name: "Test: native SQL", conclusion: "failure" });
  expect(nativeResult(jobs)).toBeUndefined();
});

it("validates the optional source assessment file in the proposed checkout", async () => {
  await readCheckoutAssessments();
  const file = join(await directory(), "reviewed-updates.json");
  await expect(readCheckoutAssessments(file)).resolves.toEqual([]);
  const record = {
    id: "postgresql",
    fromSha256: "1".repeat(64),
    toSha256: "2".repeat(64),
    releaseNotes: ["https://example.org/release"],
    evidence: "Reviewed the source change.",
  };
  await writeFile(file, JSON.stringify([record]));
  await expect(readCheckoutAssessments(file)).resolves.toEqual([record]);
  await writeFile(file, JSON.stringify([{ ...record, toSha256: "bad" }]));
  await expect(readCheckoutAssessments(file)).rejects.toThrow(/toSha256/);
});

it("checks pinned archive bytes even when the shipped file and notice inventory is identical", async () => {
  const cwd = await directory();
  const source = sources.find(pin => pin.id === "pg_textsearch")!;
  const pin = async (
    version: string,
    code: string,
    controlVersion = version,
    license = "PostgreSQL License",
    files: Readonly<Record<string, string>> = {},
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
  await expect(sourceChanges([old], [sameControl], cwd)).resolves.toMatchObject([{
    id: source.id,
  }]);
  await expect(sourceChanges([old], [repacked], cwd)).resolves.toMatchObject([{ id: source.id }]);
  // Code changes under unchanged license terms need no maintainer decision.
  const [automatic] = await sourceChanges([old], [modified], cwd);
  expect(automatic?.evidence).toContain(
    "1 changed path. The archive scan found no changes to recognized license or notice files"
      + " and no additional license terms matched by its rules.",
  );
  const relicensed = await pin("1.4", "/* GNU General Public License */ added implementation");
  await expect(sourceChanges([old], [relicensed], cwd)).rejects.toThrow(
    /upstream licensing changed in 1 paths, including extension\.c/,
  );
  const newLicense = await pin("1.5", "existing implementation", "1.5", "MIT License");
  await expect(sourceChanges([old], [newLicense], cwd)).rejects.toThrow(/including LICENSE/);
  // Ordinary one-line SPDX headers are followed by code, with either line ending.
  for (const [version, eol] of [["1.6", "\n"], ["1.7", "\r\n"]] as const) {
    const header = await pin(version,
      "// SPDX-License-Identifier: GPL-2.0-only" + eol + "int x;" + eol);
    await expect(sourceChanges([old], [header], cwd)).rejects.toThrow(/including extension\.c/);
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
    await expect(sourceChanges([tree], [added], cwd)).rejects.toThrow(
      "including " + path,
    );
  }
  // A new file in a directory whose own files already use the same terms is still accepted.
  const sibling = await pin("2.3", "existing implementation", "2.3", undefined, {
    ...layout,
    "src/tools/more.c": gpl,
  });
  await expect(sourceChanges([tree], [sibling], cwd)).resolves.toHaveLength(1);
  const assessment = {
    id: source.id,
    fromSha256: old.sha256,
    toSha256: relicensed.sha256,
    releaseNotes: ["https://example.org/release"],
    evidence: "Reviewed the added implementation and its upstream attribution.",
  };
  const checked = await sourceChanges([old], [relicensed], cwd, [assessment]);
  expect(checked[0]?.evidence).toContain(assessment.evidence);
  await expect(sourceChanges([repacked], [relicensed], cwd, [assessment])).rejects.toThrow(
    "extension.c",
  );
});

it("recognizes contrib SQL and Windows linker changes only for the producing source", async () => {
  const target = "windows-x64";
  const manifest = await createCandidate(await directory(), target);
  const review = {
    licenseInventory: reviewedFixture(manifest),
    hostRequirements: hostRequirementsFixture(target),
  };
  const tracked = (r: Review) => ({ file: reviewFileFor(target, r), review: r });
  const change = (id: string) => [{ id, from: "1.0", to: "1.1", evidence: "Fixture assessment" }];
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
        return JSON.stringify([{ jobs: successfulJobs() }]);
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
    const prepareMerge = async () => {
      await writeFile(join(runner, "build-event.json"),
        buildEvent(head, [updaterAssociation(1, head)]));
      await writeFile(join(downloads, "tested-parents.txt"), target + "\n" + head + "\n");
      await writeFile(output, "");
      await finish("prepare", cwd);
      const decision = await readFile(output, "utf8");
      expect(decision).toBe("action=merge\n");
      vi.stubEnv("UPDATE_ACTION", decision.trim().split("=")[1]);
    };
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
