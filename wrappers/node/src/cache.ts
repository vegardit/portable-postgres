/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The cache of extracted installations, which any number of processes may use at the same time:
 *
 * - `installations/<target>-<SHA-256 of the archive>/`: the entries. An entry appears complete, by a rename, and the
 *   wrapper never changes, moves or deletes it afterwards, because servers may run from it.
 * - `staging/<entry>-<random>/`: where each installer builds an entry, in a directory of its own.
 * - `locks/<entry>-<number>.lock`: keep several installers from doing the same work. An entry's correctness does not
 *   depend on them: when two install at once, one rename succeeds, and the other installer uses that entry.
 */
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { InstallError } from "./errors.ts";
import { executableMode, fileMode } from "./extract.ts";
import { installationPathProblem } from "./installation.ts";
import { describeError, isRecord } from "./util.ts";

const windows = process.platform === "win32";

/** How to choose another cache, for the errors about the one in use. */
const otherCache = "set the install option cacheDirectory or the variable PORTABLE_POSTGRES_CACHE "
  + "to another directory";

/** Where the cache is, before anything has looked at it. */
export interface CacheLocation {
  readonly path: string;
  /** The caller named it, so it may be meant for other accounts too; the default one is only the user's. */
  readonly named: boolean;
}

/**
 * The cache directory: the option, else `PORTABLE_POSTGRES_CACHE`, else the platform's place for a user's caches. Always
 * an absolute path, because the caller can change its working directory before the cache is used.
 */
export function cacheLocation(
  option: string | undefined,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
  home: () => string = homedir,
): CacheLocation {
  const set = (name: string): string | undefined => environment[name] || undefined;
  const named = option ?? set("PORTABLE_POSTGRES_CACHE");
  if (named !== undefined) return { path: resolve(named), named: true };
  const local = set("LOCALAPPDATA");
  const xdg = set("XDG_CACHE_HOME");
  if (platform === "win32" && local !== undefined) {
    return { path: resolve(local, "portable-postgres", "cache"), named: false };
  }
  // The XDG specification says to ignore a relative path.
  if (platform !== "win32" && platform !== "darwin" && xdg !== undefined && isAbsolute(xdg)) {
    return { path: join(xdg, "portable-postgres"), named: false };
  }
  let directory;
  try {
    directory = home();
  } catch (error) {
    // A user ID without an account, as containers can have, and no HOME.
    throw new InstallError("There is no home directory for the default cache.", {
      location: "",
      problems: [otherCache],
    }, { cause: error });
  }
  const path = platform === "win32"
    ? resolve(directory, "AppData", "Local", "portable-postgres", "cache")
    : platform === "darwin"
      ? resolve(directory, "Library", "Caches", "portable-postgres")
      : resolve(directory, ".cache", "portable-postgres");
  return { path, named: false };
}

/** What the checks of an existing cache directory need to know about it. */
type DirectoryFacts = Pick<Stats, "uid" | "mode" | "isDirectory">;

/**
 * Returns why a cache directory must not be used. The names of its entries are predictable, so another account that can
 * write to it could put an entry there first, whose programs every later start would run. The check finds the common
 * mistakes on Linux and macOS: a directory of another user, or one that everybody can write to. Members of the
 * directory's group are trusted, because private user groups and container images rely on group permissions. `user` is
 * `undefined` on Windows, where the modes say nothing.
 */
export function cacheDirectoryProblem(
  facts: DirectoryFacts,
  user: number | undefined,
): string | undefined {
  if (!facts.isDirectory()) return "it is not a directory";
  if (user === undefined) return undefined;
  if (facts.uid !== user && facts.uid !== 0) {
    return `it belongs to another account, with the user ID ${facts.uid}`;
  }
  return (facts.mode & 0o002) === 0 ? undefined : "every account can write to it";
}

/** Timings that only tests change. */
export interface CacheTimings {
  /** How often the holder of a lock shows that it is alive. */
  readonly heartbeat: number;
  /** How long a lock may stay unchanged before another installer goes on without it. */
  readonly abandonedAfter: number;
  /** How often a waiting installer looks again. */
  readonly poll: number;
}

export const defaultTimings: CacheTimings = { heartbeat: 5000, abandonedAfter: 30_000, poll: 200 };

/**
 * The longest path of a cache on Windows, where PostgreSQL's programs cannot open paths of 260 characters or more. Below
 * the cache come the entry's 91 characters and the files of the release, of which a test finds the longest. A lower
 * limit, as a reserve for longer names in later releases, would refuse paths that work today.
 */
export const longestWindowsCache = 115;

/** A cache directory that passed the checks, and the place of one entry in it. */
export class CacheEntry {
  /** The resolved cache directory. */
  readonly cache: string;
  /** Where the installation is, or will be. */
  readonly path: string;
  readonly #name: string;

  private constructor(cache: string, name: string) {
    this.cache = cache;
    this.#name = name;
    this.path = join(cache, "installations", name);
  }

  /**
   * Opens the cache without writing to it, so that a read-only one works. Resolves to `undefined` when the directory
   * does not exist, and rejects with `InstallError` when it must not be used.
   */
  static async open(location: CacheLocation, name: string): Promise<CacheEntry | undefined> {
    await checkPath(location.path);
    let cache;
    let facts;
    try {
      cache = await realpath(location.path);
      facts = await lstat(cache);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw unusable(location.path, describeError(error), error);
    }
    const problem = cacheDirectoryProblem(facts, process.getuid?.());
    if (problem !== undefined) throw unusable(cache, problem);
    // Behind a link, the path can be longer, or have characters that the link's own path does not have.
    await checkPath(cache);
    return new CacheEntry(cache, name);
  }

  /** Creates what is missing of the cache, then opens it. */
  static async create(location: CacheLocation, name: string): Promise<CacheEntry> {
    try {
      // The default cache is the user's alone. A cache that the caller named can be one that root fills in an image for
      // another account. The umask applies to both.
      await mkdir(location.path, {
        recursive: true,
        mode: location.named ? executableMode : 0o700,
      });
    } catch (error) {
      throw unusable(location.path, describeError(error), error);
    }
    const entry = await CacheEntry.open(location, name);
    if (entry === undefined) throw unusable(location.path, "it disappeared");
    return entry;
  }

  /** Whether the entry is there. It appears complete, so a look at its name is enough. */
  async exists(): Promise<boolean> {
    try {
      await lstat(this.path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw unusable(this.cache, describeError(error), error);
    }
  }

  /** Creates the directories of the cache and a new staging directory, and returns its path. */
  async stage(): Promise<string> {
    const path = join(this.cache, "staging", `${this.#name}-${randomBytes(6).toString("hex")}`);
    try {
      for (const directory of ["installations", "staging", "locks"]) {
        await mkdir(join(this.cache, directory), { recursive: true, mode: executableMode });
      }
      // Not with mkdtemp, whose mode 0700 the installation would keep, so that no other account could use it.
      await mkdir(path, { mode: executableMode });
    } catch (error) {
      throw unusable(this.cache, describeError(error), error);
    }
    return path;
  }

  /**
   * Waits for the right to install the entry. Resolves to `undefined` when the entry has appeared instead. A lock whose
   * holder has gone stays where it is, and the next number is tried: an installer that removed another one's lock could
   * remove the one of a third, which had replaced it in the meantime. `waiting` learns whom the call waits for.
   */
  async lock(
    signal: AbortSignal,
    timings: CacheTimings,
    waiting: (holder: string) => void,
  ): Promise<Lock | undefined> {
    const pathOf = (number: number): string =>
      join(this.cache, "locks", `${this.#name}-${number}.lock`);
    // The times of the locks that are there already. The wait for each of them counts from this moment, so that the
    // locks of several killed installers take no longer than one.
    const times: number[] = [];
    for (;;) {
      const time = await lockTime(pathOf(times.length + 1));
      if (time === undefined) break;
      times.push(time);
    }
    const began = performance.now();
    for (let number = 1;; number++) {
      const path = pathOf(number);
      let changed = times[number - 1];
      let unchangedSince = changed === undefined ? performance.now() : began;
      for (;;) {
        signal.throwIfAborted();
        if (await this.exists()) return undefined;
        if (await this.#createLock(path)) {
          const lock = new Lock(path, timings.heartbeat);
          let needed = false;
          try {
            // The entry may have appeared since the last look, when its installer also removed the locks.
            needed = !await this.exists();
          } finally {
            // Also after a failed look: the caller has no lock to release, and its sign of life would never end.
            if (!needed) await lock.release();
          }
          return needed ? lock : undefined;
        }
        const holder = await readHolder(path);
        waiting(holder === undefined ? path : `process ${holder.pid} on ${holder.host}`);
        const time = await lockTime(path);
        if (holder !== undefined && hasEnded(holder, time)) break;
        // Compared with this process's own clock: the file's time can come from another computer.
        if (time !== changed) {
          changed = time;
          unchangedSince = performance.now();
        } else if (performance.now() - unchangedSince >= timings.abandonedAfter) {
          break;
        }
        await pause(timings.poll, signal);
      }
    }
  }

  /** Creates a lock file, or returns `false` when its name is taken. */
  async #createLock(path: string): Promise<boolean> {
    try {
      const holder: Holder = { pid: process.pid, host: hostname() };
      // With a mode, because whoever can write to a lock can keep it looking alive.
      await writeFile(path, JSON.stringify(holder), { flag: "wx", mode: fileMode });
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      // Windows reports a file that is being deleted as one that cannot be opened. A cache that this process cannot
      // write to was refused before, when the staging directory was created.
      if (code === "EEXIST" || (windows && transientCodes.has(code))) return false;
      throw unusable(this.cache, describeError(error), error);
    }
  }

  /**
   * Moves a complete staging directory to the entry's place. When another installer was faster, its entry stays. Once
   * the entry is there, nobody needs its locks any more, whoever holds them.
   */
  async publish(staging: string, signal: AbortSignal): Promise<void> {
    const giveUp = performance.now() + renamePatience;
    for (;;) {
      signal.throwIfAborted();
      try {
        await rename(staging, this.path);
        break;
      } catch (error) {
        // Windows reports a name that is taken like a file in the directory that another program holds.
        if (await this.exists()) return;
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (!windows || !transientCodes.has(code) || performance.now() > giveUp) {
          throw unusable(this.cache, describeError(error), error);
        }
        await pause(100, signal);
      }
    }
    const locks = join(this.cache, "locks");
    for (const file of await readdir(locks).catch(() => [])) {
      if (file.startsWith(this.#name + "-")) {
        await rm(join(locks, file), { force: true }).catch(() => {});
      }
    }
  }
}

/** How long a rename is tried again on Windows, where a virus scanner can hold a file that was just written. */
const renamePatience = 10_000;

/** What Windows reports for a name whose file or directory another program holds or is deleting. */
const transientCodes: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY"]);

/** A lock that this process holds; its file's time shows the others that the holder is alive. */
export class Lock {
  readonly #path: string;
  readonly #timer: NodeJS.Timeout;

  constructor(path: string, heartbeat: number) {
    this.#path = path;
    this.#timer = setInterval(() => {
      const now = new Date();
      // A lock that has gone belongs to an entry that has appeared, and the rename will find it.
      utimes(path, now, now).catch(() => {});
    }, heartbeat);
  }

  async release(): Promise<void> {
    clearInterval(this.#timer);
    await rm(this.#path, { force: true }).catch(() => {});
  }
}

/** When a lock was last renewed, or `undefined` when it has gone. */
function lockTime(path: string): Promise<number | undefined> {
  return stat(path).then(facts => facts.mtimeMs, () => undefined);
}

interface Holder {
  readonly pid: number;
  readonly host: string;
}

/** Who holds a lock, or `undefined` when its file cannot be read, has gone, or was never written completely. */
async function readHolder(path: string): Promise<Holder | undefined> {
  try {
    const holder: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isRecord(holder)) return undefined;
    const { pid, host } = holder;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 && typeof host === "string"
      ? { pid, host }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a lock's holder has ended, as far as this computer can tell. Containers can have one host name and different
 * processes, so the answer can be wrong, which costs a second extraction. `time` is when the lock was last renewed.
 */
function hasEnded({ pid, host }: Holder, time: number | undefined): boolean {
  if (host !== hostname()) return false;
  // In a container that was started again, this process has the ID of the one that was killed, whose lock is older than
  // this process. A younger lock belongs to another call here, maybe in another thread. A random mark in the lock could
  // not tell that, because each thread loads this module, and would make the mark, for itself.
  if (pid === process.pid) return time !== undefined && time < Date.now() - process.uptime() * 1000;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // EPERM comes from a process of another account.
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Waits, and rejects with the signal's reason when it is aborted. */
async function pause(milliseconds: number, signal: AbortSignal): Promise<void> {
  await delay(milliseconds, undefined, { signal }).catch(() => {});
  signal.throwIfAborted();
}

/** Refuses a path from which PostgreSQL could not run, which the start would otherwise find only after the install. */
async function checkPath(path: string): Promise<void> {
  const problem = windows && path.length > longestWindowsCache
    ? `has ${path.length} characters; on Windows at most ${longestWindowsCache} are allowed, so that PostgreSQL can open the files below it`
    : await installationPathProblem(path);
  if (problem !== undefined) throw unusable(path, "its path " + problem);
}

function unusable(path: string, problem: string, cause?: unknown): InstallError {
  return new InstallError(
    `The cache directory ${path} cannot be used.`,
    { location: path, problems: [problem, otherCache] },
    cause === undefined ? undefined : { cause },
  );
}
