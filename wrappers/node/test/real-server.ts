/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** What the test files that start real servers share: the installation, a time limit, and ways to reach a server. */
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test as nodeTest, type TestFn, type TestOptions } from "node:test";
import { childEnvironment, run } from "../src/child.ts";
import type { PostgresInstance } from "../src/instance.ts";
import { openInstallation } from "../src/installation.ts";
import { readPostmasterFile } from "../src/server.ts";

const windows = process.platform === "win32";

const given = process.env["PORTABLE_POSTGRES_TEST_INSTALLATION"];
/** Resolved here: some cases run the wrapper in a Node process with another working directory. */
export const installation = given === undefined ? undefined : resolve(given);
export const skip = installation === undefined
  ? "PORTABLE_POSTGRES_TEST_INSTALLATION is not set"
  : process.getuid?.() === 0
    ? "PostgreSQL refuses to run as root"
    : false;

/**
 * A case with a time limit far above its usual duration on a slow runner, so that a hang fails the case instead of
 * blocking the run. The test script's `--test-force-exit` then ends the process that a hung server keeps alive.
 */
export function test(name: string, ...rest: [TestFn] | [TestOptions, TestFn]): void {
  const [options, fn] = rest.length === 1 ? [{}, rest[0]] : rest;
  void nodeTest(name, { timeout: 10 * 60_000, ...options }, fn);
}

/**
 * Runs SQL through the installation's psql with nothing but a handle's client environment, or a printed one, and the
 * variables of `changes`.
 */
export async function query(
  instance: Pick<PostgresInstance, "installation" | "clientEnvironment">,
  sql: string,
  database?: string,
  changes: Readonly<Record<string, string>> = {},
): Promise<string> {
  const psql = instance.installation.executables.psql;
  const result = await run(psql, [
    "--no-psqlrc",
    "--no-align",
    "--tuples-only",
    "--set=ON_ERROR_STOP=1",
  ], {
    environment: {
      PATH: dirname(psql),
      LC_ALL: "C",
      ...instance.clientEnvironment(database),
      ...changes,
    },
    input: sql,
    timeout: 30_000,
  });
  assert.equal(result.code, 0, result.output);
  return result.stdout.trim();
}

/** Repeats a query until it returns `expected`, for a state that another session or a background worker reaches. */
export async function waitForResult(
  instance: Pick<PostgresInstance, "installation" | "clientEnvironment">,
  sql: string,
  expected: string,
): Promise<void> {
  const deadline = Date.now() + 30_000;
  let result = await query(instance, sql);
  while (result !== expected) {
    assert.ok(Date.now() < deadline, `${sql} returned ${JSON.stringify(result)} for 30 s`);
    await delay(50);
    result = await query(instance, sql);
  }
}

/**
 * A new parent directory for one test, so that the test can check what is left in it. Resolved, because macOS keeps
 * the temporary directory behind a symlink and the wrapper reports resolved paths.
 */
export async function parentDirectory(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "portable-postgres-test-")));
}

/**
 * An immediate shutdown of the server in the instance directory, which its handle did not ask for. Unlike SIGKILL, it
 * removes the server's System V shared memory, which a killed server leaves behind in the kernel. On Windows,
 * process.kill would write a crash dump for SIGQUIT, so pg_ctl sends it.
 */
export async function shutDownImmediately(directory: string): Promise<void> {
  if (windows) {
    await pgCtl(directory, "stop", "-m", "immediate", "-w");
    return;
  }
  const pidFile = await readFile(join(directory, "data", "postmaster.pid"), "utf8");
  process.kill(Number(pidFile.split("\n")[0]), "SIGQUIT");
}

/** Runs the installation's `pg_ctl` on the data directory of an instance, as something other than its handle would. */
export async function pgCtl(directory: string, ...args: string[]): Promise<void> {
  const { pg_ctl: program } = (await openInstallation(installation ?? "")).executables;
  const result = await run(program, ["-D", join(directory, "data"), ...args], {
    environment: childEnvironment(dirname(program), join(directory, "openssl.cnf")),
    timeout: 30_000,
  });
  assert.equal(result.code, 0, result.output);
}

/**
 * Whether a process ID is in use. A process that has ended counts as long as nobody has reaped it: an orphan, such as a
 * server whose caller or supervisor was killed, stays such a zombie where Node is PID 1, as in CI's musl container.
 */
export function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Settles as `promise` does, or fails the case after `timeout` milliseconds, so that its `finally` still runs when
 * what the case waits for never comes.
 */
export async function within<T>(what: string, promise: Promise<T>, timeout: number): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(timeout, undefined, { signal: timer.signal }).then(() =>
        assert.fail(`${what} within ${timeout} ms`)
      ),
    ]);
  } finally {
    timer.abort();
  }
}

/** The postmaster.pid of a data directory, also "missing" when it cannot be read. */
export async function postmasterFile(data: string): ReturnType<typeof readPostmasterFile> {
  return readPostmasterFile(data).catch(() => "missing" as const);
}

/**
 * Ends the servers that a case left in `parent`, waits until they have removed their postmaster.pid, which a
 * server does last, and returns whether all of them did. The wait is bounded. It sees only servers that have written
 * postmaster.pid: neither initdb nor a server that has yet to write it.
 */
export async function endLeftovers(parent: string): Promise<boolean> {
  let ended = true;
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    // A file, such as a server's key, is no instance. Below one, Linux and macOS report another error than for a
    // missing postmaster.pid, which would look like a server that has not ended.
    if (!entry.isDirectory()) continue;
    const directory = join(parent, entry.name);
    const data = join(directory, "data");
    const file = await postmasterFile(data);
    if (file === "missing") continue;
    if (windows) {
      await pgCtl(directory, "stop", "-m", "immediate", "-w").catch(() => {});
    } else if (file.pid !== undefined && running(file.pid)) {
      process.kill(file.pid, "SIGQUIT");
    }
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && await postmasterFile(data) !== "missing") await delay(100);
    if (await postmasterFile(data) !== "missing") ended = false;
  }
  return ended;
}

/**
 * The cleanup of every case: ends what it left in `parent` and deletes `parent`, unless a server may still run there,
 * which keeps its files, as in `lifecycle.test.ts`. `retries` for files that a program may still hold a moment, as on
 * Windows right after the end of a server: it removes postmaster.pid, which `pg_ctl stop -w` waits for, before it
 * exits, and the cmd.exe that runs it holds server.log until then. Each retry waits 500 ms longer than the one before.
 */
export async function cleanUp(parent: string, retries = 5): Promise<void> {
  if (await endLeftovers(parent)) {
    await rm(parent, { recursive: true, force: true, maxRetries: retries, retryDelay: 500 });
  }
}
