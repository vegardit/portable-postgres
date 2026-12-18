/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { delimiter, dirname } from "node:path";
import { stopTree } from "../../../binaries/process.ts";

/** How long a command may run, unless its caller gives it less. */
export const timeLimit = 5 * 60_000;

export interface CommandResult {
  readonly code: number | null;
  /** Standard output and standard error. */
  readonly output: string;
  /** Whether the time limit ended it. */
  readonly timedOut: boolean;
}

/**
 * Runs a command line. It goes through a shell, because npm, pnpm and the commands of installed packages are scripts on
 * Windows, which only a shell can start. So every part of the line must be fixed text without spaces: pass paths as the
 * directory or in the environment.
 */
export async function runCommand(
  line: string,
  directory: string,
  environment: Readonly<Record<string, string>> = {},
  limit = timeLimit,
): Promise<CommandResult> {
  const child = spawn(line, {
    cwd: directory,
    env: environmentWith(environment),
    shell: true,
    stdio: ["ignore", "pipe", "pipe"],
    // `stopTree` needs the group on Linux and macOS.
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text: string) => {
      output += text;
    });
  }
  const expiry = { passed: false };
  // Not the option of `spawn`, which ends only the shell.
  const timer = setTimeout(() => {
    expiry.passed = true;
    stopTree(child, "SIGKILL");
    // A PostgreSQL server does not belong to the group, and must not keep the output open.
    child.stdout.destroy();
    child.stderr.destroy();
  }, limit);
  // The terminal sends Ctrl+C only to its own group. The second signal then ends this process as usual.
  const interrupt = (): void => {
    stopTree(child, "SIGKILL");
    process.kill(process.pid, "SIGINT");
  };
  process.once("SIGINT", interrupt);
  try {
    const [code] = await once(child, "close") as [number | null];
    return expiry.passed
      ? {
        code: null,
        output: `${output}\nStopped after ${Math.round(limit / 1000)} seconds.`,
        timedOut: true,
      }
      : { code, output, timedOut: false };
  } finally {
    clearTimeout(timer);
    process.removeListener("SIGINT", interrupt);
  }
}

/**
 * This process's environment with the given variables, without what could change a result, and with this Node.js as the
 * first on the `PATH`. The settings of npm and pnpm stay, because they can name a company's registry and the login to it.
 */
function environmentWith(given: Readonly<Record<string, string>>): Record<string, string> {
  const withoutProxy = process.env["NO_PROXY"] ?? process.env["no_proxy"] ?? "";
  const environment: Record<string, string> = {
    PATH: [dirname(process.execPath), process.env["PATH"] ?? ""].join(delimiter),
    // A company's proxy cannot reach the registry of the tests, which runs on this computer.
    NO_PROXY: withoutProxy === "" ? "127.0.0.1" : withoutProxy + ",127.0.0.1",
    ...given,
  };
  // In any spelling: a developer's `NPM_CONFIG_CACHE` would win over our `npm_config_cache`, and Windows says `Path`.
  const names = new Set(Object.keys(environment).map(name => name.toUpperCase()));
  for (const [name, value] of Object.entries(process.env)) {
    // Options of the PostgreSQL client and of the wrapper. With `NODE_ENV=production`, npm leaves out packages.
    const changesResults = /^(?:PG|PORTABLE_POSTGRES_|NODE_PG_FORCE_NATIVE$|NODE_ENV$)/i.test(name);
    if (value !== undefined && !changesResults && !names.has(name.toUpperCase())) {
      environment[name] = value;
    }
  }
  return environment;
}

/** Says that a command line failed, with what it printed. */
export function failure(line: string, { code, output }: CommandResult): string {
  return `"${line}" failed (${code ?? "killed"}):\n${output.trim()}`;
}

/** Runs a command line that must succeed, and returns what it printed. */
export async function runSuccessfully(
  line: string,
  directory: string,
  environment?: Readonly<Record<string, string>>,
): Promise<string> {
  const result = await runCommand(line, directory, environment);
  if (result.code !== 0) throw new Error(failure(line, result));
  return result.output;
}
