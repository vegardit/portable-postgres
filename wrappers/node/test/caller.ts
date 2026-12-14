/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * A caller of the wrapper in a Node process of its own, which `caller.test.ts` runs with the arguments
 * `<mode> <parent directory> <installation>`. It starts a server without a supervisor, prints the server's directory
 * and client environment as one line of JSON, and then does what its mode says:
 * - `exit`: exits with code 3;
 * - `throw`: throws, which ends it with code 1;
 * - `wait`: waits to be ended, while the server's process keeps it alive;
 * - `interrupt`: waits for an interrupt, then uses the database and stops the server;
 * - `input`: waits for the end of its input, then uses the database and stops the server.
 * It prints "ready" once it waits, then "answered" once the server has answered and "stopped" once it has stopped. If
 * using or stopping the server fails, it prints the error and exits with code 1.
 */
import { inspect } from "node:util";
import { startPostgres } from "../src/start.ts";

const [mode, parent, installation] = process.argv.slice(2);
const server = await startPostgres({ installation, directory: parent });
const printed = JSON.stringify({
  directory: server.directory,
  environment: server.clientEnvironment(),
});
// Written before a mode goes on: process.exit() does not wait for output that a pipe has yet to take, as on macOS.
await new Promise<void>(resolve => process.stdout.write(`${printed}\n`, () => resolve()));

function useAndStop(): void {
  void (async () => {
    await server.createDatabase("used");
    console.log("answered");
    await server.stop();
    console.log("stopped");
  })().catch((error: unknown) => {
    // An exit, as the server's process would keep the caller alive, and the case would wait for it without the error.
    process.stderr.write(`${inspect(error)}\n`, () => {
      // oxlint-disable-next-line unicorn/no-process-exit
      process.exit(1);
    });
  });
}

if (mode === "exit") {
  // oxlint-disable-next-line unicorn/no-process-exit
  process.exit(3);
}
if (mode === "throw") throw new Error("The caller failed.");
if (mode === "interrupt") process.once("SIGINT", useAndStop);
if (mode === "input") process.stdin.once("end", useAndStop).resume();
console.log("ready");
