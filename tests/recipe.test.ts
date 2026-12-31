/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks native build recipes, documented settings, and the CI rules that gate a merge. */
import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  contribExtensions,
  extensionNames,
  sqlOnlyExtensions,
} from "../binaries/artifact/runtime-layout.ts";
import { linkRecordsDirectory } from "../binaries/linux/links.ts";
import { root } from "../binaries/paths.ts";
import { sources } from "../binaries/sources/sources.ts";

const read = (path: string) => readFile(join(root, path), "utf8");
const captures = (text: string, pattern: RegExp) =>
  [...text.matchAll(pattern)].map(match => match[1]!);
/** Runs the shell step of a workflow with the options that GitHub gives to Bash. */
function runStep(script: string, env: Readonly<Record<string, string>>) {
  // Git can launch Bash on Windows even when its bundled bash.exe is outside PATH.
  const result = spawnSync("git", ["-c", "alias.run-step=!bash -eo pipefail -s", "run-step"], {
    input: script,
    env: { ...process.env, ...env },
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}
const sourceIds = Object.keys(extensionNames).sort();
const names = [...Object.values(extensionNames), ...contribExtensions].sort();

it.each(["linux", "macos"])("the %s recipe builds every extension source", async platform => {
  const script = await read(`binaries/${platform}/build.sh`);
  const built = new Set(captures(script, /\$source_root\/(\w+)/g));
  for (const loop of captures(script, /^for extension in ([\w ]+); do$/gm)) {
    for (const id of loop.split(" ")) built.add(id);
  }
  built.delete("postgresql");
  expect(built.delete("openssl"), "OpenSSL is built before PostgreSQL").toBe(true);
  expect(built.delete("icu"), "ICU is built before PostgreSQL").toBe(true);
  expect([...built].sort()).toEqual(sourceIds);
});

it("the make recipes build every selected contrib module", async () => {
  // Meson builds all of contrib on Windows, where the runtime layout alone selects what ships.
  for (const file of ["binaries/linux/build.sh", "binaries/macos/build.sh"]) {
    const loops = captures(await read(file), /^for module in ([\w ]+); do$/gm);
    expect(loops.map(loop => loop.split(" ")), file).toEqual([[...contribExtensions]]);
  }
});

it("the Windows recipe builds every extension source", async () => {
  const script = await read("binaries/windows/build.sh");
  const loop = captures(script, /^for extension in ([\w ]+); do$/gm);
  expect(loop).toHaveLength(1);
  expect(script).toContain('-S "$src/timescaledb"');
  expect(script).toContain("-DAPACHE_ONLY=ON");
  expect([...loop[0]!.split(" "), "timescaledb", ...sqlOnlyExtensions].sort()).toEqual(sourceIds);
});

it("the Linux image links through the tracing linker whose records Linux packaging checks", async () => {
  const dockerfile = await read("binaries/linux/image/Dockerfile");
  const copied = (/^COPY --chmod=0755 traced-ld\.sh (\S+)$/m.exec(dockerfile))?.[1];
  expect(copied, "the image installs traced-ld.sh").toBeDefined();
  expect(dockerfile).toContain("--ld-path=" + copied);
  const linker = await read("binaries/linux/image/traced-ld.sh");
  const variable = (/^records=\$\{(\w+):-\}$/m.exec(linker))?.[1];
  expect(variable, "traced-ld.sh reads its records directory").toBeDefined();
  const script = await read("binaries/linux/build.sh");
  expect(script).toMatch(new RegExp("^export " + variable + "=\\$link_records$", "m"));
  // Packaging reads the records from the build's work directory under this name.
  expect(script).toMatch(
    new RegExp('^link_records="\\$work_root/' + linkRecordsDirectory + '"$', "m"),
  );
});

it("the Windows compiler traces links and strips debug sections for both driver languages", async () => {
  const script = await read("binaries/windows/build.sh");
  expect(script).toContain("for driver in clang clang++; do");
  expect(script).toContain("--ld-path=");
  expect(script).toContain("--strip-debug");
});

it("the README's pg_cron settings are the ones the native proofs run with", async () => {
  const readme = (await read("README.md")).replaceAll("\r\n", "\n");
  const settings = (/```ini\n(cron\.database_name[^`]*)```/.exec(readme))?.[1]?.trim().split("\n");
  expect(settings, "README.md shows the pg_cron settings").toBeDefined();
  const server = (await read("tests/native/server.conf")).split(/\r?\n/);
  for (const setting of settings!) expect(server, setting).toContain(setting);
});

it("the README lists every pinned extension with the license of its source pin", async () => {
  const rows = (await read("README.md")).split(/\r?\n/).filter(line => line.startsWith("| ["));
  for (const id of sourceIds) {
    const source = sources.find(candidate => candidate.id === id)!;
    const repository = "upstream" in source && "repository" in source.upstream
      ? source.upstream.repository
      : undefined;
    const row = rows.find(line => line.includes(`](https://github.com/${repository})`));
    expect(row, id + " has a row in the README's extension table").toBeDefined();
    expect(row!.split("|").at(-2)!.trim(), id).toBe(source.license);
  }
});

it("the native SQL proofs create and count every extension", async () => {
  const smoke = await read("tests/native/smoke.sql");
  expect(captures(smoke, /^CREATE EXTENSION (\w+)/gm).sort()).toEqual(names);
  const tap = await read("tests/native/tap.sql");
  const coexistence = /extname IN\s*\(([^)]*)\)\),\s*(\d+),/.exec(tap);
  expect(coexistence, "tap.sql must count the selected extensions").not.toBeNull();
  expect(captures(coexistence![1]!, /'(\w+)'/g).sort()).toEqual(names);
  expect(Number(coexistence![2])).toBe(names.length);
});

it.each([
  ...[
    "accept-license",
    "build",
    "docs",
    "merge-source-updates",
    "release",
    "rerun-lost-jobs",
    "update-sources",
    "wrapper",
  ]
    .map(name => ".github/workflows/" + name + ".yml"),
  ".github/actions/setup-updater/action.yml",
])(
  "%s uses full commit IDs for hexadecimal action pins",
  async path => {
    const workflow = await read(path);
    for (const match of workflow.matchAll(/^\s*(?:- )?uses:\s+([\w./-]+)@([a-f\d]+)(?=\s|$)/gim)) {
      expect(match[2], match[1]).toHaveLength(40);
    }
  },
);

it("the native scope of a pull request compares the tested merge with its first parent", async () => {
  const workflow = await read(".github/workflows/build.yml");
  const scope = (/^ {6}- id: scope\r?\n[\s\S]*?(?=^ {2}#{5,})/m.exec(workflow))?.[0];
  expect(scope, "build.yml has the native scope step").toBeDefined();
  // The event's base SHA can predate the merge's base and is absent from the depth-2 checkout.
  expect(scope).not.toContain("pull_request.base.sha");
  expect(scope).toContain("HEAD^2");
  expect(scope).toContain("base='HEAD^1'");
  const options = '--quiet --no-renames --ignore-submodules=none "$base" HEAD';
  expect(captures(scope!, /git diff ([^\n]*) -- /g)).toEqual([options, options]);
});

it("a push to main starts only the Release workflow, which checks what a pull request would", async () => {
  const on = async (name: string) =>
    /^on:[^\n]*\n((?:[ \t][^\n]*\n|\n)*)/m.exec(
      (await read(".github/workflows/" + name + ".yml")).replaceAll("\r\n", "\n"),
    )![1]!;
  for (const name of ["build", "docs", "wrapper"]) {
    await expect(on(name), name).resolves
      .toMatch(/^ {2}push:\n(?: {4}#[^\n]*\n)* {4}branches-ignore:\n {6}- main\b/m);
  }
  // Without paths: a push that only changes a version has to start it, too.
  await expect(on("release")).resolves
    .toMatch(/^ {2}push:\n {4}branches: \[main\]\n {2}workflow_dispatch:/m);
  const release = await read(".github/workflows/release.yml");
  expect(release).toContain("before: ${{ github.event.before }}");
});

it("jobs that can publish on npm install no packages of others", async () => {
  // npm trusts the whole workflow file. So every job in it that can get an ID token can publish, whatever it needs the
  // token for.
  const jobs = (await read(".github/workflows/release.yml")).replaceAll("\r\n", "\n")
    .split(/^ {2}(?=[a-z-]+:\n)/m).filter(job => /^ {6}id-token: write\b/m.test(job));
  expect(jobs.map(job => job.split(":")[0])).toEqual(["release", "npm"]);
  for (const job of jobs) expect(job).not.toMatch(/pnpm|setup-updater|npm (?:ci|install)\b/);
});

it.each<["release" | "npm", string, string | undefined, Record<string, string>, number, string]>([
  ["release", "wants the version", "18.7-r2", { DRAFT: "true" }, 0, "published"],
  ["release", "has taken it back", "18.7-r1", { DRAFT: "true" }, 1, ""],
  ["release", "cannot be read", undefined, { DRAFT: "true" }, 1, ""],
  ["release", "wants a later one, and this one is public", "18.7-r3", { DRAFT: "false" }, 0, ""],
  ["npm", "wants the version", "0.2.0", { FLAG: "--publish" }, 0, "publish.ts --publish"],
  // With --verify-only, publish.ts fails if npm does not have the wrapper yet.
  ["npm", "has taken it back", "0.1.0", { FLAG: "--publish" }, 0, "publish.ts --verify-only"],
  ["npm", "cannot be read", undefined, { FLAG: "--publish" }, 1, ""],
  ["npm", "cannot be read, but it is a dry run", undefined, { FLAG: "" }, 0, "publish.ts"],
])("the job %s asks main first, which %s", async (name, _, version, env, code, output) => {
  const [line, publish] = name === "release"
    ? ["BINARIES_RELEASE_VERSION", "gh release edit"]
    : ["NODE_WRAPPER_RELEASE_VERSION", "@vegardit/portable-postgres $FLAG"];
  const workflow = (await read(".github/workflows/release.yml")).replaceAll("\r\n", "\n");
  const step = workflow.split(/^ {2}(?=[a-z-]+:\n)/m).find(job => job.startsWith(name + ":\n"))!
    .split(/^ {6}- /m).find(text => text.includes(publish))!;
  const script = /^ {8}run: \|\n((?: {10}[^\n]*\n|\n)+)/m.exec(step)![1]!;
  const trigger = await read(".ci/release-trigger.sh");
  // Any other request fails, so the step must read exactly this file, from main.
  const standIns = `gh() {
    case "$*" in
      "release view $TAG "*) echo "$DRAFT" ;;
      *" repos/o/r/contents/.ci/release-trigger.sh?ref=main") [[ -n $ON_MAIN ]] && echo "$ON_MAIN" ;;
      *" repos/o/r/releases?per_page=100 "*) echo native-v18.7-r1 ;;
      "release edit $TAG --draft=false") echo published ;;
      *) echo "Unexpected gh $*" >&2; return 1 ;;
    esac
  }
  node() { echo "$(basename "$1") $4"; }
  `;
  const result = runStep(standIns + script, {
    GH_REPO: "o/r",
    GITHUB_REPOSITORY: "o/r",
    RUNNER_TEMP: "temp",
    TAG: "native-v18.7-r2",
    VERSION: "0.2.0",
    ON_MAIN: version === undefined
      ? ""
      : trigger.replace(new RegExp(`^${line}="[^"]*"`, "m"), `${line}="${version}"`),
    ...env,
  });
  expect(result.stdout.trim(), result.stderr).toBe(output);
  expect(result.status, result.stderr).toBe(code);
});

it("no workflow takes a failed request for an answer", async () => {
  // Bash does not stop at a command that fails inside a condition. It compares the empty output instead.
  for (const name of await readdir(join(root, ".github/workflows"))) {
    const conditions = captures(await read(".github/workflows/" + name), /(\[\[? .*)/g);
    expect(conditions.filter(line => /\$\((?:gh|git|curl) /.test(line)), name).toEqual([]);
  }
});

it("pushes and pull requests skip the native builds for the same paths", async () => {
  const workflow = (await read(".github/workflows/build.yml")).replaceAll("\r\n", "\n");
  const paths = /^ {4}paths:\n((?: {6}- [^\n]*\n)+)/m.exec(workflow)?.[1];
  expect(paths, "build.yml selects paths for push").toBeDefined();
  const scope = (/^ {6}- id: scope\n[\s\S]*?(?=^ {2}#{5,})/m.exec(workflow))?.[0];
  // A wrapper-only change must start no native build on either event, and nothing else may differ.
  const excluded = captures(scope!, /':\(exclude,glob\)([^']+)'/g);
  expect(excluded).toContain("wrappers/**");
  expect(excluded).toContain(".github/workflows/wrapper.yml");
  expect(captures(paths!, /^ {6}- "([^"]+)"$/gm)).toEqual([
    "**",
    ...excluded.map(path => "!" + path),
  ]);
  // A push that Build skips must still start a workflow that runs the repository checks.
  // Only the stale-issue workflow needs none.
  const checked: string[] = [];
  for (const name of ["docs", "wrapper"]) {
    const other = (await read(".github/workflows/" + name + ".yml")).replaceAll("\r\n", "\n");
    const list = /^ {2}push:\n(?: {4}[^\n]*\n| {6}[^\n]*\n)*? {4}paths:[^\n]*\n((?: {6}[^\n]*\n)+)/m
      .exec(other)?.[1];
    expect(list, name + ".yml selects paths for push").toBeDefined();
    checked.push(...captures(list!, /^ {6}- "([^"]+)"/gm));
  }
  const needChecks = excluded.filter(path => path !== ".github/workflows/stale.yml");
  for (const path of needChecks) expect(checked, path).toContain(path);
});

it("pull requests run the wrapper tests through Build, for the paths that start them on a push", async () => {
  const build = (await read(".github/workflows/build.yml")).replaceAll("\r\n", "\n");
  const scope = (/^ {6}- id: scope\n[\s\S]*?(?=^ {2}#{5,})/m.exec(build))?.[0];
  expect(scope, "build.yml has the native scope step").toBeDefined();
  const wrapper = (await read(".github/workflows/wrapper.yml")).replaceAll("\r\n", "\n");
  const push = /^ {2}push:\n(?: {4}[^\n]*\n| {6}[^\n]*\n)*? {4}paths:[^\n]*\n((?: {6}[^\n]*\n)+)/m
    .exec(wrapper)?.[1];
  expect(push, "wrapper.yml selects paths for push").toBeDefined();
  expect(captures(scope!, /':\(glob\)([^']+)'/g)).toEqual(captures(push!, /^ {6}- "([^"]+)"/gm));
  // Its own pull request runs would duplicate Build's call, whose required check covers the tests.
  expect(wrapper).not.toMatch(/^ {2}pull_request:/m);
  expect(wrapper).toMatch(/^ {2}workflow_call:/m);
  expect(build).toMatch(/^ {4}uses: \.\/\.github\/workflows\/wrapper\.yml$/m);
});

it("queue entry precedes the scheduled base snapshot and both publication writes", async () => {
  for (const name of ["release", "merge-source-updates", "update-sources"]) {
    const workflow = await read(".github/workflows/" + name + ".yml");
    expect(workflow, name).toMatch(/concurrency:\s+group: native-release\s+queue: max/);
  }
  const scheduled = await read(".github/workflows/update-sources.yml");
  expect(scheduled).toMatch(
    /uses: actions\/checkout@[^\n]+\s+with:\s+(?:#[^\n]+\s+)*ref: \$\{\{ github\.ref \}\}/,
  );
});

it("installs the selected refresh base's tools before starting its updater", async () => {
  const setup = await read(".github/actions/setup-updater/action.yml");
  expect(setup).toMatch(
    /node-version-file: package\.json\s+- uses: pnpm\/action-setup@[^\n]+\s+- shell: bash\s+run: pnpm install --frozen-lockfile/,
  );
  const workflow = await read(".github/workflows/merge-source-updates.yml");
  expect(workflow).toMatch(
    /if: steps\.publish\.outputs\.refresh_base\s+uses: \.\/\.github\/actions\/setup-updater[\s\S]*?run: node binaries\/sources\/update\.ts --summary/,
  );
});

it("triggers the finalizer on the updater branch and lets it select the Build's PR", async () => {
  const workflow = await read(".github/workflows/merge-source-updates.yml");
  const trigger = /^ {2}workflow_run:\r?\n((?: {4}[^\n]*\n)+)/m.exec(workflow)?.[1];
  expect(trigger).toContain("branches: [dependencies/sources]");
  expect(workflow).not.toContain("workflow_run.pull_requests[0]");
  expect(workflow).toContain("node binaries/sources/finish-update.ts prepare");
});

it("merge queue branches build through merge_group only", async () => {
  const workflow = await read(".github/workflows/build.yml");
  const events = /^on:[^\n]*\n((?:[ \t][^\n]*\n|\r?\n)*)/m.exec(workflow)?.[1];
  expect(events).toMatch(/^ {2}merge_group:/m);
  const ignored = (/^ {2}push:\r?\n {4}branches-ignore:\r?\n((?: {6}.*\r?\n)+)/m.exec(events!))
    ?.[1];
  expect(ignored, "build.yml ignores branches for push").toBeDefined();
  // GitHub also sends a push for each queue branch, which would build the same merge twice.
  expect(ignored).toMatch(/^ {6}- "gh-readonly-queue\/\*\*"/m);
});

it("readiness requires the repository checks and the comparison of every selected run", async () => {
  const workflow = (await read(".github/workflows/build.yml")).replaceAll("\r\n", "\n");
  const readiness = /^ {2}readiness:\n((?: {4}[^\n]*\n|\n)+)/m.exec(workflow)?.[1];
  expect(readiness, "build.yml has the readiness job").toBeDefined();
  expect(readiness).toContain("needs: [scope, docs, build, compare, wrapper]");
  // GitHub can skip a dependent job after a failure unless its job-level condition still selects it.
  expect(readiness).toMatch(/^ {4}if: always\(\)$/m);
  const script = /^ {8}run: \|\n((?: {10}[^\n]*\n|\n)+)/m.exec(readiness!)?.[1];
  expect(script, "readiness has a shell step").toBeDefined();
  // A skipped job reports no failure, so the checks selected for each path must actually succeed.
  const cases = [
    ["success", "true", "skipped", "success", "success", "false", "skipped", 0],
    ["success", "true", "skipped", "success", "failure", "false", "skipped", 1],
    ["success", "true", "skipped", "failure", "success", "false", "skipped", 1],
    ["success", "true", "skipped", "success", "skipped", "false", "skipped", 1],
    ["success", "true", "skipped", "skipped", "skipped", "false", "skipped", 1],
    ["success", "false", "success", "skipped", "skipped", "false", "skipped", 0],
    ["success", "false", "failure", "skipped", "skipped", "false", "skipped", 1],
    ["success", "false", "skipped", "skipped", "skipped", "false", "skipped", 1],
    ["failure", "", "skipped", "skipped", "skipped", "", "skipped", 1],
    ["success", "true", "skipped", "success", "success", "true", "success", 0],
    ["success", "false", "success", "skipped", "skipped", "true", "success", 0],
    ["success", "false", "success", "skipped", "skipped", "true", "failure", 1],
    ["success", "false", "success", "skipped", "skipped", "true", "skipped", 1],
  ] as const;
  for (const [scope, native, docs, build, compareResult, selected, wrapper, expected] of cases) {
    const result = runStep(script!, {
      SCOPE: scope,
      NATIVE: native,
      DOCS: docs,
      BUILD: build,
      COMPARE: compareResult,
      WRAPPER_SELECTED: selected,
      WRAPPER: wrapper,
    });
    expect(result.status,
      `scope=${scope} native=${native} docs=${docs} build=${build} compare=${compareResult} `
        + `wrapper=${selected}/${wrapper}\n${result.stdout}${result.stderr}`)
      .toBe(expected);
  }
  const compare = (/^ {2}compare:\n[\s\S]*?(?=^ {2}\w+:$)/m.exec(workflow))?.[0];
  expect(compare, "build.yml has the compare job").toBeDefined();
  // A pending review fails the build job after its manifest upload; the comparison must still run then.
  expect(compare).toContain("if: ${{ !cancelled() && needs.build.result != 'skipped' }}");
});

it("build scripts take the LLVM major and the job count from the TypeScript drivers", async () => {
  for (
    const file of [
      "binaries/linux/build.sh",
      "binaries/linux/image/Dockerfile",
      "binaries/linux/image/musl.Dockerfile",
      "binaries/linux/image/traced-ld.sh",
      "binaries/linux/abi.ts",
      "binaries/windows/build.sh",
    ]
  ) {
    const text = await read(file);
    expect(text, `${file} names an LLVM major`).not.toMatch(
      /(?:clang|llvm|readelf|rt|jammy)-\d+\b/,
    );
    expect(text, `${file} fixes a job count`).not.toMatch(/ -j ?\d|--parallel \d/);
  }
  // Each image build receives its LLVM major from the selected libc's pins.
  for (const file of [".github/workflows/build.yml", "CONTRIBUTING.md"]) {
    const text = await read(file);
    const imageBuilds = text.match(/^\s*docker build --/gm)?.length ?? 0;
    expect(imageBuilds, `${file} builds the Linux image`).toBeGreaterThan(0);
    expect(text.match(/--build-arg "LLVM_MAJOR=\$llvm"/g)?.length ?? 0).toBe(imageBuilds);
  }
});
