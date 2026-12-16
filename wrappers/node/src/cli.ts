#!/usr/bin/env node
/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The command `portable-postgres`, which installs PostgreSQL ahead of time and shows what an installation would use.
 * Exit codes: 1 when that fails, 2 for wrong arguments.
 */
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { binariesVersion } from "./binaries.ts";
import { cacheLocation, checkCache } from "./cache.ts";
import { installPostgres } from "./install.ts";
import { installConfig, type InstallOptions } from "./options.ts";
import { hostTarget } from "./platform.ts";

const usage = `Usage: portable-postgres install [--download] [--cache-dir <directory>]
       portable-postgres info [--cache-dir <directory>]

install  Installs PostgreSQL into the cache, unless it is there already, and prints its directory.
info     Shows the target, the versions of the packages, and the cache.

--download               Download the archive instead of taking it from the installed npm packages.
--cache-dir <directory>  Use this cache. Default: the variable PORTABLE_POSTGRES_CACHE, else the user's own cache.
--help, --version`;

/** Runs the command and returns what it prints. Wrong arguments are a `TypeError`, like wrong options. */
async function run(args: string[]): Promise<string> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "download": { type: "boolean" },
      "cache-dir": { type: "string" },
      "help": { type: "boolean", short: "h" },
      "version": { type: "boolean" },
    },
  });
  if (values.help === true) return usage;
  if (values.version === true) return wrapperVersion();
  const [command] = positionals;
  if (positionals.length !== 1 || (command !== "install" && command !== "info")) {
    throw new TypeError("Expected one command: install or info.");
  }
  const cacheDirectory = values["cache-dir"];
  if (command === "install") {
    const source = values.download === true ? "download" : "package";
    return install({ source, cacheDirectory });
  }
  if (values.download === true) throw new TypeError("--download is only for install.");
  return info(installConfig({ cacheDirectory }).cacheDirectory);
}

/** Installs, and removes the unfinished files when it is interrupted. At any other time a signal just ends the process. */
async function install(options: InstallOptions): Promise<string> {
  const controller = new AbortController();
  const interrupt = (name: NodeJS.Signals): void => controller.abort(name);
  const signals = ["SIGINT", "SIGTERM"] as const;
  // Only once: the second signal ends a process whose cleanup takes too long.
  for (const name of signals) process.once(name, interrupt);
  try {
    return (await installPostgres({ ...options, signal: controller.signal })).root;
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    const name = controller.signal.reason as NodeJS.Signals;
    // By the same signal, so that a shell or script that runs the command sees the interruption and stops too.
    process.kill(process.pid, name);
    // In a container, the signal does not end the first process.
    throw new Error("Interrupted by " + name, { cause: error });
  } finally {
    for (const name of signals) process.removeListener(name, interrupt);
  }
}

/** One line for each part. A part that is missing or cannot be used says why, and the others are still shown. */
async function info(cacheDirectory: string | undefined): Promise<string> {
  const parts: Array<[string, () => Promise<string> | string]> = [
    ["target", () => hostTarget()],
    ["wrapper", wrapperVersion],
    ["binaries package", binariesVersion],
    ["cache", async () => {
      const location = cacheLocation(cacheDirectory);
      return location.path
        + (await checkCache(location) === undefined ? " (does not exist yet)" : "");
    }],
  ];
  const lines: string[] = [];
  for (const [name, read] of parts) {
    let text;
    try {
      text = await read();
    } catch (error) {
      // The message of an InstallError is a summary and then a list.
      text = messageOf(error).replace(/\.?\n- /, ": ").replaceAll("\n- ", "; ");
    }
    lines.push(`${name}: ${text}`);
  }
  return lines.join("\n");
}

async function wrapperVersion(): Promise<string> {
  const manifest = await readFile(new URL("../package.json", import.meta.url), "utf8");
  return (JSON.parse(manifest) as { version: string }).version;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Prints a text and ends the process. Not left to Node, because the connection of an aborted or failed download can keep
 * the process alive when a server or proxy does not answer.
 */
function finish(stream: NodeJS.WriteStream, text: string, code: number): void {
  // Whoever needs the output must not take a lost one for a success.
  stream.write(text + "\n", error => process.exit(error ? code || 1 : code));
}

try {
  finish(process.stdout, await run(process.argv.slice(2)), 0);
} catch (error) {
  const wrongArguments = error instanceof TypeError;
  finish(process.stderr,
    `portable-postgres: ${messageOf(error)}${
      wrongArguments ? "\nSee portable-postgres --help." : ""
    }`, wrongArguments ? 2 : 1);
}
