/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Which failed runs are repeated because GitHub had no runner for a job. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  compareJob,
  lostJobs,
  maxAttempts,
  rerunLostJobs,
  summaryJob,
} from "../binaries/lost-jobs.ts";
import { root } from "../binaries/paths.ts";
import * as processTools from "../binaries/process.ts";

afterEach(() => vi.restoreAllMocks());

type Outcome = "success" | "skipped" | "failure" | "lost" | "cancelled in the queue";

/** Answers for one attempt of run 5 and returns the requests that change something. */
function github(attempt: number, jobs: Readonly<Record<string, Outcome>>, current = attempt) {
  const names = Object.keys(jobs);
  const changes: string[][] = [];
  vi.spyOn(processTools, "capture").mockImplementation((_, args) => {
    if (args.includes("POST")) {
      changes.push([...args]);
      return "";
    }
    const path = args.find(arg => arg.startsWith("repos/"))!;
    if (path === `repos/o/r/actions/runs/5/attempts/${attempt}/jobs?per_page=100`) {
      return JSON.stringify([{
        jobs: names.map((name, id) => {
          const outcome = jobs[name]!;
          const started = !["lost", "cancelled in the queue", "skipped"].includes(outcome);
          return {
            id,
            name,
            conclusion: outcome.startsWith("cancelled") || outcome === "lost"
              ? "cancelled"
              : outcome,
            steps: started ? [{ name: "Set up job", conclusion: "success" }] : [],
          };
        }),
      }]);
    }
    const id = /^repos\/o\/r\/check-runs\/(\d+)\/annotations$/.exec(path)?.[1];
    if (id !== undefined) {
      const capacity = {
        message:
          "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.",
      };
      return JSON.stringify(
        jobs[names[Number(id)]!] === "lost"
          ? [
            {
              message:
                "The job was not acquired by Runner of type hosted even after multiple attempts",
            },
            capacity,
          ]
          : [capacity, { message: null }],
      );
    }
    if (path === "repos/o/r/actions/runs/5") return JSON.stringify({ run_attempt: current });
    throw new Error("Unexpected gh " + args.join(" "));
  });
  return changes;
}

const wrapperTest = "build / Wrapper / Test (macos-arm64, Node 26.13.0)";
const nativeBuild = "build / Build (macos-arm64)";
const compare = "build / " + compareJob;
const readiness = "build / " + summaryJob;

it.each<[string, Record<string, Outcome>, string[]]>([
  ["a lost job and the summary", { [wrapperTest]: "lost", [readiness]: "failure" }, [wrapperTest]],
  [
    "a lost target, without which the comparison fails",
    {
      "Decide what to release": "success",
      [nativeBuild]: "lost",
      [wrapperTest]: "lost",
      [compare]: "failure",
      [readiness]: "failure",
      "Prepare release": "skipped",
    },
    [nativeBuild, wrapperTest],
  ],
  ["a run of Build itself", { "Build (macos-arm64)": "lost", [compareJob]: "failure" }, [
    "Build (macos-arm64)",
  ]],
  [
    "a comparison that had all targets",
    { [wrapperTest]: "lost", [compare]: "failure", [readiness]: "failure" },
    [],
  ],
  [
    "another job that failed",
    { [wrapperTest]: "lost", "build / Build (windows-x64)": "failure" },
    [],
  ],
  ["only failed tests", { [wrapperTest]: "failure", [readiness]: "failure" }, []],
  [
    "a run that somebody has cancelled",
    { [wrapperTest]: "cancelled in the queue", [readiness]: "failure" },
    [],
  ],
])("finds the jobs without a runner: %s", (_, jobs, expected) => {
  github(1, jobs);
  expect(lostJobs("o/r", "5", "1")).toEqual(expected);
});

it("repeats only the failed jobs, only up to the last attempt, and says whether there is a newer one", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const jobs = { [wrapperTest]: "lost", [readiness]: "failure" } as const;
  const rerun = [
    "api",
    "--method",
    "POST",
    "repos/o/r/actions/runs/5/rerun-failed-jobs",
    "--silent",
  ];
  for (const attempt of [1, maxAttempts - 1]) {
    const changes = github(attempt, jobs);
    expect(rerunLostJobs("o/r", "5", String(attempt))).toBe(true);
    expect(changes).toEqual([rerun]);
  }
  const last = github(maxAttempts, jobs);
  expect(rerunLostJobs("o/r", "5", String(maxAttempts))).toBe(false);
  expect(last).toEqual([]);
  expect(log).toHaveBeenLastCalledWith(expect.stringContaining("Who acts: a maintainer."));
  const failure = { [wrapperTest]: "failure" } as const;
  const failed = github(1, failure);
  expect(rerunLostJobs("o/r", "5", "1")).toBe(false);
  expect(failed).toEqual([]);
  // Somebody was faster.
  for (const [attempt, outcome] of [[1, jobs], [maxAttempts, jobs], [1, failure]] as const) {
    const restarted = github(attempt, outcome, attempt + 1);
    expect(rerunLostJobs("o/r", "5", String(attempt))).toBe(true);
    expect(restarted).toEqual([]);
  }
});

it("knows the names of the workflows and jobs", async () => {
  const read = async (name: string) =>
    (await readFile(join(root, ".github/workflows", name + ".yml"), "utf8")).replaceAll("\r\n",
      "\n");
  const build = await read("build");
  for (const name of [summaryJob, compareJob, "Build (${{ matrix.target }})"]) {
    expect(build).toContain("\n    name: " + name + "\n");
  }
  const rerun = await read("rerun-lost-jobs");
  const workflows = /^ {4}workflows: \[(.*)\]$/m.exec(rerun)![1]!.split(", ");
  // Every workflow with macOS jobs, by the name that GitHub shows for a run of it.
  await expect(
    Promise.all(
      ["build", "release", "wrapper"].map(async name => /^name: (.*)$/m.exec(await read(name))![1]),
    ),
  ).resolves.toEqual(workflows);
});
