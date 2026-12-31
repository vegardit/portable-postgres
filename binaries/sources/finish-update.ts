/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/** Handles completed updater Builds using main-branch tooling and a lease on the tested PR head. */
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod";
import { parseReview, reviewFiles } from "../artifact/review.ts";
import { artifactTargets } from "../artifact/runtime-layout.ts";
import { readOptionalText } from "../files.ts";
import { repositoryPath, root } from "../paths.ts";
import { capture } from "../process.ts";
import { releaseAt, revisionPins } from "./git-pins.ts";
import { noticeMarker } from "./license-acceptance.ts";
import { formatUpdateSummary, pinChanges } from "./update.ts";
import {
  type FailedJob,
  formatFailedBuild,
  formatNotice,
  formatStop,
  type StopRecord,
  stopRecord,
} from "./update-notice.ts";
import { nativeReleaseTag } from "./version.ts";
import {
  inspectUpdateBranch,
  publishReviewFiles,
  refreshUpdateBranch,
  updateBranchTip,
} from "./update-branch.ts";

type Job = {
  name: string;
  conclusion: string;
  html_url?: string;
  steps: Array<{ name: string; conclusion: string }>;
};

/**
 * The steps of the Build workflow that run only for an unfinished Build of the updater's branch: in a
 * target's job when its review is pending, and in the comparison when the updater has to publish review
 * files or new pins. Neither fails anything there, so these steps are how this workflow tells such a Build
 * from a finished one.
 */
export const pendingReviewStep = "Pending: license review";
export const pendingReviewFilesStep = "Pending: update by the source updater";
/** The comparison's check that no target has a pending review; it runs when the updater has nothing to publish. */
export const trackedReviewsStep = "Check: tracked source reviews";

export function nativeResult(jobs: readonly Job[]): "green" | "review" | undefined {
  const job = (name: string): Job | undefined => jobs.find(item => item.name === name);
  const ran = (item: Job | undefined, stepName: string): boolean =>
    item?.steps.some(step => step.name === stepName && step.conclusion === "success") === true;
  if (jobs.some(item => !["success", "skipped"].includes(item.conclusion))) return undefined;
  const compare = job("Compare targets");
  if (compare?.conclusion !== "success" || job("Select native checks")?.conclusion !== "success"
    || job("Native release readiness")?.conclusion !== "success") return undefined;
  const proposed = ran(compare, pendingReviewFilesStep);
  for (const target of artifactTargets) {
    const item = job("Build (" + target + ")");
    if (item?.conclusion !== "success" || !ran(item, "Check: release review")) return undefined;
    // Only proposed review files finish a pending review.
    if (ran(item, pendingReviewStep) && !proposed) return undefined;
  }
  if (proposed) return "review";
  // A target's job reports a pending review itself. Merging also needs the verdict over all six manifests.
  return ran(compare, trackedReviewsStep) ? "green" : undefined;
}

type Pull = {
  state: string;
  draft: boolean;
  body: string | null;
  user: { login: string };
  base: Ref;
  head: Ref;
};
type Ref = { ref: string; sha: string; repo: { full_name: string } };
const gh = (...args: string[]): string =>
  capture("gh", args, { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }).trim();

const commitSha = /^[a-f0-9]{40}$/;
const githubId = z.int().positive();
const repositoryIdentity = z.object({ id: githubId });
const buildEvent = z.object({
  repository: repositoryIdentity,
  workflow_run: z.object({
    head_sha: z.string().regex(commitSha),
    pull_requests: z.array(z.looseObject({ base: z.looseObject({ repo: repositoryIdentity }) })),
  }),
});
const pullAssociation = z.object({
  number: githubId,
  base: z.object({ ref: z.string() }),
  head: z.object({ repo: repositoryIdentity, ref: z.string(), sha: z.string() }),
});

function testedRefs(
  pr: { base: { ref: string }; head: { ref: string; sha: string } },
  sha: string,
): boolean {
  return pr.base.ref === "main" && pr.head.ref === "dependencies/sources" && pr.head.sha === sha;
}

function testedPullNumber(input: unknown): number | undefined {
  const event = buildEvent.safeParse(input);
  if (!event.success) return undefined;
  const { repository, workflow_run: run } = event.data;
  // Only a local base can trigger this Build. Count all local PRs before testing their branch names.
  const local = run.pull_requests.filter(pr => pr.base.repo.id === repository.id);
  if (local.length !== 1) return undefined;
  const pr = pullAssociation.safeParse(local[0]);
  if (!pr.success || pr.data.head.repo.id !== repository.id || !testedRefs(pr.data, run.head_sha)) {
    return undefined;
  }
  return pr.data.number;
}

const prepareReviewsStep = "Prepare: source update reviews";
const noticeFile = "source-update-notice.md";
// GitHub refuses a comment over 65,536 characters; the rest of the comment is short.
const noticeLimit = 60_000;
const stoppedDecisions = z.object({
  head: z.string(),
  attempt: z.string(),
  stopped: stopRecord,
});

/**
 * Writes the comment for a failed Build of the updater's pull request. GitHub notifies nobody of a failed
 * Build that the App started, but a comment reaches whoever watches the repository. A stopped update gets its
 * findings; any other failure gets the jobs to open.
 */
async function prepareNotice(
  jobs: readonly Job[],
  { repo, runId, head, temp, output }: {
    repo: string;
    runId: string;
    head: string;
    temp: string;
    output: string;
  },
): Promise<void> {
  const attempt = /^\d+$/.test(process.env["RUN_ATTEMPT"] ?? "")
    ? process.env["RUN_ATTEMPT"]!
    : "1";
  const runUrl = (process.env["GITHUB_SERVER_URL"] ?? "https://github.com") + "/" + repo
    + "/actions/runs/" + runId + "/attempts/" + attempt;
  const failed = jobs.filter(job => !["success", "skipped", "neutral"].includes(job.conclusion));
  let stop: StopRecord | undefined;
  const stopped = jobs.some(job =>
    job.name === "Compare targets"
    && job.steps.some(step => step.name === prepareReviewsStep && step.conclusion === "failure")
  );
  if (stopped) {
    try {
      gh("run", "download", runId, "--name", "source-update-reviews", "--dir", output);
      const record = stoppedDecisions.parse(
        JSON.parse(await readFile(join(output, "decisions.json"), "utf8")),
      );
      // GitHub keeps the record of an earlier attempt when this one recorded nothing. Its findings can be accepted
      // by now, so it does not say why this attempt failed.
      if (record.head === head && record.attempt === attempt) stop = record.stopped;
    } catch (error) {
      // Then the step failed for another reason, and the comment points to its job like any failure.
      console.log("The Build recorded no stopped update: " + (error as Error).message);
    }
  }
  const link = (job: Job): FailedJob => ({ name: job.name, url: job.html_url ?? runUrl });
  // The readiness job only sums up the others, and the comparison's failure is the stop itself.
  const others = failed.filter(job =>
    job.name !== "Native release readiness" && !(stop && job.name === "Compare targets")
  );
  let body: string;
  if (stop) {
    body = formatStop(stop, noticeLimit);
    if (others.length > 0) {
      body += "\nThese jobs did not pass either:\n\n"
        + others.map(link).map(job => "- [" + job.name + "](" + job.url + ")").join("\n") + "\n";
    }
  } else {
    body = formatFailedBuild((others.length > 0 ? others : failed).map(link));
  }
  await writeFile(join(temp, noticeFile),
    formatNotice({ marker: noticeMarker(runId, attempt, stop?.acceptable?.code), body, runUrl }));
  await appendFile(process.env["GITHUB_OUTPUT"]!, "notice=true\n");
}

/** Only the six tracked destinations are writable, regardless of what a Build artifact contains. */
async function proposedReviews(directory: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const target of artifactTargets) {
    const file = join(directory, target + ".json");
    const text = await readOptionalText(file);
    if (text === undefined) continue;
    parseReview(text, file, target);
    files.set(repositoryPath(reviewFiles[target]), file);
  }
  return files;
}

export async function finish(mode: string, repository: string = root): Promise<void> {
  const {
    GH_REPO: repo,
    RUN_ID: runId,
    GITHUB_EVENT_PATH: eventPath,
    HEAD_SHA: head,
    RUNNER_TEMP: temp,
  } = process.env;
  if (!repo || !temp || !runId || !/^\d+$/.test(runId) || !eventPath
    || !head || !commitSha.test(head)) throw new Error("Missing tested PR identity");
  // A later summary can target a refreshed head. Route every step using the original Build event.
  const number = testedPullNumber(JSON.parse(await readFile(eventPath, "utf8")));
  if (number === undefined) {
    console.log(
      "Skipping publication: the Build event does not identify a unique local updater PR.",
    );
    return;
  }
  const endpoint = "repos/" + repo;
  const prUrl = endpoint + "/pulls/" + number;
  const pull = (): Pull => JSON.parse(gh("api", prUrl)) as Pull;
  const current = pull();
  const matches = (pr: Pull): boolean =>
    pr.state === "open" && !pr.draft && pr.head.repo.full_name === repo
    && pr.base.repo.full_name === repo && testedRefs(pr, head);
  if (!matches(current)) return;
  const output = join(temp, "source-reviews");
  const git = (...args: string[]): string => capture("git", ["-C", repository, ...args]).trim();
  git("fetch", "--no-tags", "origin", current.base.sha);
  if (inspectUpdateBranch(repository, current.base.sha, current.user.login) !== head) {
    console.log(
      "The updater branch changed or contains reviewer commits. Keeping that work intact.",
    );
    return;
  }
  const parent = git("rev-parse", head + "^");
  if (mode === "prepare") {
    const pages = JSON.parse(
      gh("api", "--paginate", "--slurp",
        endpoint + "/actions/runs/" + runId + "/jobs?per_page=100"),
    ) as Array<{ jobs: Job[] }>;
    const jobs = pages.flatMap(page => page.jobs);
    const result = nativeResult(jobs);
    if (!result || process.env["RUN_CONCLUSION"] !== "success") {
      console.log("This Build did not complete all native checks through release review.");
      if (process.env["RUN_CONCLUSION"] === "failure") {
        await prepareNotice(jobs, { repo, runId, head, temp, output });
      }
      return;
    }
    gh("run", "download", runId, "--name", "source-update-reviews", "--dir", output);
    const [testedBase, testedHead] = (await readFile(join(output, "tested-parents.txt"), "utf8"))
      .trim().split(/\s+/);
    if (testedHead !== head || !testedBase || !commitSha.test(testedBase)) {
      throw new Error("Unexpected Build parents");
    }
    let action = "refresh";
    if (parent === current.base.sha && testedBase === parent) {
      const updated = (await proposedReviews(output)).size > 0;
      if (result === "review" && !updated) {
        throw new Error("The Build announced review files but proposed none");
      }
      if (result === "green" && updated) {
        throw new Error("Green Build unexpectedly contains a pending review update");
      }
      action = updated ? "reviews" : "merge";
    }
    await appendFile(process.env["GITHUB_OUTPUT"]!, "action=" + action + "\n");
    return;
  }
  const bot = process.env["APP_SLUG"] + "[bot]";
  if (current.user.login !== bot) return;
  if (mode === "notice") {
    const path = join(temp, noticeFile);
    const marker = (await readFile(path, "utf8")).split("\n", 1)[0]!;
    // A newer head gets a Build of its own, so this one has nothing more to say.
    if (!matches(pull())) return;
    const comments = (JSON.parse(
      gh("api", "--paginate", "--slurp", endpoint + "/issues/" + number + "/comments?per_page=100"),
    ) as Array<Array<{ body: string | null; user: { login: string } | null }>>).flat();
    // A rerun of this workflow for the same Build attempt posts nothing new.
    if (comments.some(comment => comment.user?.login === bot && comment.body?.startsWith(marker))) {
      return;
    }
    gh("api", "--method", "POST", endpoint + "/issues/" + number + "/comments", "--field",
      "body=@" + path, "--silent");
    return;
  }
  const release = releaseAt(repository, head);
  const expectedSummary = (): string =>
    formatUpdateSummary(release.version,
      pinChanges(revisionPins(repository, parent), release.pins));
  const matchesBody = (pr: Pull, expected: string): boolean =>
    pr.body?.replaceAll("\r\n", "\n").trimEnd() === expected.trimEnd();
  if (mode === "summary") {
    let expected = expectedSummary();
    const noUpdateBase = process.env["NO_UPDATE_BASE"];
    if (noUpdateBase) {
      if (!commitSha.test(noUpdateBase)) throw new Error("Invalid refresh base");
      // A withdrawn upstream version can also leave no update. Only describe the observed lookup.
      expected += "\nNo newer upstream pins were found at base `" + noUpdateBase
        + "` while refreshing PR head `" + head + "`. Review this proposal before closing it.\n";
    }
    const latest = pull();
    if (matches(latest) && !matchesBody(latest, expected)) {
      const path = join(temp, "tested-source-update.md");
      await writeFile(path, expected);
      gh("api", "--method", "PATCH", prUrl, "--field", "body=@" + path, "--silent");
    }
    return;
  }
  if (mode === "refresh") {
    const base = git("rev-parse", "HEAD");
    if (base !== process.env["REFRESH_BASE"]) throw new Error("Unexpected refresh checkout");
    const summary = join(temp, "stale-source-update.md");
    if (!await readOptionalText(summary)) {
      await appendFile(process.env["GITHUB_OUTPUT"]!, "no_update_base=" + base + "\n");
      return;
    }
    if (!refreshUpdateBranch(repository, "refs/heads/main", repo.split("/")[0]!, current.user.login,
      head)) return;
    const published = updateBranchTip(repository);
    // Refresh can retain the tested tip or lose it to another writer after pushing.
    if (published === head || published === git("rev-parse", "HEAD")) {
      await appendFile(process.env["GITHUB_OUTPUT"]!, "summary_head=" + published + "\n");
    }
    return;
  }
  if (mode !== "publish") throw new Error("Unknown updater mode");
  const refresh = async (base: string): Promise<void> => {
    // The workflow installs this base commit's tools before executing its updater.
    git("fetch", "--tags", "origin", base);
    git("checkout", "--detach", base);
    await appendFile(process.env["GITHUB_OUTPUT"]!, "refresh_base=" + base + "\n");
  };
  const action = process.env["UPDATE_ACTION"];
  if (current.base.sha !== parent || action === "refresh") return refresh(current.base.sha);
  if (action === "reviews") {
    const files = await proposedReviews(output);
    const latest = pull();
    if (!matches(latest)) return;
    if (latest.base.sha !== parent) return refresh(latest.base.sha);
    publishReviewFiles(repository, parent, head, current.user.login, files);
    return;
  }
  if (action !== "merge") throw new Error("Unexpected updater action");
  // Release may have tagged the old pins without moving main. Both jobs hold the native-release lock here.
  if (git("ls-remote", "--refs", "origin", "refs/tags/" + nativeReleaseTag(release.version))) {
    return refresh(current.base.sha);
  }
  const beforeMerge = pull();
  if (!matches(beforeMerge)) return;
  if (beforeMerge.base.sha !== parent) return refresh(beforeMerge.base.sha);
  if (!matchesBody(beforeMerge, expectedSummary())) {
    throw new Error("Refresh the PR description for the tested head before merging.");
  }
  // The merge API binds only the head SHA, so a push to main after the check above would merge the tested
  // head onto an untested base. Pushing the head itself lands exactly the tested tree. A fast-forward alone
  // would also accept a main rewound to an older commit and restore what was removed, so the lease requires
  // main to be the tested parent. The branch lease keeps the head check the merge API made: a newer
  // reviewer commit stays on its PR. Git skips the up-to-date branch ref, so that lease is checked against
  // the refs advertised when the push connects. Either lease failing rejects both refs.
  try {
    git("push", "--atomic", "--force-with-lease=refs/heads/main:" + parent,
      "--force-with-lease=refs/heads/dependencies/sources:" + head, "origin",
      head + ":refs/heads/main", head + ":refs/heads/dependencies/sources");
  } catch (error) {
    const latest = pull();
    if (!matches(latest)) return;
    if (latest.base.sha === parent) throw error;
    await refresh(latest.base.sha);
    return;
  }
  // GitHub may already have marked the PR merged. Check immediately, then after each wait
  // so a reviewer push during the final wait keeps the PR open.
  for (let poll = 0; poll <= 12; poll++) {
    if (poll > 0) await new Promise(resolve => setTimeout(resolve, 5000));
    const pr = pull();
    if (pr.state !== "open" || !testedRefs(pr, head)) return;
  }
  gh("api", "--method", "PATCH", prUrl, "-f", "state=closed", "--silent");
}

if (import.meta.main) await finish(process.argv[2] ?? "");
