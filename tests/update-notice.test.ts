/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/** The comment that tells the maintainers on the updater's pull request that an update stopped. */
import { mkdirSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { artifactTargets } from "../binaries/artifact/runtime-layout.ts";
import * as processTools from "../binaries/process.ts";
import { finish } from "../binaries/sources/finish-update.ts";
import { noticeMarker, shownFindings } from "../binaries/sources/license-acceptance.ts";
import {
  formatFailedBuild,
  formatNotice,
  formatStop,
} from "../binaries/sources/update-notice.ts";
import { temporaryDirectories } from "./temporary-directories.ts";

const { directory, cleanup } = temporaryDirectories("update-notice");
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await cleanup();
});

/** What GitHub renders as Markdown: everything outside the preformatted blocks, which end at their first closing tag. */
const outsidePreformatted = (markdown: string): string =>
  markdown.split(/<pre>[\s\S]*?<\/pre>/).join("");

it("shows upstream text only in preformatted blocks and leaves out text diffs that do not fit", () => {
  const stop = {
    reasons: ["hypopg 1.0 to 1.1: new copyright holder: @someone ``` [x](https://example.com)"],
    blockers: [],
    acceptable: {
      code: "0123456789abcdef",
      licenses: [{ source: "hypopg", names: ["MIT", "PostgreSQL"] }],
    },
    diffs: [
      { source: "hypopg", path: "COPYING", text: "-old\n+```` @maintainer new" },
      { source: "lz4", path: "LICENSE", text: "+" + "x".repeat(5000) },
    ],
  };
  const text = formatStop(stop);
  expect(text).toContain("### Action needed by a maintainer");
  // GitHub offers to copy a code block, so the comment to post stands in one of its own.
  expect(text).toContain("\n  ```\n  /accept-licenses\n  ```\n");
  // The maintainer decides whether these licenses still apply.
  expect(text).toContain("\n  - hypopg: `MIT`, `PostgreSQL`\n");
  expect(text).toContain("<pre>" + stop.reasons[0] + "</pre>");
  expect(text).toContain("<pre>COPYING\n-old\n+```` @maintainer new</pre>");
  expect(text).toContain("<summary>lz4: text change</summary>");
  // Nothing outside a preformatted block comes from upstream, and upstream text cannot close one.
  expect(outsidePreformatted(text)).not.toMatch(/@someone|@maintainer|example\.com|COPYING/);
  const none = { reasons: [], blockers: [], diffs: [] };
  expect(formatStop({ ...none, reasons: ["a </pre> & <b>"] }))
    .toContain("<pre>a &lt;/pre&gt; &amp; &lt;b&gt;</pre>");

  const short = formatStop(stop, text.length - 100);
  expect(short).not.toContain("lz4: text change");
  expect(short).toContain("1 more text change is too long for this page");
  expect(short.length).toBeLessThan(text.length - 100);

  // GitHub ends a code fence at 255 backticks whatever its opening length, so such a line in upstream text
  // would close a fence and let the rest take effect. A preformatted block ends only at its closing tag.
  const backticks = formatStop({
    ...none,
    diffs: [{ source: "hypopg", path: "README", text: "`".repeat(300) + "\n@maintainer" }],
  });
  expect(outsidePreformatted(backticks)).not.toMatch(/`{255}|@maintainer/);
  // The limit holds for the text as it is shown, whatever upstream text it contains.
  const long = { ...none, reasons: ["`".repeat(20_000)], blockers: ["<".repeat(20_000)] };
  expect(formatStop(long, 60_000).length).toBeLessThanOrEqual(60_000);

  // A difference outside the rules cannot be accepted by a comment.
  const blocked = formatStop({ ...none, blockers: ["unexplained payload file"] });
  expect(blocked).toContain("<pre>unexplained payload file</pre>");
  expect(blocked).not.toContain("/accept-license");
  expect(blocked).toContain("**Accept the changes:** complete the review files");
});

it("starts the comment with its marker and ends it with the link to the Build", () => {
  const marker = noticeMarker("12", "2");
  const body = formatFailedBuild([{ name: "Build (linux-x64-musl)", url: "https://job" }]);
  const text = formatNotice({ marker, body, runUrl: "https://run" });
  expect(text.split("\n")[0]).toBe(marker);
  expect(text).toContain("- [Build (linux-x64-musl)](https://job)");
  expect(text.trimEnd().split("\n").at(-1)).toBe("Build: https://run");
  // Only the marker says which findings the comment shows. Upstream text further down cannot.
  expect(shownFindings(text)).toBeUndefined();
  const findings = noticeMarker("12", "2", "0123456789abcdef");
  expect(shownFindings(formatNotice({ marker: findings, body, runUrl: "" }))).toBe(
    "0123456789abcdef",
  );
  expect(shownFindings(formatNotice({ marker, body: findings, runUrl: "" }))).toBeUndefined();
});

type Job = {
  name: string;
  conclusion: string;
  html_url: string;
  steps: Array<{ name: string; conclusion: string }>;
};

function jobs(): Job[] {
  return [
    "Select native checks",
    "Compare targets",
    "Native release readiness",
    ...artifactTargets.map(t => "Build (" + t + ")"),
  ].map(name => ({
    name,
    conclusion: "success",
    html_url: "https://github.com/o/r/actions/runs/5/job/" + encodeURIComponent(name),
    steps: [],
  }));
}

/** Runs the finalizer against stubbed GitHub and Git answers for one open updater pull request. */
async function finalizer() {
  const base = "b".repeat(40);
  const head = "a".repeat(40);
  const runner = await directory();
  const output = join(runner, "outputs");
  await writeFile(output, "");
  await writeFile(join(runner, "event.json"), JSON.stringify({
    repository: { id: 10 },
    workflow_run: {
      head_sha: head,
      pull_requests: [{
        number: 3,
        base: { ref: "main", repo: { id: 10 } },
        head: { ref: "dependencies/sources", repo: { id: 10 }, sha: head },
      }],
    },
  }));
  for (const [key, value] of Object.entries({
    GH_REPO: "o/r",
    RUN_ID: "5",
    RUN_ATTEMPT: "2",
    RUN_CONCLUSION: "failure",
    HEAD_SHA: head,
    RUNNER_TEMP: runner,
    GITHUB_EVENT_PATH: join(runner, "event.json"),
    GITHUB_OUTPUT: output,
    GITHUB_SERVER_URL: "https://github.com",
    APP_SLUG: "pins",
  })) vi.stubEnv(key, value);
  const state: {
    jobs: Job[];
    stopped?: object;
    prHead: string;
    comments: Array<{ body: string; user: { login: string } }>;
    posted: string[];
  } = { jobs: jobs(), prHead: head, comments: [], posted: [] };
  const ref = (name: string, sha: string) => ({ repo: { full_name: "o/r" }, ref: name, sha });
  vi.spyOn(processTools, "capture").mockImplementation((cmd, args) => {
    if (cmd === "git") {
      const command = args[2];
      if (command === "ls-remote") return head + "\trefs/heads/dependencies/sources\n";
      if (command === "rev-parse") return base + "\n";
      if (command === "rev-list" || command === "fetch") return "";
      throw new Error("Unexpected git " + args.join(" "));
    }
    const path = args.find(arg => arg.startsWith("repos/")) ?? "";
    if (path.startsWith("repos/{owner}/{repo}/activity")) {
      return JSON.stringify([{
        activity_type: "push",
        after: head,
        ref: "refs/heads/dependencies/sources",
        actor: { type: "Bot", login: "pins[bot]" },
      }]);
    }
    if (path === "repos/o/r/pulls/3") {
      return JSON.stringify({
        state: "open",
        draft: false,
        body: "",
        user: { login: "pins[bot]" },
        base: ref("main", base),
        head: ref("dependencies/sources", state.prHead),
      });
    }
    if (path === "repos/o/r/actions/runs/5/jobs?per_page=100") {
      return JSON.stringify([{ jobs: state.jobs }]);
    }
    if (path === "repos/o/r/issues/3/comments?per_page=100") {
      return JSON.stringify([state.comments]);
    }
    if (path === "repos/o/r/issues/3/comments" && args.includes("POST")) {
      const file = args.find(arg => arg.startsWith("body=@"))!.slice(6);
      state.posted.push(file);
      return "";
    }
    if (args[0] === "run" && args[1] === "download") {
      if (!state.stopped) throw new Error("no artifact matches any of the names provided");
      const dir = args[args.indexOf("--dir") + 1]!;
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "decisions.json"), JSON.stringify(state.stopped));
      return "";
    }
    throw new Error("Unexpected gh " + args.join(" "));
  });
  const run = async (mode: string) => {
    await writeFile(output, "");
    await finish(mode, runner);
    return readFile(output, "utf8");
  };
  const notice = () => readFile(join(runner, "source-update-notice.md"), "utf8");
  return { head, state, run, notice };
}

it("comments once on a failed Build of the updater's pull request and names the jobs to open", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { state, run, notice } = await finalizer();
  const failed = state.jobs.find(job => job.name === "Build (linux-arm64-musl)")!;
  failed.conclusion = "failure";
  state.jobs.find(job => job.name === "Native release readiness")!.conclusion = "failure";
  await expect(run("prepare")).resolves.toBe("notice=true\n");
  const text = await notice();
  expect(text.split("\n")[0]).toBe(noticeMarker("5", "2"));
  expect(text).toContain("the Build of this source update failed");
  expect(text).toContain("- [Build (linux-arm64-musl)](" + failed.html_url + ")");
  expect(text).not.toContain("Native release readiness");
  // Nobody is mentioned: the comment reaches whoever watches the repository.
  expect(text).not.toMatch(/(^|\s)@/m);
  expect(text).toContain("Build: https://github.com/o/r/actions/runs/5/attempts/2");

  // The comment is posted once per Build attempt, and only by the App.
  await run("notice");
  expect(state.posted).toHaveLength(1);
  state.comments.push({ body: text, user: { login: "someone" } });
  await run("notice");
  expect(state.posted).toHaveLength(2);
  state.comments.push({ body: text, user: { login: "pins[bot]" } });
  await run("notice");
  expect(state.posted).toHaveLength(2);
  // A newer head is built again, so nothing is said about the old one.
  state.comments = [];
  state.prHead = "c".repeat(40);
  await run("notice");
  expect(state.posted).toHaveLength(2);
});

it("puts the findings of a stopped update into the comment", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { head, state, run, notice } = await finalizer();
  const compare = state.jobs.find(job => job.name === "Compare targets")!;
  compare.conclusion = "failure";
  compare.steps = [{ name: "Prepare: source update reviews", conclusion: "failure" }];
  state.stopped = {
    head,
    attempt: "2",
    stopped: {
      reasons: ["lz4 1.10.0 to 1.11.0: license file text changed: LICENSE"],
      blockers: [],
      acceptable: {
        code: "0123456789abcdef",
        licenses: [{ source: "lz4", names: ["BSD-2-Clause"] }],
      },
      diffs: [],
    },
  };
  await expect(run("prepare")).resolves.toBe("notice=true\n");
  let text = await notice();
  expect(text).toContain("review this source update");
  expect(text).toContain("<pre>lz4 1.10.0 to 1.11.0: license file text changed: LICENSE</pre>");
  expect(text).toContain("\n  /accept-licenses\n");
  expect(shownFindings(text)).toBe("0123456789abcdef");
  expect(text).not.toContain("did not pass");

  // Another failed job is named as well.
  state.jobs.find(job => job.name === "Build (windows-x64)")!.conclusion = "cancelled";
  await run("prepare");
  text = await notice();
  expect(text).toContain("These jobs did not pass either:\n\n- [Build (windows-x64)]");

  // A record of another head is not this Build's. Nor is one of an earlier attempt: its findings can be accepted
  // meanwhile, and this attempt failed for another reason. So the comment only points to the failed job.
  const record = state.stopped;
  for (const other of [{ head: "d".repeat(40) }, { attempt: "1" }]) {
    state.stopped = { ...record, ...other };
    await run("prepare");
    text = await notice();
    expect(text).not.toContain("license file text changed");
    expect(shownFindings(text)).toBeUndefined();
    expect(text).toContain("- [Compare targets](");
  }

  // A green Build needs no comment.
  vi.stubEnv("RUN_CONCLUSION", "success");
  await expect(run("prepare")).resolves.toBe("");
});
