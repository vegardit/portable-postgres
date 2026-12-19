/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Refreshes the source updater's commit while preserving work reviewers push to the same pull request. */
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewFiles } from "../artifact/review.ts";
import { repositoryPath, root } from "../paths.ts";
import { capture } from "../process.ts";
import { pinFiles } from "./update.ts";

const branch = "dependencies/sources";
const ref = "refs/heads/" + branch;
export const botEmail = "41898282+github-actions[bot]@users.noreply.github.com";
const subject = "chore: Update pinned sources";
const pins = Object.values(pinFiles).map(repositoryPath);
const reviews = new Set(Object.values(reviewFiles).map(repositoryPath));

function git(repository: string, ...args: string[]): string {
  return capture("git", ["-C", repository, ...args]).trimEnd();
}

export function updateBranchTip(repository: string): string {
  return git(repository, "ls-remote", "--heads", "origin", ref).split("\t")[0]!;
}

/** The inspected commit, an empty lease to create the branch, or undefined when a reviewer owns its changes. */
export function inspectUpdateBranch(
  repository: string,
  base: string,
  botLogin: string,
): string | undefined {
  const tip = updateBranchTip(repository);
  if (!tip) return tip;
  git(repository, "fetch", "--no-tags", "origin", tip);
  return inspectUpdateCommit(repository, base, tip, botLogin);
}

/** Applies the same ownership check to the tested merge parents and to the remote publishing lease. */
export function inspectUpdateCommit(
  repository: string,
  base: string,
  tip: string,
  botLogin: string,
): string | undefined {
  // Git identity is self-reported. GitHub records the actual publisher of the ref, including force pushes.
  // Read the latest event without an actor filter, which could otherwise hide a newer reviewer's push.
  const [publication] = JSON.parse(
    capture("gh", [
      "api",
      "repos/{owner}/{repo}/activity?ref=" + encodeURIComponent(ref) + "&direction=desc&per_page=1",
    ]),
  ) as Array<
    {
      ref: string;
      after: string;
      activity_type: string;
      actor: { login: string; type: string } | null;
    }
  >;
  if (publication?.ref !== ref || publication.after !== tip || publication.actor?.type !== "Bot"
    || publication.actor.login !== botLogin
    || !["push", "force_push", "branch_creation"].includes(publication.activity_type))
  {
    return undefined;
  }
  const unmerged = git(repository, "rev-list", "--max-count=2", base + ".." + tip);
  if (!unmerged) return tip; // All of the old branch's work has reached the base.
  // The updater commits only onto a checkout of its base, and the publication check proves it pushed tip.
  // So a parent missing from the base means the base was rewritten. That stale parent holds no reviewer
  // work, and callers rebuild the commit on the current base whenever tip^ differs from it.
  const identity = git(repository, "show", "-s", "--format=%ae%n%ce%n%s", tip);
  if (identity !== [botEmail, botEmail, subject].join("\n")) return undefined;
  const paths = git(repository, "diff-tree", "--no-commit-id", "--no-renames", "-r", "--name-only",
    tip);
  const changed = paths.split("\n");
  return changed.some(path => pins.includes(path))
      && changed.every(path => pins.includes(path) || reviews.has(path))
    ? tip
    : undefined;
}

/** A reviewer can push after inspection. Supply the exact inspected object ID, even when creating the ref. */
export function publishUpdateBranch(repository: string, expected: string, commit: string): boolean {
  const intended = git(repository, "rev-parse", "--verify", commit + "^{commit}");
  try {
    git(repository, "push", "--force-with-lease=" + ref + ":" + expected, "origin",
      intended + ":" + ref);
    return true;
  } catch (error) {
    // The server may have updated the ref before the connection failed.
    const observed = updateBranchTip(repository);
    if (observed === intended) return true;
    if (observed !== expected) return false;
    throw error;
  }
}

/** Builds a pin-and-review commit from inspected Git objects, without checking out the PR's tree. */
export function publishReviewFiles(
  repository: string,
  base: string,
  head: string,
  botLogin: string,
  files: ReadonlyMap<string, string>,
): boolean {
  if (inspectUpdateBranch(repository, base, botLogin) !== head
    || git(repository, "rev-parse", head + "^") !== base) return false;
  const directory = mkdtempSync(join(tmpdir(), "source-review-index-"));
  const index = (...args: string[]): string =>
    capture("git", ["-C", repository, ...args], {
      env: { ...process.env, GIT_INDEX_FILE: join(directory, "index") },
    }).trimEnd();
  let tree: string;
  try {
    index("read-tree", head);
    for (const [path, contents] of files) {
      if (!reviews.has(path)) throw new Error("Unexpected review path: " + path);
      const blob = git(repository, "hash-object", "-w", "--path=" + path, "--", contents);
      index("update-index", "--cacheinfo", "100644," + blob + "," + path);
    }
    tree = index("write-tree");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  if (tree === git(repository, "rev-parse", head + "^{tree}")) return false;
  const commit = git(repository, "-c", "user.name=github-actions[bot]", "-c",
    "user.email=" + botEmail, "commit-tree", tree, "-p", base, "-m", subject);
  return publishUpdateBranch(repository, head, commit);
}

/** Publishes updated pins from the workflow checkout when its shared branch can be refreshed. */
export function refreshUpdateBranch(
  repository: string,
  baseRef: string,
  owner: string,
  botLogin: string,
  expected?: string,
): boolean {
  if (!baseRef.startsWith("refs/heads/") || baseRef === "refs/heads/") {
    throw new Error("Select a branch ref as the base for the source-update pull request.");
  }
  if (baseRef === ref) {
    throw new Error("The source updater cannot use its own branch as the pull request base.");
  }
  // All bases share one head. Filter by repository owner so an identically named fork branch is independent.
  const bases = capture("gh", [
    "api",
    "--method",
    "GET",
    "--paginate",
    "repos/{owner}/{repo}/pulls",
    "-f",
    "state=open",
    "-f",
    "head=" + owner + ":" + branch,
    "--jq",
    ".[] | select(.head.repo.id == .base.repo.id) | .base.ref",
  ]);
  const conflict = bases.trimEnd().split(/\r?\n/).find(base =>
    base !== "" && "refs/heads/" + base !== baseRef
  );
  if (conflict) {
    throw new Error(branch + " already has an open pull request into " + conflict + ".");
  }
  const tip = inspectUpdateBranch(repository, "HEAD", botLogin);
  if (tip === undefined || (expected !== undefined && tip !== expected)) {
    console.log("Skipping the source update because the pull request contains reviewer changes.");
    return false;
  }
  git(repository, "-c", "user.name=github-actions[bot]", "-c", "user.email=" + botEmail, "commit",
    "--only", "-m", subject, "--", ...pins);
  // Preserve the Build's evidence when both its base and its source pins still match.
  const same = tip !== ""
    && git(repository, "show", "-s", "--format=%P", tip)
      === git(repository, "rev-parse", "HEAD^")
    && git(repository, "diff", "--name-only", tip, "HEAD", "--", ...pins) === "";
  if (publishUpdateBranch(repository, tip, same ? tip : "HEAD")) return true;
  console.log(
    "Skipping the source update because the pull request branch changed during the refresh.",
  );
  return false;
}

if (import.meta.main) {
  const output = process.env["GITHUB_OUTPUT"];
  const baseRef = process.env["GITHUB_REF"];
  const owner = process.env["GITHUB_REPOSITORY_OWNER"];
  const slug = process.env["APP_SLUG"];
  if (!output || !baseRef || !owner || !slug) {
    throw new Error("Missing GITHUB_OUTPUT, GITHUB_REF, GITHUB_REPOSITORY_OWNER or APP_SLUG");
  }
  if (refreshUpdateBranch(root, baseRef, owner, slug + "[bot]")) {
    appendFileSync(output, `name=${branch}\n`);
  }
}
