/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/** Whose comments accept the license changes of a source update, and what such a comment starts. */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { root } from "../binaries/paths.ts";
import * as processTools from "../binaries/process.ts";
import {
  acceptances,
  acceptCommand,
  noticeMarker,
  repeatStoppedBuild,
} from "../binaries/sources/license-acceptance.ts";
import { formatFailedBuild, formatNotice } from "../binaries/sources/update-notice.ts";

afterEach(() => vi.restoreAllMocks());

const updater = "updater[bot]";
const permissions: Readonly<Record<string, string>> = {
  owner: "admin",
  maintainer: "write",
  visitor: "read",
};

type Comment = { body: string | null; user: { login: string; type: string } | null };
const comment = (login: string, body: string, type = "User"): Comment => ({
  body,
  user: { login, type },
});

/** The updater's comment, with the code of the findings that it shows. */
const notice = (code?: string, login = updater): Comment =>
  comment(login, formatNotice({
    marker: noticeMarker("5", "1", code),
    body: formatFailedBuild([]),
    runUrl: "https://run",
  }), "Bot");

/** Answers for pull request 3 and returns the requests that change something. */
function github(
  { comments = [], pull = {}, build }: {
    comments?: Comment[];
    pull?: object;
    build?: { status: string; conclusion: string | null };
  },
) {
  const changes: string[][] = [];
  vi.spyOn(processTools, "capture").mockImplementation((_, args) => {
    if (args.includes("POST")) {
      changes.push([...args]);
      return "";
    }
    const path = args.find(arg => arg.startsWith("repos/"))!;
    const login = /^repos\/o\/r\/collaborators\/(.+)\/permission$/.exec(path)?.[1];
    if (login !== undefined) {
      if (login === "offline") {
        throw new Error("gh api failed (1)\nerror connecting to api.github.com");
      }
      const permission = permissions[login];
      if (permission === undefined) throw new Error("gh api failed (1)\ngh: Not Found (HTTP 404)");
      return JSON.stringify({ permission });
    }
    if (path === "repos/o/r/issues/3/comments?per_page=100") {
      // Two pages, as `gh api --slurp` returns them.
      const all = comments.map((item, id) => ({ ...item, html_url: "https://comment/" + id }));
      return JSON.stringify([all.slice(0, 1), all.slice(1)]);
    }
    if (path === "repos/o/r/pulls/3") {
      return JSON.stringify({
        state: "open",
        head: { ref: "dependencies/sources", sha: "a".repeat(40), repo: { full_name: "o/r" } },
        ...pull,
      });
    }
    if (path.startsWith("repos/o/r/actions/workflows/build.yml/runs?")) {
      expect(path).toContain("head_sha=" + "a".repeat(40));
      expect(path).toContain("branch=dependencies/sources");
      // A fork can have a branch of the same name at the same commit, and a newer Build of it.
      const foreign = { status: "completed", conclusion: "failure" };
      const runs = [
        { id: 7, head_repository: null, ...foreign },
        { id: 6, head_repository: { full_name: "fork/r" }, ...foreign },
        ...build ? [{ id: 5, head_repository: { full_name: "o/r" }, ...build }] : [],
      ];
      return JSON.stringify({
        workflow_runs: runs.slice(0, Number(/per_page=(\d+)/.exec(path)?.[1] ?? 30)),
      });
    }
    throw new Error("Unexpected gh " + args.join(" "));
  });
  return changes;
}

it("accepts the findings that the updater has shown last, only for a person with write access", () => {
  const [first, second] = ["1".repeat(16), "2".repeat(16)] as const;
  const accepted = (...comments: Comment[]) => {
    github({ comments });
    return Object.fromEntries(acceptances("o/r", "3", updater));
  };
  for (const login of ["owner", "maintainer"]) {
    expect(accepted(notice(first), comment(login, acceptCommand))).toEqual({
      [first]: { by: login, url: "https://comment/1" },
    });
  }
  expect(accepted(
    notice(first),
    comment("visitor", acceptCommand),
    // A deleted account must not fail the Build either.
    comment("deleted", acceptCommand),
    { body: acceptCommand, user: null },
    { body: null, user: { login: "owner", type: "User" } },
    // An app never decides.
    comment("owner", acceptCommand, "Bot"),
    comment("owner", "To accept, post this:\n" + acceptCommand),
    comment("owner", "> " + acceptCommand),
    comment("owner", acceptCommand + " only for lz4"),
  )).toEqual({});
  // A remark below, with the line ends and spaces of a browser. The singular is an easy slip.
  for (const body of [acceptCommand + " \r\n\r\nSame terms.", "/accept-license"]) {
    expect(accepted(notice(first), comment("owner", body))).toHaveProperty(first);
  }
  // Findings that the updater shows later need a new comment.
  expect(accepted(notice(first), comment("owner", acceptCommand), notice(second))).toEqual({
    [first]: { by: "owner", url: "https://comment/1" },
  });
  expect(accepted(notice(first), notice(second), comment("owner", acceptCommand))).toEqual({
    [second]: { by: "owner", url: "https://comment/2" },
  });
  // A Build that failed for another reason shows no findings, so the ones before it stay the last.
  expect(accepted(notice(first), notice(), comment("owner", acceptCommand))).toHaveProperty(first);
  // Nothing has been shown yet, or not by the updater.
  expect(accepted(comment("owner", acceptCommand), notice(first))).toEqual({});
  expect(accepted(notice(first, "other[bot]"), comment("owner", acceptCommand))).toEqual({});
  // The first acceptance stays the recorded one, so that later Builds propose the same review files.
  expect(accepted(
    notice(first),
    comment("visitor", acceptCommand),
    comment("maintainer", acceptCommand),
    comment("owner", acceptCommand),
  )).toEqual({ [first]: { by: "maintainer", url: "https://comment/2" } });
  // An unknown answer is no refusal.
  expect(() => accepted(notice(first), comment("offline", acceptCommand))).toThrow(
    "error connecting",
  );
});

it("repeats only a failed Build of the updater's open pull request, and only for a maintainer", () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const failed = { status: "completed", conclusion: "failure" };
  const started = (options: Parameters<typeof github>[0], author = "maintainer") => {
    const changes = github(options);
    repeatStoppedBuild("o/r", "3", author);
    return changes;
  };
  expect(started({ build: failed })).toEqual([
    ["api", "--method", "POST", "repos/o/r/actions/runs/5/rerun-failed-jobs", "--silent"],
  ]);
  expect(started({ build: failed }, "visitor")).toEqual([]);
  expect(started({ build: failed }, "deleted")).toEqual([]);
  expect(started({ build: failed, pull: { state: "closed" } })).toEqual([]);
  const head = { ref: "dependencies/sources", sha: "a".repeat(40), repo: { full_name: "o/r" } };
  for (const foreign of [
    { ...head, ref: "feature" },
    { ...head, repo: { full_name: "fork/r" } },
    { ...head, repo: null },
  ]) {
    expect(started({ build: failed, pull: { head: foreign } })).toEqual([]);
  }
  // A Build that has not finished reads the comment itself.
  expect(started({ build: { status: "in_progress", conclusion: null } })).toEqual([]);
  expect(started({ build: { status: "completed", conclusion: "success" } })).toEqual([]);
  expect(started({})).toEqual([]);
});

it("starts for the comment that the updater asks for, and lets both callers of the Build read comments", async () => {
  const read = async (name: string) =>
    (await readFile(join(root, ".github/workflows", name + ".yml"), "utf8")).replaceAll("\r\n",
      "\n");
  const prefix = /startsWith\(github\.event\.comment\.body, '(.+?)'\)/.exec(
    await read("accept-license"),
  )![1]!;
  expect(acceptCommand.startsWith(prefix)).toBe(true);
  // The workflow installs no packages, so its script must not import one, not even through another file.
  const files = new Set([join(root, "binaries/sources/license-acceptance.ts")]);
  for (const file of files) {
    for (const [, from] of (await readFile(file, "utf8")).matchAll(
      /^(?:import|\}).* from "(.+)";/gm,
    )) {
      expect(from, file).toMatch(/^(?:node:|\.)/);
      if (from!.startsWith(".")) files.add(join(dirname(file), from!));
    }
  }
  expect(files.size).toBeGreaterThan(1);
  // A called workflow that asks for more than its caller grants does not start at all.
  const permission = "      pull-requests: read";
  expect((await read("build")).split("\n  compare:\n")[1]!.split("\n    steps:\n")[0])
    .toContain(permission);
  expect((await read("release")).split("\n  build:\n")[1]!.split("\n    uses:")[0])
    .toContain(permission);
});
