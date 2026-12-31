/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Repeats jobs that GitHub never started. GitHub cancels a job that got no runner within 15 minutes, which is common for
 * macOS (https://github.com/actions/runner-images/issues/15291). A workflow can neither extend that time nor repeat a job.
 */
import { appendFileSync } from "node:fs";
import { capture } from "./process.ts";

/** Every attempt waits up to 15 minutes for a runner, so this covers about two and a half hours. */
export const maxAttempts = 10;

/** The jobs of the Build workflow that also fail because another job is missing. */
export const summaryJob = "Native release readiness";
export const compareJob = "Compare targets";
const buildJob = "Build (";

type Job = { id: number; name: string; conclusion: string | null; steps?: unknown[] };

const gh = (...args: string[]): string =>
  capture("gh", args, { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });

/**
 * Returns the names of the jobs that got no runner in a finished attempt. Returns none if another job did not pass
 * either: a person has to look at that one first.
 */
export function lostJobs(repository: string, runId: string, attempt: string): string[] {
  const endpoint = "repos/" + repository;
  const pages = JSON.parse(
    gh("api", "--paginate", "--slurp",
      `${endpoint}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`),
  ) as Array<{ jobs: Job[] }>;
  const failed = pages.flatMap(page => page.jobs)
    .filter(job => !["success", "skipped", "neutral"].includes(job.conclusion ?? ""));
  // A job that somebody has cancelled in the queue has no steps either. Only the annotation tells them apart.
  const lost = failed.filter(job =>
    !job.steps?.length
    && (JSON.parse(gh("api", `${endpoint}/check-runs/${job.id}/annotations`)) as Array<
      { message: string | null }
    >).some(annotation => annotation.message?.includes("not acquired by Runner"))
  );
  // In a run of Release, the names start with those of the calling jobs: "build / Build (macos-arm64)".
  const title = (job: Job): string => job.name.split(" / ").at(-1)!;
  const incomplete = lost.some(job => title(job).startsWith(buildJob));
  const others = failed.filter(job =>
    !lost.includes(job) && title(job) !== summaryJob
    // Without the manifest of a lost target, the comparison cannot pass.
    && !(incomplete && title(job) === compareJob)
  );
  return others.length === 0 ? lost.map(job => job.name) : [];
}

/** Returns whether the run has a newer attempt afterwards, so that nobody has to act on this one. */
export function rerunLostJobs(repository: string, runId: string, attempt: string): boolean {
  // Asked first: whatever happened in this attempt, the newer one shows whether somebody has to act.
  const run = JSON.parse(gh("api", `repos/${repository}/actions/runs/${runId}`)) as {
    run_attempt: number;
  };
  if (run.run_attempt !== Number(attempt)) {
    console.log("Somebody has started the run again already.");
    return true;
  }
  const lost = lostJobs(repository, runId, attempt);
  if (lost.length === 0) {
    console.log("Nothing to repeat: this run did not fail only because GitHub had no runner.");
    return false;
  }
  console.log("GitHub had no runner for: " + lost.join(", "));
  if (Number(attempt) >= maxAttempts) {
    console.log(
      `This was attempt ${attempt}, so it is not repeated again. Who acts: a maintainer.`
        + ' Open the run later and choose "Re-run failed jobs".',
    );
    return false;
  }
  gh("api", "--method", "POST", `repos/${repository}/actions/runs/${runId}/rerun-failed-jobs`,
    "--silent");
  console.log(`Started attempt ${Number(attempt) + 1} of at most ${maxAttempts}.`);
  return true;
}

if (import.meta.main) {
  const { GH_REPO: repository, RUN_ID: runId, RUN_ATTEMPT: attempt } = process.env;
  if (!repository || !/^\d+$/.test(runId ?? "") || !/^\d+$/.test(attempt ?? "")) {
    throw new Error("GH_REPO, RUN_ID and RUN_ATTEMPT must name a workflow run");
  }
  const started = rerunLostJobs(repository, runId!, attempt!);
  appendFileSync(process.env["GITHUB_OUTPUT"]!, `started=${started}\n`);
}
