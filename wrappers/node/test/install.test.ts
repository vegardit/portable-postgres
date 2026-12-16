/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Checks the cache and the installer with small synthetic archives, also with several installers at the same time, and
 * real starts through the packages of a project with the released archive that `PORTABLE_POSTGRES_TEST_ARCHIVE` names.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, readdirSync, utimesSync } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, before, describe, mock, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";
import { maxArchiveSize } from "../src/archive.ts";
import type { TrustedArchive } from "../src/binaries.ts";
import {
  cacheDirectoryProblem,
  CacheEntry,
  cacheLocation,
  type CacheTimings,
  Lock,
  longestWindowsCache,
} from "../src/cache.ts";
import { InstallError } from "../src/errors.ts";
import {
  downloadBan,
  installArchive,
  type InstallHooks,
  installPostgres,
} from "../src/install.ts";
import { hostTarget } from "../src/platform.ts";
import { startPostgres } from "../src/start.ts";
import { type ArchiveServer, serve } from "./archive-server.ts";
import { packInstallation } from "./archives.ts";
import { createProject } from "./consumer.ts";
import { createFixture, type Fixture } from "./fixtures.ts";
import pinnedRelease from "./native-release.json" with { type: "json" };
import { cleanUp, installation as givenInstallation } from "./real-server.ts";

const target = hostTarget();
const posix = process.platform !== "win32";
// Root ignores the permissions that some cases take away.
const unprivileged = posix && process.getuid?.() !== 0;

let fixture: Fixture;
/** Holds the archives and, for each case, a cache directory of its own. */
let parent: string;
let archive: TrustedArchive & { readonly path: string };
let cases = 0;

/** Writes an archive file and describes it as a trusted source would. */
async function trusted(name: string, bytes: Buffer): Promise<typeof archive> {
  const path = join(parent, name);
  await writeFile(path, bytes);
  return {
    target,
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    locate: () => path,
  };
}

before(async () => {
  parent = await realpath(await mkdtemp(join(tmpdir(), "portable-postgres-install-")));
  fixture = await createFixture();
  archive = await trusted("archive", await packInstallation(fixture.root, target));
});
after(async () => {
  await fixture.remove();
  await rm(parent, { recursive: true, force: true, maxRetries: 5 });
});

/** The path of a cache that does not exist yet. */
function newCache(): string {
  return join(parent, `cache-${++cases}`);
}

const quick: CacheTimings = { heartbeat: 20, abandonedAfter: 300, poll: 10 };

async function install(
  cacheDirectory: string,
  from: TrustedArchive = archive,
  { timeout = 30_000, signal, offline, ...hooks }: InstallHooks & {
    timeout?: number;
    signal?: AbortSignal;
    offline?: string;
  } = {},
): Promise<string> {
  const location = { path: cacheDirectory, named: true };
  const opened = await installArchive(from, { location, timeout, offline }, signal, {
    timings: quick,
    ...hooks,
  });
  return opened.installation.root;
}

/** What a cache holds; an entry is complete when its whole content passes the check at its next installation. */
async function contents(
  cache: string,
): Promise<{ installations: string[]; staging: string[]; locks: string[] }> {
  const list = (name: string): Promise<string[]> => readdir(join(cache, name)).catch(() => []);
  return {
    installations: await list("installations"),
    staging: await list("staging"),
    locks: await list("locks"),
  };
}

const entryName = (of: TrustedArchive = archive): string => `${target}-${of.sha256}`;
const installed = (): Awaited<ReturnType<typeof contents>> => ({
  installations: [entryName()],
  staging: [],
  locks: [],
});
const empty = { installations: [], staging: [], locks: [] };

function refusal(pattern: RegExp): (error: unknown) => boolean {
  return error => {
    assert.ok(error instanceof InstallError, String(error));
    assert.match(error.message, pattern);
    return true;
  };
}

test("chooses the cache directory", () => {
  const home = (): string => "/home/me";
  const path = (
    platform: string,
    environment: Record<string, string>,
    option?: string,
  ): string => cacheLocation(option, environment, platform, home).path;
  const variable = { PORTABLE_POSTGRES_CACHE: "/variable", XDG_CACHE_HOME: "/xdg" };
  assert.equal(path("linux", variable, join(parent, "option")), join(parent, "option"));
  assert.match(path("linux", variable), /[\\/]variable$/);
  // An empty variable counts as not set, and the XDG specification ignores a relative path.
  assert.equal(path("linux", { ...variable, PORTABLE_POSTGRES_CACHE: "" }),
    join("/xdg", "portable-postgres"));
  for (const xdg of ["", "cache"]) {
    assert.equal(path("linux", { XDG_CACHE_HOME: xdg }),
      resolve("/home/me", ".cache", "portable-postgres"));
  }
  assert.equal(path("darwin", { XDG_CACHE_HOME: "/xdg" }),
    resolve("/home/me", "Library", "Caches", "portable-postgres"));
  assert.equal(path("win32", { LOCALAPPDATA: "/local" }),
    resolve("/local", "portable-postgres", "cache"));
  assert.equal(path("win32", {}),
    resolve("/home/me", "AppData", "Local", "portable-postgres", "cache"));
  // A relative one counts from the working directory of this moment, like a relative option.
  assert.equal(path("win32", { LOCALAPPDATA: "local" }),
    resolve("local", "portable-postgres", "cache"));
  for (const platform of ["linux", "darwin", "win32"]) {
    const { path: relative } = cacheLocation(undefined, {}, platform, () => "home");
    assert.ok(relative.startsWith(resolve("home")), relative);
  }
  const homeless = (): string => {
    throw new Error("no such user");
  };
  assert.throws(() => cacheLocation(undefined, {}, "linux", homeless),
    refusal(/no home directory.*\n.*PORTABLE_POSTGRES_CACHE/));
  assert.match(cacheLocation("x", {}, "linux", homeless).path, /x$/);
});

test("trusts a cache directory of the user or root that not everybody can write to", () => {
  const facts = (uid: number, mode: number, directory = true) => ({
    uid,
    mode,
    isDirectory: () => directory,
  });
  for (const [uid, mode] of [[1000, 0o700], [1000, 0o775], [0, 0o755], [0, 0o2775]] as const) {
    assert.equal(cacheDirectoryProblem(facts(uid, mode), 1000), undefined);
  }
  assert.match(cacheDirectoryProblem(facts(1001, 0o700), 1000) ?? "", /another account.* 1001$/);
  for (const mode of [0o777, 0o1777, 0o702]) {
    assert.match(cacheDirectoryProblem(facts(1000, mode), 1000) ?? "", /every account can write/);
  }
  assert.match(cacheDirectoryProblem(facts(1000, 0o700, false), 1000) ?? "", /not a directory/);
  // Windows reports neither an owner nor who can write.
  assert.equal(cacheDirectoryProblem(facts(0, 0o777), undefined), undefined);
});

test("forbids downloads by the option, else by the variable, whose typing errors count as yes", () => {
  const variable = (value: string): string | undefined =>
    downloadBan(undefined, { PORTABLE_POSTGRES_OFFLINE: value });
  assert.equal(downloadBan(undefined, {}), undefined);
  for (const off of ["", "0", "false", "FALSE"]) assert.equal(variable(off), undefined, off);
  for (const on of ["1", "true", "no", "off", " "]) {
    assert.match(variable(on) ?? "", /variable PORTABLE_POSTGRES_OFFLINE$/, on);
  }
  assert.equal(downloadBan(false, { PORTABLE_POSTGRES_OFFLINE: "1" }), undefined);
  assert.match(downloadBan(true, {}) ?? "", /option offline$/);
});

describe("the installer", () => {
  test("extracts an archive once, and then needs neither the archive nor a writable cache", async () => {
    const cache = newCache();
    const umask = posix ? process.umask(0o022) : 0;
    let root;
    try {
      root = await install(cache);
    } finally {
      if (posix) process.umask(umask);
    }
    assert.equal(root, join(cache, "installations", entryName()));
    assert.deepEqual(await contents(cache), installed());
    if (posix) {
      // An image build can fill a named cache for another account, so the modes allow others to read it.
      for (const path of [cache, join(cache, "installations"), root, join(root, "bin")]) {
        assert.equal((await stat(path)).mode & 0o777, 0o755, path);
      }
    }
    const locked = unprivileged ? [root, join(cache, "locks"), join(cache, "staging"), cache] : [];
    for (const path of locked) await chmod(path, 0o500);
    try {
      const gone: TrustedArchive = {
        ...archive,
        locate: () => assert.fail("asked for the archive"),
      };
      assert.equal(await install(cache, gone), root);
    } finally {
      for (const path of locked) await chmod(path, 0o755);
    }
    assert.deepEqual(await contents(cache), installed());
  });

  test("refuses an archive that is not the trusted one, and keeps nothing of it", async () => {
    const bytes = await readFile(archive.path);
    const otherDigest = archive.sha256.slice(0, -1) + (archive.sha256.endsWith("0") ? "1" : "0");
    await mkdir(join(parent, "directory"));
    const incompatible = structuredClone(fixture.manifest);
    incompatible["postgresqlVersion"] = "19.1";
    await fixture.writeManifest(incompatible);
    const newer = await trusted("newer", await packInstallation(fixture.root, target));
    await fixture.writeManifest(fixture.manifest);
    const library = join(fixture.root, "lib", "libpq.so.5.18");
    const content = await readFile(library);
    await writeFile(library, "changed");
    const damaged = await trusted("damaged", await packInstallation(fixture.root, target));
    await writeFile(library, content);
    const tooLarge = await trusted("too-large", Buffer.from("x"));
    await truncate(tooLarge.path, maxArchiveSize + 1);
    const otherFormat = await trusted("other",
      await packInstallation(fixture.root, posix ? "windows-x64" : "linux-x64-glibc"));
    const list: Array<[string, TrustedArchive, RegExp]> = [
      [
        "another digest",
        { ...archive, sha256: otherDigest },
        new RegExp(
          `cannot be installed\\.\\n- its SHA-256 is ${archive.sha256}, expected is ${otherDigest}`,
        ),
      ],
      // Refused by its size, so the content, which is no archive, is not even read.
      [
        "another size",
        { ...await trusted("short", Buffer.from("x")), size: 2 },
        /it has 1 bytes, expected are 2/,
      ],
      // Whoever names the size, because the whole file would be in memory.
      ...[undefined, maxArchiveSize + 1].map((size): [string, TrustedArchive, RegExp] => [
        `a file above the limit, expected ${size}`,
        { ...tooLarge, size },
        /it has 268435457 bytes, allowed are at most 268435456/,
      ]),
      ["the other format", otherFormat, /it is a \.\S+ archive, but \S+ needs a \.\S+ archive/],
      ["a missing file", { ...archive, locate: () => join(parent, "missing") }, /ENOENT/],
      ["a directory", { ...archive, locate: () => join(parent, "directory") }, /is not a file/],
      // A trusted digest does not make an archive readable or compatible.
      [
        "a truncated archive",
        await trusted("cut", bytes.subarray(0, -30)),
        /unexpected end of file|no end record/,
      ],
      // From here on, the cache can be the cause too, so the error names it.
      [
        "another PostgreSQL major",
        newer,
        /cannot be installed in the cache .*cache-\d+\.\n- .*PostgreSQL 19\.1 is not supported/,
      ],
      // An entry is checked completely only here: a later start looks at its manifest and programs.
      ["a file that is not as listed", damaged, /libpq\.so\.5\.18 has another SHA-256 than listed/],
    ];
    for (const [what, from, problem] of list) {
      const cache = newCache();
      await assert.rejects(install(cache, from), refusal(problem), what);
      assert.deepEqual(await contents(cache), empty, what);
    }
    // The whole digest names an entry: the one that is there does not answer for a similar digest.
    const cache = newCache();
    await install(cache);
    await assert.rejects(install(cache, { ...archive, sha256: otherDigest }),
      refusal(/expected is/));
    assert.deepEqual(await contents(cache), installed());
  });

  test("installs an archive of the caller's own, for which it needs only the digest", async () => {
    const cacheDirectory = newCache();
    const path = join(parent, "own");
    await cp(archive.path, path);
    const source = { archive: path, sha256: archive.sha256.toUpperCase() };
    const { root } = await installPostgres({ source, cacheDirectory });
    assert.equal(root, join(cacheDirectory, "installations", entryName()));
    await rm(path);
    assert.equal((await installPostgres({ source, cacheDirectory })).root, root);
    const other = { archive: archive.path, sha256: "0".repeat(64) };
    await assert.rejects(installPostgres({ source: other, cacheDirectory }),
      refusal(new RegExp(`its SHA-256 is ${archive.sha256}, expected is 0{64}`)));
    assert.deepEqual(await contents(cacheDirectory), installed());
  });

  test("reports an entry that does not open, and leaves it as it is", async () => {
    const cache = newCache();
    const root = await install(cache);
    const path = join(root, "native-artifact.json");
    const files = fixture.manifest.files.map(file => ({ ...file, path: "etc/x" }));
    for (
      const [manifest, problem] of [
        // So many problems that the message leaves some out, but never what to do.
        [JSON.stringify({ ...fixture.manifest, files }), /\n- and \d+ more$/],
        ["{", /\n- native-artifact\.json is not valid JSON$/],
      ] as const
    ) {
      await writeFile(path, manifest);
      await assert.rejects(install(cache), (error: unknown) => {
        refusal(/cannot be opened\. .* delete this directory.*\n- /)(error);
        assert.match((error as InstallError).message, problem);
        assert.equal((error as InstallError).location, root);
        return true;
      });
      assert.deepEqual(await contents(cache), installed());
      assert.equal(await readFile(path, "utf8"), manifest);
    }
    // As the error says.
    await rm(root, { recursive: true });
    assert.equal(await install(cache), root);
  });

  test("refuses a cache that it cannot or must not use, also for an entry that is there", async () => {
    const file = join(parent, "file");
    await writeFile(file, "");
    for (const path of [file, join(file, "below")]) {
      await assert.rejects(install(path), refusal(/cannot be used\.\n- .*\n- .*cacheDirectory/));
    }
    // Characters that the start would refuse, after the work was done.
    for (const name of posix ? ["a$b", "a:b"] : ["a%b", "a;b"]) {
      const unsafe = join(parent, name);
      await assert.rejects(install(unsafe), refusal(/cannot be used\.\n- its path contains/));
      await assert.rejects(stat(unsafe), /ENOENT/);
    }
    // Also behind a link, whose own path has none of them. A junction needs no special right on Windows.
    const hidden = join(parent, posix ? "c$d" : "c%d");
    await mkdir(hidden, { mode: 0o700 });
    const link = join(parent, "link");
    await symlink(hidden, link, "junction");
    await assert.rejects(install(link), refusal(/cannot be used\.\n- its path contains/));
    assert.deepEqual(await readdir(hidden), []);
    if (!posix) {
      const ofLength = (length: number): string =>
        join(parent, "x".repeat(length - parent.length - 1));
      const longest = ofLength(longestWindowsCache);
      assert.equal(await install(longest), join(longest, "installations", entryName()));
      const tooLong = ofLength(longestWindowsCache + 1);
      await assert.rejects(install(tooLong),
        refusal(/its path has 116 characters; on Windows at most 115 are allowed/));
      await assert.rejects(stat(tooLong), /ENOENT/);
      return;
    }
    // Linux and macOS have no such limit.
    await install(join(parent, "x".repeat(longestWindowsCache)));
    const open = newCache();
    await install(open);
    await chmod(open, 0o777);
    await assert.rejects(install(open), refusal(/every account can write to it/));
    await chmod(open, 0o775);
    await install(open);
    if (!unprivileged) return;
    const readOnly = newCache();
    await mkdir(readOnly, { mode: 0o500 });
    await assert.rejects(install(readOnly), refusal(/cannot be used\.\n- .*EACCES/));
    assert.deepEqual(await readdir(readOnly), []);
  });

  test("stops at an abort or the deadline, and leaves nothing of its own behind", async () => {
    const reason = new Error("enough");
    const isReason = (error: unknown): boolean => error === reason;
    const aborted = newCache();
    const signal = AbortSignal.abort(reason);
    // Counted, because an error of its own would lose against the abort.
    let asked = 0;
    const counted: TrustedArchive = {
      ...archive,
      locate: () => {
        asked++;
        return archive.path;
      },
    };
    await assert.rejects(install(aborted, counted, { signal }), isReason);
    assert.equal(asked, 0);
    await assert.rejects(installPostgres({ cacheDirectory: aborted, signal }), isReason);
    await assert.rejects(
      startPostgres({ install: { cacheDirectory: aborted }, signal }),
      isReason,
    );
    await assert.rejects(stat(aborted), /ENOENT/);

    // During a call, before it creates anything, when it needs no installer, and before its own errors.
    const abortDuring = async (call: (signal: AbortSignal) => Promise<unknown>): Promise<void> => {
      const during = new AbortController();
      const result = call(during.signal);
      during.abort(reason);
      await assert.rejects(result, isReason);
    };
    const early = newCache();
    await abortDuring(during => install(early, counted, { signal: during }));
    assert.equal(asked, 0);
    await assert.rejects(stat(early), /ENOENT/);
    const cached = newCache();
    const root = await install(cached);
    await abortDuring(during => install(cached, archive, { signal: during }));
    await rm(join(root, "native-artifact.json"));
    await abortDuring(during => install(cached, archive, { signal: during }));
    // A cache that cannot be used.
    await abortDuring(during => install(archive.path, archive, { signal: during }));
    // The wrapper's own place in the workspace has no binaries package.
    await abortDuring(during => installPostgres({ signal: during }));

    // While it waits for another installer, whose lock and files stay.
    const waiting = newCache();
    await install(waiting);
    await rm(join(waiting, "installations", entryName()), { recursive: true });
    const lock = join(waiting, "locks", entryName() + "-1.lock");
    await writeFile(lock, JSON.stringify({ pid: process.pid, host: hostname() }));
    await mkdir(join(waiting, "staging", "other"));
    const others = { ...empty, staging: ["other"], locks: [entryName() + "-1.lock"] };
    const patient = { timings: { ...quick, abandonedAfter: 60_000 } };
    // Long enough to reach the lock also on a busy computer.
    await assert.rejects(install(waiting, archive, { ...patient, timeout: 2000 }),
      refusal(new RegExp(
        `did not finish within 2000 ms\\.\\n- it was waiting for .* process ${process.pid} on `,
      )));
    assert.deepEqual(await contents(waiting), others);
    const controller = new AbortController();
    setTimeout(() => controller.abort(reason), 100);
    await assert.rejects(install(waiting, archive, { ...patient, signal: controller.signal }),
      isReason);
    assert.deepEqual(await contents(waiting), others);

    // Right before the rename, when the installation is complete.
    const late = newCache();
    const last = new AbortController();
    await assert.rejects(
      install(late, archive, {
        signal: last.signal,
        beforePublish: () => Promise.resolve(last.abort(reason)),
      }),
      isReason,
    );
    assert.deepEqual(await contents(late), empty);
    // While the cleanup runs, which begins with the lock: after a success the abort counts, and the complete
    // installation stays.
    const cleaning = newCache();
    const done = new AbortController();
    const { mock: release } = mock.method(Lock.prototype, "release", function(this: Lock) {
      release.restore();
      done.abort(reason);
      return this.release();
    });
    await assert.rejects(install(cleaning, archive, { signal: done.signal }), isReason);
    assert.deepEqual(await contents(cleaning), installed());
    // After a step has failed, the caller still learns why.
    const failure = new Error("failed");
    const tooLate = new AbortController();
    await assert.rejects(
      install(late, archive, {
        signal: tooLate.signal,
        beforePublish: () => {
          setImmediate(() => tooLate.abort(reason));
          return Promise.reject(failure);
        },
      }),
      (error: unknown) => error === failure,
    );
    assert.ok(tooLate.signal.aborted);
    assert.deepEqual(await contents(late), empty);
    await assert.rejects(install(late, archive, { timeout: 1 }), refusal(/within 1 ms/));
    assert.deepEqual(await contents(late), empty);
  });

  test("holds a lock only for an entry that is missing, and shows that it is alive", async () => {
    const entry = await CacheEntry.create({ path: newCache(), named: true }, "entry");
    await entry.stage();
    const lock = (): ReturnType<CacheEntry["lock"]> =>
      entry.lock(new AbortController().signal, quick, holder => assert.fail("waits for " + holder));
    const locks = async (): Promise<string[]> => (await contents(entry.cache)).locks;

    const umask = posix ? process.umask(0) : 0;
    let held;
    try {
      held = await lock();
    } finally {
      if (posix) process.umask(umask);
    }
    assert.ok(held !== undefined);
    assert.deepEqual(await locks(), ["entry-1.lock"]);
    const path = join(entry.cache, "locks", "entry-1.lock");
    // Other accounts could otherwise renew a lock that its holder has left, and so hold up every installation.
    if (posix) assert.equal((await stat(path)).mode & 0o777, 0o644);
    const old = new Date("2001-01-01");
    await utimes(path, old, old);
    const deadline = Date.now() + 30_000;
    while ((await stat(path)).mtimeMs === old.getTime()) {
      assert.ok(Date.now() < deadline, "the holder does not renew its lock");
      await delay(10);
    }
    // An entry that is there needs no lock, whoever still holds one.
    await mkdir(entry.path);
    assert.equal(await lock(), undefined);
    await held.release();
    assert.deepEqual(await locks(), []);

    // The entry appears, or the cache fails, between the first look and the second one, when the lock is taken.
    const failure = new Error("no access");
    const seconds: ReadonlyArray<readonly [unknown, () => Promise<boolean>]> = [
      [undefined, () => Promise.resolve(true)],
      [failure, () => Promise.reject(failure)],
    ];
    for (const [result, second] of seconds) {
      const looks = [() => Promise.resolve(false), second];
      entry.exists = () => (looks.shift() ?? assert.fail)();
      assert.equal(await lock().catch((error: unknown) => error), result);
      assert.deepEqual(await locks(), []);
    }
  });

  test("waits as long as another installer renews its lock", async () => {
    const entry = await CacheEntry.create({ path: newCache(), named: true }, "entry");
    await entry.stage();
    const path = join(entry.cache, "locks", "entry-1.lock");
    await writeFile(path, JSON.stringify({ pid: 1, host: "elsewhere" }));
    const reason = new Error("enough");
    const controller = new AbortController();
    const started = performance.now();
    let renewed = 0;
    // Called before each look at the lock's time, so that a pause of this process cannot make the lock look abandoned.
    const waiting = (): void => {
      utimesSync(path, ++renewed, renewed);
      if (performance.now() - started > 3 * quick.abandonedAfter) controller.abort(reason);
    };
    await assert.rejects(entry.lock(controller.signal, quick, waiting),
      (error: unknown) => error === reason);
    assert.deepEqual((await contents(entry.cache)).locks, ["entry-1.lock"]);
  });

  test("goes on without a lock whose holder has gone, whatever its file says", async () => {
    const child = spawn(process.execPath, ["--eval", ""], { stdio: "ignore", windowsHide: true });
    await once(child, "exit");
    const dead = JSON.stringify({ pid: child.pid, host: hostname() });
    const elsewhere = JSON.stringify({ pid: child.pid, host: "elsewhere" });
    const old = new Date("2001-01-01");
    const list: Array<[string, string[], boolean]> = [
      ["one that has ended", [dead], true],
      ["two that have ended", [dead, dead], true],
      // As in a container that was started again, where this process has the ID of the one that left the lock.
      ["one before this process", [JSON.stringify({ pid: process.pid, host: hostname() })], true],
      // Nobody can look at a process of another computer, so only a wait tells, also when a process with the same ID
      // has ended here. Several such locks take no longer than one, or the deadline would end the call.
      ["one on another computer", [elsewhere], false],
      ["many on another computer", Array.from({ length: 100 }, () => elsewhere), false],
      ["one that ended before it wrote", [""], false],
      ["one with another content", ['{"pid":-1,"host":1}'], false],
    ];
    for (const [what, holders, atOnce] of list) {
      const cache = newCache();
      // With a mode, because the installer refuses a cache that a umask of 000 leaves writable for everybody.
      await mkdir(join(cache, "locks"), { recursive: true, mode: 0o700 });
      for (const [index, holder] of holders.entries()) {
        const path = join(cache, "locks", `${entryName()}-${index + 1}.lock`);
        await writeFile(path, holder);
        await utimes(path, old, old);
      }
      // With a limit that the case would not survive, the process that has ended must be what counts.
      const abandonedAfter = atOnce ? 60_000 : 300;
      const started = performance.now();
      await install(cache, archive, { timings: { ...quick, abandonedAfter }, timeout: 20_000 });
      if (!atOnce) assert.ok(performance.now() - started >= abandonedAfter, what);
      assert.deepEqual(await contents(cache), installed(), what);
    }
  });

  test("keeps the first entry when two installers reach the end", async () => {
    // The first one shows no sign of life, so that the second one goes on; then either of them is faster.
    for (const firstWins of [true, false]) {
      const cache = newCache();
      const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
      const arrived = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
      const installer = (index: 0 | 1, timings: Partial<CacheTimings>): Promise<string> =>
        install(cache, archive, {
          timings: { ...quick, ...timings },
          beforePublish: () => {
            arrived[index].resolve();
            return gates[index].promise;
          },
        });
      const first = installer(0, { heartbeat: 60_000 });
      await arrived[0].promise;
      const second = installer(1, {});
      await arrived[1].promise;
      assert.equal((await contents(cache)).locks.length, 2);
      const [winner, loser] = firstWins ? [0, 1] as const : [1, 0] as const;
      const runs = [first, second] as const;
      gates[winner].resolve();
      const root = await runs[winner];
      const { ino } = await stat(root, { bigint: true });
      gates[loser].resolve();
      assert.equal(await runs[loser], root);
      assert.equal((await stat(root, { bigint: true })).ino, ino);
      assert.deepEqual(await contents(cache), installed());
    }
    // Both renames at the same moment.
    const cache = newCache();
    const gate = Promise.withResolvers<void>();
    let waiting = 0;
    const beforePublish = (): Promise<void> => {
      if (++waiting === 2) gate.resolve();
      return gate.promise;
    };
    const timings = { ...quick, heartbeat: 60_000 };
    const roots = await Promise.all([
      install(cache, archive, { timings, beforePublish }),
      install(cache, archive, { timings, beforePublish }),
    ]);
    assert.equal(roots[0], roots[1]);
    assert.deepEqual(await contents(cache), installed());
  });

  describe("with a download", () => {
    let bytes: Buffer;
    before(async () => {
      bytes = await readFile(archive.path);
    });
    const at = ({ url }: ArchiveServer): TrustedArchive => ({
      ...archive,
      locate: () => new URL(url),
    });

    test("installs the same entry as from a file, and needs no server for it afterwards", async () => {
      const cache = newCache();
      const source = { url: "", sha256: archive.sha256 };
      {
        await using server = await serve(response => response.end(bytes));
        source.url = server.url;
        const { root } = await installPostgres({ source, cacheDirectory: cache, offline: false });
        assert.equal(root, join(cache, "installations", entryName()));
        assert.equal(server.requests(), 1);
      }
      const { root } = await installPostgres({ source, cacheDirectory: cache, offline: true });
      assert.equal(await install(cache), root);
      assert.deepEqual(await contents(cache), installed());
    });

    test("refuses another archive, without showing more of the address than needed", async () => {
      await using server = await serve(response => response.end("x".repeat(bytes.length)));
      const cache = newCache();
      await assert.rejects(install(cache, at(server)), (error: unknown) => {
        refusal(/its SHA-256 is [0-9a-f]{64}, expected is [0-9a-f]{64}$/)(error);
        assert.match(String(error), /The archive http:\S+\/\.\.\.\/archive cannot be installed/);
        assert.doesNotMatch(inspect(error, { depth: 10, showHidden: true }), /hidden-/);
        return true;
      });
      assert.equal(server.requests(), 1);
      assert.deepEqual(await contents(cache), empty);
    });

    test("asks no server when downloads are forbidden, and creates nothing", async () => {
      await using server = await serve(response => response.end(bytes));
      const cacheDirectory = newCache();
      const source = { url: server.url, sha256: archive.sha256 };
      await assert.rejects(installPostgres({ source, cacheDirectory, offline: true }),
        refusal(
          /because the option offline forbids it\.\n- .*not in the cache .*\n- .*beforehand/,
        ));
      process.env["PORTABLE_POSTGRES_OFFLINE"] = "1";
      try {
        await assert.rejects(installPostgres({ source, cacheDirectory }),
          refusal(/because the variable PORTABLE_POSTGRES_OFFLINE forbids it/));
        await assert.rejects(stat(cacheDirectory), /ENOENT/);
        assert.equal(server.requests(), 0);
        // A file is no download.
        const file = { archive: archive.path, sha256: archive.sha256 };
        await installPostgres({ source: file, cacheDirectory });
      } finally {
        delete process.env["PORTABLE_POSTGRES_OFFLINE"];
      }
    });

    // Allow a busy host time to reach the server, but fail before the installer's own deadline.
    const waitOptions = { interval: 5, timeout: 10_000 };
    const waitForRequest = (context: TestContext, server: ArchiveServer, count: number) =>
      context.waitFor(() => assert.equal(server.requests(), count), waitOptions);

    test("stops at an abort or the deadline, and leaves nothing behind", async context => {
      const reason = new Error("enough");
      await using server = await serve(response => {
        response.writeHead(200, { "content-length": bytes.length });
        response.write("x");
      });
      const source = { url: server.url, sha256: archive.sha256 };
      const calls = [
        (cacheDirectory: string, signal: AbortSignal) =>
          installPostgres({ source, cacheDirectory, signal }),
        // Root may install, but not start.
        ...process.getuid?.() === 0 ? [] : [
          (cacheDirectory: string, signal: AbortSignal) =>
            startPostgres({ install: { source, cacheDirectory }, signal }),
        ],
      ];
      for (const [index, call] of calls.entries()) {
        const cache = newCache();
        const controller = new AbortController();
        const result = call(cache, controller.signal);
        try {
          await Promise.race([result, waitForRequest(context, server, index + 1)]);
        } finally {
          controller.abort(reason);
          await assert.rejects(result, (error: unknown) => error === reason);
        }
        assert.deepEqual(await contents(cache), empty);
      }
      const cache = newCache();
      await assert.rejects(install(cache, at(server), { timeout: 2000 }),
        refusal(/within 2000 ms\.\n- it was downloading the archive http:\S+\/\.\.\.\/archive$/));
      assert.deepEqual(await contents(cache), empty);
    });

    test("downloads once for several installers, also when that takes long", async () => {
      // Longer than a lock without a sign of life counts.
      const timings = { ...quick, abandonedAfter: 1000 };
      await using server = await serve(response => {
        setTimeout(() => response.end(bytes), 2 * timings.abandonedAfter);
      });
      const cache = newCache();
      const roots = await Promise.all(
        Array.from({ length: 4 }, () => install(cache, at(server), { timings })),
      );
      assert.deepEqual(new Set(roots), new Set([join(cache, "installations", entryName())]));
      assert.equal(server.requests(), 1);
      assert.deepEqual(await contents(cache), installed());
    });

    test("lets another installer download when the first one is aborted", async context => {
      await using server = await serve((response, count) => {
        if (count > 1) response.end(bytes);
      });
      const cache = newCache();
      const reason = new Error("enough");
      const controller = new AbortController();
      const other = new AbortController();
      const first = install(cache, at(server), { signal: controller.signal });
      let second: Promise<string> | undefined;
      try {
        await Promise.race([first, waitForRequest(context, server, 1)]);
        second = install(cache, at(server), { signal: other.signal });
        // Both installers must be active before the first releases its lock.
        const earlyResult = await Promise.race([
          first,
          second,
          // NOTE: On Node 26.13 an async check still running at timeout can restart polling.
          context.waitFor(() => assert.equal(readdirSync(join(cache, "staging")).length, 2),
            waitOptions),
        ]);
        assert.equal(earlyResult, undefined, "an installer finished before the abort");
        controller.abort(reason);
        await assert.rejects(first, (error: unknown) => error === reason);
        assert.equal(await second, join(cache, "installations", entryName()));
      } finally {
        // A failed wait must not leave an installer running after the server closes.
        controller.abort();
        other.abort();
        await Promise.allSettled([first, second]);
      }
      assert.equal(server.requests(), 2);
      assert.deepEqual(await contents(cache), installed());
    });
  });

  test("lets one of several processes do the work, also after others were killed", async () => {
    const start = (cache: string, ...extra: string[]) => {
      const child = spawn(process.execPath, [
        join(import.meta.dirname, "installer.ts"),
        archive.path,
        archive.sha256,
        String(archive.size),
        cache,
        ...extra,
      ], {
        stdio: ["ignore", "pipe", "inherit"],
        // Below the 30 s after which a silent lock counts as abandoned, so that dead holders must be noticed, and below
        // the installer's own deadline of 60 s, so that its timer fails the case when it is left over.
        timeout: 25_000,
        windowsHide: true,
      });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (text: string) => {
        output += text;
      });
      const result = once(child, "close").then(([code]) => ({ code: code as number, output }));
      return { child, result, output: () => output };
    };
    for (const killed of [0, 1, 2]) {
      const cache = newCache();
      for (let index = 0; index < killed; index++) {
        const { child, result, output } = start(cache, "hang");
        const deadline = Date.now() + 30_000;
        while (output() === "") {
          assert.ok(Date.now() < deadline && child.exitCode === null,
            "the installer did not start");
          await delay(20);
        }
        child.kill("SIGKILL");
        await result;
      }
      const abandoned = await contents(cache);
      assert.deepEqual([abandoned.staging.length, abandoned.locks.length], [killed, killed]);
      const results = await Promise.all(Array.from({ length: 4 }, () => start(cache).result));
      for (const { code, output } of results) {
        assert.equal(output.trim().split("\n").at(-1), join(cache, "installations", entryName()));
        assert.equal(code, 0);
      }
      assert.equal(results.filter(({ output }) => output.startsWith("extracted\n")).length, 1);
      const left = await contents(cache);
      assert.deepEqual([left.installations, left.locks], [[entryName()], []]);
      // What the killed ones left stays, because nothing proves that nobody uses it.
      assert.deepEqual(left.staging.toSorted(), abandoned.staging.toSorted());
    }
    // The process also ends on its own after a failure: no timer is left over.
    const { result } = start(join(parent, "archive", "below"));
    assert.equal((await result).code, 1);
  });
});

test("on Windows, the longest cache path leaves room for every file of a release", {
  skip: posix
    ? "Windows only"
    : givenInstallation === undefined && "PORTABLE_POSTGRES_TEST_INSTALLATION is not set",
}, async () => {
  const manifest = JSON.parse(
    await readFile(join(givenInstallation ?? "", "native-artifact.json"), "utf8"),
  ) as { files: Array<{ path: string }> };
  // PostgreSQL never opens the notices.
  const paths = manifest.files.map(({ path }) => path).filter(path => !path.startsWith("notices/"));
  assert.ok(paths.length > 0);
  const root = join("x".repeat(longestWindowsCache), "installations", entryName());
  const tooLong = paths.filter(path => join(root, path).length >= 260);
  assert.deepEqual(tooLong, [], "lower the limit longestWindowsCache in src/cache.ts");
});

const given = process.env["PORTABLE_POSTGRES_TEST_ARCHIVE"];

describe("a released archive in the packages of a project", {
  skip: given === undefined
    ? "PORTABLE_POSTGRES_TEST_ARCHIVE is not set"
    : process.getuid?.() === 0
      ? "PostgreSQL refuses to run as root"
      : false,
}, () => {
  test("starts cold, then supervised from the cache, then without the platform package", {
    timeout: 10 * 60_000,
  }, async () => {
    await using server = await serve(response => {
      createReadStream(given ?? "").pipe(response);
    });
    const project = await createProject({
      path: given,
      ...pinnedRelease.archives[target],
      url: server.url,
    });
    try {
      const cache = join(project.directory, "cache");
      const start = async (
        supervise: boolean,
        directory = cache,
        source = "package",
      ): Promise<string> => {
        const { code, stdout, output } = await project.run(
          `
            import { startPostgres } from "@vegardit/portable-postgres";
            // The strictest umask in use: the installation is then private, and must still run.
            process.umask(0o077);
            const server = await startPostgres({
              install: { source: "${source}" },
              supervise: ${String(supervise)},
              directory: ".",
            });
            console.log(server.installation.root);
            await server.stop();
          `,
          { PORTABLE_POSTGRES_CACHE: directory },
        );
        assert.equal(code, 0, output);
        return stdout.trim();
      };
      const root = await start(false);
      assert.equal(root,
        join(cache, "installations", `${target}-${pinnedRelease.archives[target].sha256}`));
      if (posix) assert.equal((await stat(root)).mode & 0o777, 0o700);
      const { mtimeMs } = await stat(root);
      assert.equal(await start(true), root);
      // The start passes its signal on to the installer, which then stops early and leaves nothing.
      const aborted = await project.run(`
        import { readdir } from "node:fs/promises";
        import { setTimeout as delay } from "node:timers/promises";
        import { startPostgres } from "@vegardit/portable-postgres";
        const controller = new AbortController();
        let settled = false;
        const result = startPostgres({
          install: { cacheDirectory: "aborted" },
          directory: ".",
          signal: controller.signal,
        }).then(server => server.stop(), error => error.message).finally(() => { settled = true; });
        while (!settled && (await readdir("aborted/staging").catch(() => [])).length === 0) await delay(5);
        controller.abort(new Error("enough"));
        console.log(await result);
      `);
      // The process ends on its own, so nothing is left that keeps it alive.
      assert.equal(aborted.code, 0, aborted.output);
      assert.equal(aborted.stdout.trim(), "enough", aborted.output);
      assert.deepEqual(await contents(join(project.directory, "aborted")), empty);
      await rm(project.platformPackage, { recursive: true });
      assert.equal(await start(false), root);
      assert.equal((await stat(root)).mtimeMs, mtimeMs);
      assert.equal(server.requests(), 0);
      const downloaded = await start(false, join(project.directory, "downloaded"), "download");
      assert.equal(basename(downloaded), basename(root));
      assert.equal(server.requests(), 1);
      // The other tests' installation can be in a cache that another account has filled and this one can only read, as
      // in CI's musl containers, where root has filled it.
      const other = resolve(process.env["PORTABLE_POSTGRES_TEST_INSTALLATION"] ?? root);
      const sameRelease = basename(other) === basename(root);
      if (!sameRelease || basename(dirname(other)) !== "installations") return;
      assert.equal(await start(false, dirname(dirname(other))), other);
    } finally {
      await cleanUp(project.directory);
    }
  });
});
