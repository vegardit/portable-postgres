/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Checks the built package through its `exports`: importing it must have no side effects (R6).
 * A child Node.js process imports the package by its name with process, network and file-writing APIs
 * instrumented, and reports what changed. Run `pnpm build` first.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const packageDirectory = fileURLToPath(new URL("..", import.meta.url));

/** Runs in the child: instrument, import, wait for pending work, report. */
const probe = `
import { syncBuiltinESMExports } from "node:module";
import childProcess from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import net from "node:net";

const calls = [];
// The module loader opens the package files for reading; only an open that can write counts.
const writes = (key, args) => !/^open(Sync)?$/.test(key)
  || !(args[1] === undefined || args[1] === "r" || args[1] === fs.constants.O_RDONLY || typeof args[1] === "function");
const instrument = (module, name, names) => {
  for (const key of names) {
    const original = module[key];
    if (typeof original !== "function") continue;
    module[key] = function (...args) {
      if (writes(key, args)) calls.push(name + "." + key);
      return original.apply(this, args);
    };
  }
};
instrument(childProcess, "child_process", ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);
instrument(net, "net", ["connect", "createConnection", "createServer"]);
instrument(dgram, "dgram", ["createSocket"]);
instrument(fs, "fs", ["writeFile", "writeFileSync", "appendFile", "appendFileSync", "mkdir", "mkdirSync",
  "mkdtemp", "mkdtempSync", "open", "openSync", "rm", "rmSync", "rename", "renameSync", "createWriteStream"]);
instrument(fs.promises, "fs.promises", ["writeFile", "appendFile", "mkdir", "mkdtemp", "open", "rm", "rename"]);
syncBuiltinESMExports();
const originalFetch = globalThis.fetch;
globalThis.fetch = (...args) => { calls.push("fetch"); return originalFetch(...args); };

const events = ["exit", "beforeExit", "SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK", "uncaughtException", "unhandledRejection"];
const listenersBefore = events.map(event => process.listenerCount(event));
const resourcesBefore = process.getActiveResourcesInfo().sort();

const api = await import("@vegardit/portable-postgres");
await new Promise(resolve => setImmediate(resolve));

console.log(JSON.stringify({
  exports: Object.keys(api).sort(),
  calls,
  listeners: events.filter((event, index) => process.listenerCount(event) !== listenersBefore[index]),
  resources: process.getActiveResourcesInfo().sort().filter(resource => !resourcesBefore.includes(resource)),
}));
`;

test("importing the built package has no side effects", async () => {
  const home = await mkdtemp(join(tmpdir(), "portable-postgres-import-"));
  try {
    const environment = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: home,
      XDG_CACHE_HOME: home,
      TMPDIR: home,
      TMP: home,
      TEMP: home,
    };
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "--eval", probe],
      { cwd: packageDirectory, env: environment, timeout: 30_000 },
    );
    const report = JSON.parse(stdout) as {
      exports: string[];
      calls: string[];
      listeners: string[];
      resources: string[];
    };
    assert.deepEqual(report.exports, [
      "InstallError",
      "StartError",
      "StopError",
      "UnsupportedPlatformError",
      "installPostgres",
      "openInstallation",
      "startPostgres",
      "targets",
      "withPostgres",
    ]);
    assert.deepEqual(report.calls, [], "process, network or file-writing calls during import");
    assert.deepEqual(report.listeners, [], "process event listeners added during import");
    assert.deepEqual(report.resources, [], "handles or requests left active by the import");
    assert.deepEqual(await readdir(home), [],
      "files written to the home, cache or temporary directory");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
