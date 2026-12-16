/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks the command `portable-postgres` as a project has it. Run `pnpm build` first. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import wrapperManifest from "../package.json" with { type: "json" };
import { hostTarget } from "../src/platform.ts";
import { type ArchiveServer, serve } from "./archive-server.ts";
import { packInstallation } from "./archives.ts";
import { createProject, type Project, type RunResult } from "./consumer.ts";
import { createFixture, type Fixture } from "./fixtures.ts";

const { bin, version } = wrapperManifest;
const target = hostTarget();
const binaries = "@vegardit/portable-postgres-binaries";

let fixture: Fixture;
let server: ArchiveServer;
let project: Project;
let entry: string;

before(async () => {
  fixture = await createFixture();
  const bytes = await packInstallation(fixture.root, target);
  const path = join(fixture.root, "archive");
  await writeFile(path, bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  entry = `${target}-${sha256}`;
  server = await serve(response => response.end(bytes));
  project = await createProject({ path, url: server.url, sha256, size: bytes.length });
});
after(async () => {
  await project.remove();
  await server[Symbol.asyncDispose]();
  await fixture.remove();
});

const run = (args: readonly string[], environment?: Record<string, string>): Promise<RunResult> =>
  project.command(args, environment).result;

test("can be run by its name on Linux and macOS", async () => {
  assert.deepEqual(Object.keys(bin), ["portable-postgres"]);
  const script = await readFile(new URL("../" + bin["portable-postgres"], import.meta.url), "utf8");
  assert.ok(script.startsWith("#!/usr/bin/env node\n"), script.slice(0, 30));
});

test("explains itself, and refuses wrong arguments with the exit code 2", async () => {
  for (const args of [["--help"], ["install", "--help"], ["-h"]]) {
    const { code, stdout, output } = await run(args);
    assert.equal(code, 0, output);
    assert.match(stdout, /^Usage: portable-postgres /);
  }
  assert.deepEqual(await run(["--version"]), {
    code: 0,
    signal: null,
    stdout: version + "\n",
    output: version + "\n",
  });
  const wrong = [
    [],
    ["start"],
    ["install", "info"],
    ["install", "--offline"],
    ["install", "--cache-dir"],
    ["install", "--cache-dir="],
    ["info", "--cache-dir="],
    ["info", "--download"],
  ];
  for (const args of wrong) {
    const { code, stdout, output } = await run(args);
    assert.equal(code, 2, args.join(" ") + output);
    assert.equal(stdout, "");
    assert.match(output, /^portable-postgres: .+\nSee portable-postgres --help\.\n$/,
      args.join(" "));
  }
  assert.deepEqual((await readdir(project.directory)).toSorted(), ["node_modules", "package.json"]);
});

test("reports a failure when nobody gets its output", async () => {
  const { child, result } = project.command(["--version"]);
  child.stdout?.destroy();
  assert.equal((await result).code, 1);
});

test("can be interrupted at any time, not only while it installs", {
  skip: process.platform === "win32" && "only the console can interrupt a process on Windows",
}, async () => {
  // As on a network drive that does not answer.
  await writeFile(join(project.directory, "slow.mjs"), `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    fs.realpath = () => {
      console.error("waiting");
      return new Promise(resolve => setTimeout(resolve, 20_000));
    };
    syncBuiltinESMExports();
  `);
  const { child, result } = project.command(["info"], { NODE_OPTIONS: "--import ./slow.mjs" });
  await Promise.race([once(child.stderr ?? child, "data"), result]);
  child.kill("SIGTERM");
  const { signal, output } = await result;
  assert.equal(signal, "SIGTERM", output);
});

test("installs into the cache, and prints only where", async () => {
  const expected = (cache: string): RunResult => {
    const stdout = join(project.directory, cache, "installations", entry) + "\n";
    return { code: 0, signal: null, stdout, output: stdout };
  };
  const variable = { PORTABLE_POSTGRES_CACHE: "variable" };
  assert.deepEqual(await run(["install"], variable), expected("variable"));
  assert.deepEqual(await run(["install", "--cache-dir", "option"], variable), expected("option"));
  assert.equal(server.requests(), 0);
  assert.deepEqual(await run(["install", "--download", "--cache-dir", "download"]),
    expected("download"));
  assert.equal(server.requests(), 1);

  const hidden = project.platformPackage + "-hidden";
  await rename(project.platformPackage, hidden);
  try {
    assert.deepEqual(await run(["install"], variable), expected("variable"));
    const { code, stdout, output } = await run(["install", "--cache-dir", "empty"]);
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(output, /^portable-postgres: The package .* is not installed\.\n- /);
    assert.doesNotMatch(output, /\n {4}at /);
  } finally {
    await rename(hidden, project.platformPackage);
  }
});

test("shows what an installation would use, also when a part is missing or cannot be used", async () => {
  const lines = async (environment: Record<string, string>): Promise<string[]> => {
    const { code, stdout, output } = await run(["info"], environment);
    assert.equal(code, 0, output);
    assert.equal(output, stdout);
    return stdout.trimEnd().split("\n");
  };
  const cache = join(project.directory, "shown");
  const environment = { PORTABLE_POSTGRES_CACHE: "shown" };
  assert.deepEqual(await lines(environment), [
    "target: " + target,
    "wrapper: " + version,
    "binaries package: 18.7.1",
    `cache: ${cache} (does not exist yet)`,
  ]);
  await run(["install"], environment);
  assert.equal((await lines(environment))[3], "cache: " + cache);
  const file = join(project.directory, "package.json");
  assert.match((await lines({ PORTABLE_POSTGRES_CACHE: file }))[3] ?? "",
    /^cache: .*package\.json cannot be used: it is not a directory; /);

  const manifest = join(project.binariesPackage, "package.json");
  const original = await readFile(manifest, "utf8");
  await writeFile(manifest, JSON.stringify({ name: binaries, version: "19.0.1" }));
  assert.match((await lines(environment))[2] ?? "",
    /^binaries package: .* does not fit this wrapper: found version 19\.0\.1, supported are /);
  await writeFile(manifest, original);
  const copy = join(project.directory, "copy");
  await cp(project.binariesPackage, copy, { recursive: true });
  await rm(project.binariesPackage, { recursive: true });
  try {
    const shown = await lines(environment);
    assert.match(shown[2] ?? "", /^binaries package: .* is not installed: install it /);
    assert.equal(shown.length, 4);
  } finally {
    await cp(copy, project.binariesPackage, { recursive: true });
  }
});

test("removes its files and ends by the same signal when it is interrupted", {
  skip: process.platform === "win32" && "only the console can interrupt a process on Windows",
}, async () => {
  // It takes the connection and then says nothing, which can keep a process alive after the download has ended.
  let connected = Promise.withResolvers<void>();
  const silent = createServer(socket => {
    socket.on("error", () => {}).resume();
    connected.resolve();
  }).listen(0, "127.0.0.1");
  await once(silent, "listening");
  const descriptor = join(project.binariesPackage, "descriptor.json");
  const original = await readFile(descriptor, "utf8");
  const { port } = silent.address() as AddressInfo;
  await writeFile(descriptor,
    original.replace(/"url":"[^"]*"/, `"url":"https://127.0.0.1:${port}/archive"`));
  try {
    for (const name of ["SIGINT", "SIGTERM"] as const) {
      connected = Promise.withResolvers<void>();
      const { child, result } = project.command(["install", "--download", "--cache-dir", name]);
      // Also when the command ends early, which the checks below then report.
      await Promise.race([connected.promise, result]);
      const started = performance.now();
      child.kill(name);
      const { signal, stdout, output } = await result;
      assert.equal(signal, name, output);
      assert.equal(stdout, "");
      // Below the 10 seconds for which the connection alone would keep it alive.
      assert.ok(performance.now() - started < 8000);
      for (const directory of ["installations", "staging", "locks"]) {
        assert.deepEqual(await readdir(join(project.directory, name, directory)), []);
      }
    }
  } finally {
    await writeFile(descriptor, original);
    silent.close();
  }
});
