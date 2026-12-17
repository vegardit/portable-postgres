/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks release discovery, pin rewriting, and packaging revision rules without network access. */
import { fork, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFile,
  glob,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as processTools from "../binaries/process.ts";
import { root } from "../binaries/paths.ts";
import { sources } from "../binaries/sources/sources.ts";
import {
  inspectUpdateBranch,
  publishReviewFiles,
  publishUpdateBranch,
  refreshUpdateBranch,
} from "../binaries/sources/update-branch.ts";
import {
  archiveUrl,
  downloadReleaseDigest,
  newestPostgresqlVersion,
  newestTagVersion,
  nextRevision,
  type PinnedSource,
  tagNames,
  updatePins,
  writeUpdate,
} from "../binaries/sources/update.ts";

it("picks the newest stable tag with the expected prefix", () => {
  const tags = ["v1.9.0", "v1.10.0", "v1.10.0-rc1", "v2.0.0beta", "debian/1.11.0-1", "1.12.0"];
  expect(newestTagVersion(tags, "v")).toBe("1.10.0");
  // TimescaleDB mixes plain release tags with loader tags.
  expect(newestTagVersion(["2.31.2", "loader-2.11.0p1", "2.32.0"], "")).toBe("2.32.0");
  expect(newestTagVersion(["release-1"], "v")).toBeUndefined();
  const opensslTags = [
    "openssl-3.5.10",
    "openssl-3.5.10.1",
    "openssl-3.5.11-beta1",
    "openssl-4.1.0",
  ];
  expect(newestTagVersion(opensslTags, "openssl-", "3.5")).toBe("3.5.10");
});

it("rejects an OpenSSL release whose bytes differ from the published SHA-256", async () => {
  const directory = await mkdtemp(join(tmpdir(), "portable-postgres-openssl-pin-"));
  const url = "https://example.invalid/openssl.tar.gz";
  const source: PinnedSource = {
    id: "openssl",
    version: "3.5.9",
    url,
    sha256: "0".repeat(64),
    upstream: {
      type: "github",
      repository: "openssl/openssl",
      tagPrefix: "openssl-",
      releaseAsset: "openssl-{version}.tar.gz",
      series: "3.5",
    },
  };
  const fetch = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("0".repeat(64) + " *openssl.tar.gz\n"))
    .mockResolvedValueOnce(new Response("different bytes"));
  try {
    await expect(downloadReleaseDigest(directory, source, url, "3.5.10")).rejects.toThrow(
      "integrity check failed",
    );
    expect(fetch.mock.calls.map(([requested]) => requested)).toEqual([url + ".sha256", url]);
  } finally {
    fetch.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

const archiveBytes = "release archive";
const archiveHash = createHash("sha256").update(archiveBytes).digest("hex");

it.each([
  { id: "icu", digest: "sha256:" + archiveHash, error: undefined },
  { id: "zlib", digest: "sha256:" + "0".repeat(64), error: "integrity check failed" },
  { id: "zlib", digest: null, error: "SHA-256" },
  { id: "zlib", digest: "sha512:" + archiveHash, error: "SHA-256" },
])("checks the new $id release asset against its published digest ($digest)",
  async ({ id, digest, error }) => {
    const upstream = {
      type: "github" as const,
      repository: "example/" + id,
      tagPrefix: "release-",
      releaseAsset: id + "-{version}.tar.gz",
    };
    const source = {
      id,
      upstream,
      version: "1.0",
      url: archiveUrl(upstream, "1.0"),
      sha256: archiveHash,
    };
    const url = archiveUrl(upstream, "2.0");
    const release = "https://api.github.com/repos/example/" + id + "/releases/tags/release-2.0";
    const directory = await mkdtemp(join(tmpdir(), "portable-postgres-asset-pin-"));
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({
        assets: [
          { browser_download_url: url + ".asc", digest: "sha256:" + "1".repeat(64) },
          { browser_download_url: url, digest },
        ],
      }))
      .mockResolvedValueOnce(new Response(archiveBytes));
    try {
      const result = downloadReleaseDigest(directory, source, url, "2.0");
      if (error) {
        await expect(result).rejects.toThrow(error);
        await expect(readdir(directory)).resolves.toEqual([]);
      } else {
        await expect(result).resolves.toBe(archiveHash);
      }
      const expectedRequests = error === "SHA-256" ? [release] : [release, url];
      expect(fetch.mock.calls.map(([requested]) => requested)).toEqual(expectedRequests);
    } finally {
      fetch.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

it("refreshes the updater's own pins and reviews at the inspected remote tip", async () => {
  const directory = await mkdtemp(join(tmpdir(), "portable-postgres-update-branch-"));
  const checkout = join(directory, "checkout");
  const remote = join(directory, "remote.git");
  const run = processTools.capture;
  const git = (...args: string[]) => run("git", ["-C", checkout, ...args]).trim();
  const ref = "refs/heads/dependencies/sources";
  let pushResponse: "normal" | "lost" | "failure" = "normal";
  let prBase = "";
  const bot = "updater[bot]";
  let publisher = bot;
  let publishedTip = "";
  let recordedTip: string | undefined;
  const tools = vi.spyOn(processTools, "capture").mockImplementation((command, args, options) => {
    if (command === "gh") {
      if (args.some(arg => arg.startsWith("repos/{owner}/{repo}/activity"))) {
        return JSON.stringify([{
          ref,
          after: recordedTip ?? publishedTip,
          activity_type: "push",
          actor: { type: "Bot", login: publisher },
        }]);
      }
      expect(args).toContain("head=example:dependencies/sources");
      return prBase;
    }
    if (args[2] !== "push") return run(command, args, options);
    if (pushResponse === "failure") throw new Error("push response unavailable");
    const response = run(command, args, options);
    publishedTip = args.at(-1)!.split(":")[0]!;
    if (pushResponse === "lost") throw new Error("push response unavailable");
    return response;
  });
  try {
    run("git", ["init", "--bare", "-q", remote]);
    run("git", ["init", "-q", checkout]);
    git("config", "user.name", "github-actions[bot]");
    git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
    git("config", "commit.gpgsign", "false");
    git("remote", "add", "origin", remote);
    await mkdir(join(checkout, "binaries", "sources"), { recursive: true });
    const pins = join(checkout, "binaries", "sources", "sources.json");
    await writeFile(pins, "base");
    await writeFile(join(checkout, "binaries/sources/revision.json"), "{}");
    await mkdir(join(checkout, "binaries/windows"));
    await writeFile(join(checkout, "binaries/windows/review.json"), "base review");
    git("add", "binaries");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    const pin = async (value: string) => {
      git("checkout", "-q", "--detach", base);
      await mkdir(join(checkout, "binaries", "sources"), { recursive: true });
      await writeFile(pins, value);
      git("add", "--", "binaries/sources/sources.json");
      git("commit", "-qm", "chore: Update pinned sources");
      return git("rev-parse", "HEAD");
    };
    expect(inspectUpdateBranch(checkout, base, bot)).toBe("");
    await writeFile(pins, "first");
    expect(refreshUpdateBranch(checkout, "refs/heads/main", "example", bot)).toBe(true);
    const first = git("rev-parse", "HEAD");
    expect(inspectUpdateBranch(checkout, base, bot)).toBe(first);
    // Even a structurally valid pin commit belongs to its actual publisher.
    publisher = "another-app[bot]";
    expect(inspectUpdateBranch(checkout, base, bot)).toBeUndefined();
    publisher = bot;
    recordedTip = base;
    expect(inspectUpdateBranch(checkout, base, bot)).toBeUndefined();
    recordedTip = undefined;
    const next = await pin("next");
    pushResponse = "failure";
    expect(() => publishUpdateBranch(checkout, first, "HEAD")).toThrow("push response unavailable");
    expect(git("ls-remote", "--heads", "origin", ref).split(/\s/)[0]).toBe(first);
    pushResponse = "lost";
    expect.soft(publishUpdateBranch(checkout, first, "HEAD")).toBe(true);
    pushResponse = "normal";
    expect(inspectUpdateBranch(checkout, base, bot)).toBe(next);
    // The evidence builder amends the single pin commit. A weekly run with the same base and
    // pins must keep that exact commit, or every successful evidence refresh starts another Build.
    const proposal = join(directory, "windows.json");
    await writeFile(proposal, "{}");
    expect(
      publishReviewFiles(checkout, base, next, bot,
        new Map([["binaries/windows/review.json", proposal]])),
    ).toBe(true);
    const reviewed = git("ls-remote", "--heads", "origin", ref).split(/\s/)[0]!;
    expect(inspectUpdateBranch(checkout, base, bot)).toBe(reviewed);
    git("checkout", "-q", "--detach", base);
    await writeFile(pins, "next");
    expect(refreshUpdateBranch(checkout, "refs/heads/main", "example", bot)).toBe(true);
    expect(git("ls-remote", "--heads", "origin", ref).split(/\s/)[0]).toBe(reviewed);
    git("checkout", "-q", "--detach", base);
    await writeFile(join(checkout, "recipe"), "updated");
    git("add", "recipe");
    git("commit", "-qm", "advance main");
    const advanced = git("rev-parse", "HEAD");
    await writeFile(pins, "next");
    expect(refreshUpdateBranch(checkout, "refs/heads/main", "example", bot)).toBe(true);
    const retest = git("rev-parse", "HEAD");
    expect(git("rev-parse", retest + "^")).toBe(advanced);
    expect(git("show", retest + ":binaries/windows/review.json")).toBe("base review");
    // A rewritten base leaves the updater's own commit on a parent that the base no longer contains.
    git("checkout", "-q", "--detach", base);
    await writeFile(join(checkout, "recipe"), "rewritten");
    git("add", "recipe");
    git("commit", "-qm", "advance main");
    const rewritten = git("rev-parse", "HEAD");
    expect(inspectUpdateBranch(checkout, rewritten, bot)).toBe(retest);
    await writeFile(pins, "next");
    expect(refreshUpdateBranch(checkout, "refs/heads/main", "example", bot)).toBe(true);
    expect(git("rev-parse", "HEAD^")).toBe(rewritten);
    await writeFile(join(checkout, "review.json"), "{}");
    git("add", "review.json");
    git("commit", "-qm", "review: approve the updated pins");
    const approved = git("rev-parse", "HEAD");
    git("push", "origin", "HEAD:" + ref);
    publishedTip = approved;
    expect(publishUpdateBranch(checkout, retest, first)).toBe(false);
    expect(inspectUpdateBranch(checkout, advanced, bot)).toBeUndefined();
    expect(git("ls-remote", "--heads", "origin", ref).split(/\s/)[0]).toBe(approved);

    // Dispatch on the updater's own head would make its reviewer commit look merged into the base.
    await writeFile(pins, "yet another update");
    prBase = "maintenance\nmain";
    for (const [baseRef, error] of [
      [ref, /own branch/],
      ["refs/tags/release", /branch ref/],
      ["refs/heads/maintenance", /open pull request.*main/],
    ] as const) {
      expect.soft(() => refreshUpdateBranch(checkout, baseRef, "example", bot)).toThrow(error);
      expect.soft(git("ls-remote", "--heads", "origin", ref).split(/\s/)[0]).toBe(approved);
    }
    prBase = "maintenance";
    await writeFile(pins, "next");
    git("checkout", "-q", "--detach", base);
    expect(refreshUpdateBranch(checkout, "refs/heads/maintenance", "example", bot)).toBe(false);
    expect(git("ls-remote", "--heads", "origin", ref).split(/\s/)[0]).toBe(approved);
  } finally {
    tools.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
  // It starts dozens of Git processes, which takes long on a busy Windows host.
}, 120_000);

it("reads tag names from a tag lookup and refuses any other answer", () => {
  expect(tagNames([{ ref: "refs/tags/v1.2.0", node_id: "x" }, { ref: "refs/tags/v1.3.0" }]))
    .toEqual(["v1.2.0", "v1.3.0"]);
  // GitHub reports a failure as an object; read as a list, it would look like a repository without tags.
  expect(() => tagNames({ message: "Not Found" })).toThrow(
    "Unexpected answer to a GitHub tag lookup",
  );
  expect(() => tagNames([{ name: "v1.2.0" }])).toThrow("Unexpected answer to a GitHub tag lookup");
});

it("stays within the pinned PostgreSQL major", () => {
  const listing = `<a href="v17.9/">v17.9/</a> <a href="v18.6/">v18.6/</a>
    <a href="v18.10/">v18.10/</a> <a href="v19beta1/">v19beta1/</a> <a href="v19.0/">v19.0/</a>`;
  expect(newestPostgresqlVersion(listing, 18)).toBe("18.10");
});

it("derives the same archive URLs that the current pins use", () => {
  for (const source of sources) {
    expect(archiveUrl(source.upstream as PinnedSource["upstream"], source.version), source.id)
      .toBe(source.url);
  }
});

it("a PostgreSQL release restarts the revision, and other changes open the next one once released", () => {
  const base = { revision: 3, postgresqlChanged: false, otherChanged: true };
  expect(nextRevision({ ...base, postgresqlChanged: true, currentReleased: true })).toBe(1);
  expect(nextRevision({ ...base, currentReleased: true })).toBe(4);
  // An unreleased revision collects further updates instead of skipping numbers.
  expect(nextRevision({ ...base, currentReleased: false })).toBe(3);
  expect(nextRevision({ ...base, otherChanged: false, currentReleased: true })).toBe(3);
});

it("refuses an overlapping checkout update and releases the guard after success or failure", async () => {
  const checkout = await mkdtemp(join(tmpdir(), "portable-postgres-pin-lock-"));
  try {
    const binaries = join(checkout, "binaries");
    const sourceRoot = join(root, "binaries");
    await mkdir(join(binaries, "sources"), { recursive: true });
    // Copy the updater and shared modules into the checkout whose pins both processes will update.
    for await (const file of glob(["*.ts", "sources/*.ts"], { cwd: sourceRoot })) {
      await copyFile(join(sourceRoot, file), join(binaries, file));
    }
    await symlink(join(root, "node_modules"), join(checkout, "node_modules"), "junction");
    await writeFile(join(checkout, "package.json"), '{"type":"module"}');
    const pins = join(binaries, "sources/sources.json");
    const revision = join(binaries, "sources/revision.json");
    const pg = { id: "postgresql", version: "18.1", upstream: { type: "postgresql", major: 18 } };
    await writeFile(pins, JSON.stringify([pg]));
    await writeFile(revision, '{"packagingRevision":3}');

    // Pause the owner inside release discovery so the contender starts while the pin snapshot is live.
    const preload = (source: string) => "data:text/javascript," + encodeURIComponent(source);
    const lookup = preload(`
      import { once } from "node:events";
      globalThis.fetch = async url => {
        if (url.endsWith("/pub/source/")) {
          if (process.send) { process.send("lookup"); await once(process, "message"); }
          return new Response('<a href="v18.2/">v18.2/</a>');
        }
        return new Response(url.endsWith(".sha256") ? "${archiveHash}" : "${archiveBytes}");
      };
    `);
    const failLookup = preload('globalThis.fetch = () => { throw Error("unexpected lookup"); };');
    const cli = join(binaries, "sources/update.ts");
    const run = (mock: string) => spawnSync(process.execPath, ["--import", mock, cli], {
      cwd: checkout,
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    });
    const owner = fork(cli, {
      cwd: checkout,
      execArgv: ["--import", lookup],
      silent: true,
      timeout: 20_000,
    });
    const finished = once(owner, "exit");
    try {
      expect((await Promise.race([once(owner, "message"), finished]))[0]).toBe("lookup");
      const contender = run(failLookup);
      expect(contender.status).toBe(1);
      expect(contender.stderr).toContain("Another source update");
      expect(JSON.parse(await readFile(pins, "utf8"))).toEqual([pg]);
      expect(JSON.parse(await readFile(revision, "utf8"))).toEqual({ packagingRevision: 3 });
    } finally {
      if (owner.connected) owner.send("continue");
      await finished;
    }
    expect(owner.exitCode).toBe(0);
    expect(JSON.parse(await readFile(pins, "utf8"))).toMatchObject([{
      version: "18.2",
      sha256: archiveHash,
    }]);
    expect(JSON.parse(await readFile(revision, "utf8"))).toEqual({ packagingRevision: 1 });
    expect(run(failLookup).stderr).toContain("unexpected lookup");
    expect(run(lookup).stdout).toContain("All pinned sources are current");
  } finally {
    await rm(checkout, { recursive: true, force: true });
  }
});

it("an update keeps the line endings of the pin files it rewrites", async () => {
  const directory = await mkdtemp(join(tmpdir(), "portable-postgres-update-"));
  try {
    const paths = {
      sources: join(directory, "sources.json"),
      revision: join(directory, "revision.json"),
    };
    // A Windows checkout has CRLF files, and the formatter expects the platform's line endings.
    await writeFile(paths.sources, "[]\r\n");
    await writeFile(paths.revision, '{\n  "packagingRevision": 1\n}\n');
    await writeUpdate(paths, {
      sources: [{ id: "changed" }] as unknown as PinnedSource[],
      revision: { packagingRevision: 2 },
    });
    await expect(readFile(paths.sources, "utf8")).resolves.toBe(
      '[\r\n  {\r\n    "id": "changed"\r\n  }\r\n]\r\n',
    );
    await expect(readFile(paths.revision, "utf8")).resolves.toBe(
      '{\n  "packagingRevision": 2\n}\n',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("an interrupted update never leaves new pins with the old packaging revision", async () => {
  const directory = await mkdtemp(join(tmpdir(), "portable-postgres-update-"));
  try {
    const paths = {
      sources: join(directory, "sources.json"),
      revision: join(directory, "revision.json"),
    };
    const before: { sources: PinnedSource[]; revision: { packagingRevision: number } } = {
      sources: [],
      revision: { packagingRevision: 3 },
    };
    await writeFile(paths.sources, JSON.stringify(before.sources) + "\n");
    await writeFile(paths.revision, JSON.stringify(before.revision) + "\n");
    const update = {
      // Only the ID matters to the writer, so the fixture leaves out the other pin fields.
      sources: [{ id: "changed" }] as unknown as PinnedSource[],
      revision: { packagingRevision: 4 },
    };
    const read = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, "utf8"));

    // A retry finds current pins and stops, so pins without their revision would never be repaired.
    await mkdir(paths.revision + ".partial");
    await expect(writeUpdate(paths, update)).rejects.toThrow();
    await expect(read(paths.sources)).resolves.toEqual(before.sources);
    await rm(paths.revision + ".partial", { recursive: true });

    // The other way round is safe: the retry finds the same changes and keeps the unreleased revision.
    await mkdir(paths.sources + ".partial");
    await expect(writeUpdate(paths, update)).rejects.toThrow();
    await expect(read(paths.revision)).resolves.toEqual(update.revision);
    expect(
      nextRevision({
        revision: 4,
        postgresqlChanged: false,
        otherChanged: true,
        currentReleased: false,
      }),
    ).toBe(4);
    await rm(paths.sources + ".partial", { recursive: true });
    await writeUpdate(paths, update);
    await expect(read(paths.sources)).resolves.toEqual(update.sources);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("rewrites only the version, URL, and digest of sources with a newer release", async () => {
  const inputs: PinnedSource[] = [
    {
      id: "pgvector",
      version: "0.8.7",
      url: "old",
      sha256: "0".repeat(64),
      upstream: { type: "github", repository: "pgvector/pgvector", tagPrefix: "v" },
      license: "PostgreSQL",
      licenseFile: "LICENSE",
    },
    {
      id: "pgtap",
      version: "1.3.4",
      url: "unchanged",
      sha256: "1".repeat(64),
      upstream: { type: "github", repository: "theory/pgtap", tagPrefix: "v" },
    },
  ];
  const downloaded: string[] = [];
  const result = await updatePins(inputs, {
    newestVersion: upstream =>
      Promise.resolve(
        upstream.type === "github" && upstream.repository === "pgvector/pgvector"
          ? "0.9.0"
          : "1.3.4",
      ),
    digest: (_source, url) => {
      downloaded.push(url);
      return Promise.resolve("2".repeat(64));
    },
  });
  expect(result.changes).toEqual([{ id: "pgvector", from: "0.8.7", to: "0.9.0" }]);
  expect(downloaded).toEqual([
    "https://codeload.github.com/pgvector/pgvector/tar.gz/refs/tags/v0.9.0",
  ]);
  expect(result.sources[0]).toEqual({
    ...inputs[0],
    version: "0.9.0",
    url: "https://codeload.github.com/pgvector/pgvector/tar.gz/refs/tags/v0.9.0",
    sha256: "2".repeat(64),
  });
  expect(result.sources[1]).toBe(inputs[1]);
});
