/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Lets a maintainer accept the license findings of a stopped source update with a comment on its pull request.
 * The comment accepts what the updater's own comment has shown last. Every Build of the pull request reads the comments
 * again, so an acceptance also holds for the Build of the completed review files, and deleting the comment withdraws it.
 *
 * The workflow that starts this file installs no packages, so it can import none.
 */
import { createHash } from "node:crypto";
import { capture } from "../process.ts";

/** The comment with which a maintainer accepts everything that the updater's last comment shows. */
export const acceptCommand = "/accept-licenses";

const gh = (...args: string[]): string =>
  capture("gh", args, { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });

/** Who accepted the findings, and in which comment. */
export type Acceptance = { by: string; url: string };

/**
 * Stands for the findings that a maintainer accepts. It covers the archives, the licenses that the review files keep, and
 * every finding as the updater shows it, so an acceptance ends when one of them changes.
 */
export function findingsCode(
  changes: ReadonlyArray<
    { id: string; fromSha256: string; toSha256: string; licenses: readonly string[] }
  >,
  findings: readonly string[],
): string {
  const sources = changes.map(({ id, fromSha256, toSha256, licenses }) => [
    id,
    fromSha256,
    toSha256,
    licenses,
  ]);
  const state = JSON.stringify([sources, findings]);
  return createHash("sha256").update(state).digest("hex").slice(0, 16);
}

/** Whether GitHub lets this person push to the repository, and so to `main`, where an acceptance ends up. */
function hasWriteAccess(repository: string, login: string): boolean {
  try {
    const answer = gh("api", `repos/${repository}/collaborators/${login}/permission`);
    return ["admin", "write"].includes((JSON.parse(answer) as { permission: string }).permission);
  } catch (error) {
    // A deleted or suspended account. Its comment must not fail the Build.
    if ((error as Error).message.includes("HTTP 404")) return false;
    throw error;
  }
}

/**
 * Marks the comment of one Build attempt, so that a rerun of the finalizer does not post it twice. The code stands for
 * the findings that the comment shows, if a maintainer can accept them.
 */
export function noticeMarker(runId: string, attempt: string, code?: string): string {
  return "<!-- source-updater-notice run=" + runId + " attempt=" + attempt
    + (code ? " findings=" + code : "") + " -->";
}

/** The code of the findings that a comment of the updater shows. Upstream text comes later and cannot forge it. */
export function shownFindings(comment: string): string | undefined {
  return /^<!-- source-updater-notice run=\d+ attempt=\d+ findings=([0-9a-f]{16}) -->/.exec(comment)
    ?.[1];
}

/** Whether a comment is the command. Only a remark on the lines below it is allowed, so "only for lz4" accepts nothing. */
const accepts = (body: string): boolean => /^\/accept-licenses?[ \t]*(?:\r?\n|$)/.test(body);

/**
 * The accepted findings of a pull request, by their code. A comment accepts the findings that the updater has shown last
 * before it. The oldest comment counts, so that every Build records the same one.
 */
export function acceptances(
  repository: string,
  pull: string,
  updater: string,
): Map<string, Acceptance> {
  const comments = (JSON.parse(
    gh("api", "--paginate", "--slurp", `repos/${repository}/issues/${pull}/comments?per_page=100`),
  ) as Array<
    Array<{ body: string | null; html_url: string; user: { login: string; type: string } | null }>
  >).flat();
  const accepted = new Map<string, Acceptance>();
  const access = new Map<string, boolean>();
  let shown: string | undefined;
  for (const { body, html_url: url, user } of comments) {
    if (!body || !user) continue;
    // The comment on a Build that failed for another reason shows no findings, so the ones before it stay the last.
    if (user.login === updater) shown = shownFindings(body) ?? shown;
    if (!shown || accepted.has(shown) || user.type !== "User" || !accepts(body)) continue;
    const by = user.login;
    if (!access.has(by)) access.set(by, hasWriteAccess(repository, by));
    if (access.get(by)) accepted.set(shown, { by, url });
  }
  return accepted;
}

/** Repeats the failed jobs of the update's last Build, which then read the comment. */
export function repeatStoppedBuild(repository: string, pull: string, author: string): void {
  if (!hasWriteAccess(repository, author)) {
    console.log("Ignored: only a person with write access can accept a license change.");
    return;
  }
  const endpoint = "repos/" + repository;
  const { state, head } = JSON.parse(gh("api", `${endpoint}/pulls/${pull}`)) as {
    state: string;
    head: { ref: string; sha: string; repo: { full_name: string } | null };
  };
  if (state !== "open" || head.ref !== "dependencies/sources"
    || head.repo?.full_name !== repository)
  {
    console.log("Ignored: this is not an open pull request of the source updater.");
    return;
  }
  const { workflow_runs: builds } = JSON.parse(
    gh("api",
      `${endpoint}/actions/workflows/build.yml/runs?event=pull_request&head_sha=${head.sha}&branch=${head.ref}`),
  ) as {
    workflow_runs: Array<{
      id: number;
      status: string;
      conclusion: string | null;
      head_repository: { full_name: string } | null;
    }>;
  };
  // Newest first. A fork's pull request can have the same commit on a branch of the same name.
  const build = builds.find(run => run.head_repository?.full_name === repository);
  if (build?.status !== "completed") {
    console.log("Nothing to repeat: the Build that is under way reads the comment itself.");
    return;
  }
  if (build.conclusion !== "failure") {
    console.log("Nothing to repeat: the last Build did not stop.");
    return;
  }
  gh("api", "--method", "POST", `${endpoint}/actions/runs/${build.id}/rerun-failed-jobs`,
    "--silent");
  console.log(`Repeats the failed jobs of Build ${build.id}.`);
}

if (import.meta.main) {
  const { GH_REPO: repository, PR_NUMBER: pull, COMMENT_AUTHOR: author } = process.env;
  if (!repository || !/^\d+$/.test(pull ?? "") || !author) {
    throw new Error("GH_REPO, PR_NUMBER and COMMENT_AUTHOR must name a comment on a pull request");
  }
  repeatStoppedBuild(repository, pull!, author);
}
