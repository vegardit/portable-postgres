/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** What the test files that start real servers share: the installation, a time limit, and ways to reach a server. */
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test as nodeTest, type TestFn, type TestOptions } from "node:test";
import { childEnvironment, run } from "../src/child.ts";
import type { PostgresInstance } from "../src/instance.ts";
import { openInstallation } from "../src/installation.ts";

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

/** Runs SQL through the installation's psql with nothing but the handle's client environment. */
export async function query(
  instance: PostgresInstance,
  sql: string,
  database?: string,
): Promise<string> {
  const psql = instance.installation.executables.psql;
  const result = await run(psql, [
    "--no-psqlrc",
    "--no-align",
    "--tuples-only",
    "--set=ON_ERROR_STOP=1",
  ], {
    environment: { PATH: dirname(psql), LC_ALL: "C", ...instance.clientEnvironment(database) },
    input: sql,
    timeout: 30_000,
  });
  assert.equal(result.code, 0, result.output);
  return result.stdout.trim();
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
