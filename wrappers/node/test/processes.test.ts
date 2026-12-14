/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The process handling on Linux and macOS without a real installation: deadlines that hold while a program's
 * descendants keep its output open, server processes that only a failed spawn or a real exit ends, and a stop that
 * goes on to the immediate shutdown when the fast one does not end the server. Also the reading of the server's
 * output, and the rejection of a program that cannot be started, on every platform.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { inspect } from "node:util";
import { run } from "../src/child.ts";
import { reportsTakenPort, ServerLog, spawnServer } from "../src/server.ts";
import { hideInitdbPassword } from "../src/start.ts";

const environment = { PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":") };

test("recognizes a taken port in the server output of every C library", () => {
  const prefix = "2026-12-06 10:00:00.000 UTC [4242] ";
  const hint = prefix
    + "HINT:  Is another postmaster already running on port 5432? If not, wait a few seconds and retry.";
  const end = [
    prefix + 'WARNING:  could not create listen socket for "127.0.0.1"',
    prefix + "FATAL:  could not create any TCP/IP sockets",
  ];
  const taken = (lines: readonly string[]): boolean => lines.some(reportsTakenPort);
  assert.ok(
    taken([
      prefix + 'LOG:  could not bind IPv4 address "127.0.0.1": Address already in use',
      hint,
      ...end,
    ]),
    "glibc and macOS",
  );
  assert.ok(
    taken([prefix + 'LOG:  could not bind IPv6 address "::1": Address in use', hint, ...end]),
    "musl",
  );
  // An address that the host lacks, and another server in the data directory, are no reason to try another port.
  assert.ok(
    !taken([
      prefix + 'LOG:  could not bind IPv6 address "::1": Cannot assign requested address',
      ...end,
    ]),
  );
  assert.ok(
    !taken([
      prefix + 'HINT:  Is another postmaster (PID 4243) running in data directory "/tmp/data"?',
    ]),
  );
});

test("hides the password in initdb's password statement, also with doubled quotes and in a cut line", () => {
  const statement =
    '2026-12-06 10:00:00.000 UTC [4242] STATEMENT:  ALTER USER "none" WITH PASSWORD E\'';
  assert.equal(hideInitdbPassword(statement + "it''s \\\\ secret';"), statement + "[hidden]");
  assert.equal(hideInitdbPassword(statement + "secr [cut]"), statement + "[hidden] [cut]");
  const other = '2026-12-06 10:00:00.000 UTC [4242] ERROR:  role name "none" is reserved';
  assert.equal(hideInitdbPassword(other), other);
});

test("rejects, instead of throwing, when a program cannot be started", async () => {
  // Node's spawn throws at once for some failures, such as an argument with a NUL character or an executable of the
  // wrong format, and reports others through "error"; a caller sees a rejection for both.
  let result: Promise<unknown> | undefined;
  assert.doesNotThrow(() => {
    result = run(process.execPath, ["\0"], { environment, timeout: 5000 });
  });
  await assert.rejects(result ?? Promise.resolve(), /null bytes/);
});

describe("process handling on Linux and macOS", {
  skip: process.platform === "win32" && "these cases use a POSIX shell and POSIX signals",
}, () => {
  test("settles at its deadline while a process that the ended program started holds the output", async () => {
    const started = Date.now();
    // The shell prints the process ID of the sleep, which keeps the output open after the shell has ended.
    const result = await run("/bin/sh", ["-c", "sleep 10 & echo $!; exit 0"], {
      environment,
      timeout: 1000,
    });
    const elapsed = Date.now() - started;
    const sleeper = Number(result.stdout.trim());
    // Signal only a real process ID: 0 would address this test's own process group.
    if (Number.isInteger(sleeper) && sleeper > 0) {
      try {
        process.kill(sleeper, "SIGKILL");
      } catch {
        // It ended on its own.
      }
    }
    assert.ok(Number.isInteger(sleeper) && sleeper > 0, `no process ID in ${result.stdout}`);
    assert.ok(result.timedOut);
    assert.ok(elapsed < 5000, `settled after ${elapsed} ms`);
  });

  test("ends the program on an abort that an earlier listener stops from propagating", async () => {
    const controller = new AbortController();
    controller.signal.addEventListener("abort", event => event.stopImmediatePropagation());
    const started = Date.now();
    const running = run("/bin/sh", ["-c", "exec sleep 10"], {
      environment,
      timeout: 30_000,
      signal: controller.signal,
    });
    controller.abort();
    const result = await running;
    const elapsed = Date.now() - started;
    assert.ok(result.aborted);
    assert.ok(elapsed < 5000, `settled after ${elapsed} ms`);
  });

  test("keeps a server running that only failed to receive a signal", async () => {
    const directory = await mkdtemp(join(tmpdir(), "portable-postgres-process-"));
    const program = join(directory, "server.sh");
    await writeFile(program, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const log = new ServerLog(join(directory, "server.log"), undefined);
    const server = spawnServer(program, join(directory, "data"), [], environment, log);
    try {
      // What Node.js reports when a signal is refused, for example by a security policy; a stop sends two.
      const refused = Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      server.child.emit("error", refused);
      server.child.emit("error", refused);
      assert.equal(server.exited(), false);
      assert.equal(server.spawnError(), undefined);
      server.child.kill("SIGKILL");
      // A server that a signal ends reports the signal, not an exit code.
      assert.deepEqual(await server.exit, { code: null, signal: "SIGKILL" });
    } finally {
      server.child.kill("SIGKILL");
      await server.exit;
      await log.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("escalates to an immediate shutdown when the fast one does not end the server", async () => {
    const directory = await mkdtemp(join(tmpdir(), "portable-postgres-process-"));
    const program = join(directory, "server.sh");
    // A server whose fast shutdown does not end it: SIGINT only prints a line, and SIGQUIT, the immediate shutdown,
    // ends it. A trapped signal ends `wait` at once; the sleeps leave the output alone, which only the shell holds.
    await writeFile(program, [
      "#!/bin/sh",
      "trap 'echo fast' INT",
      "trap 'echo immediate; exit 3' QUIT",
      "echo ready",
      // At most 30 rounds: if the ready line got lost, the server's end settles the wait for it.
      "i=0",
      'while [ "$i" -lt 30 ]; do sleep 1 >/dev/null 2>&1 & wait $!; i=$((i + 1)); done',
      "",
    ].join("\n"), { mode: 0o755 });
    const lines: string[] = [];
    const ready = Promise.withResolvers<void>();
    const log = new ServerLog(join(directory, "server.log"), line => {
      lines.push(line);
      if (line === "ready") ready.resolve();
    });
    const server = spawnServer(program, join(directory, "data"), [], environment, log);
    try {
      await Promise.race([
        ready.promise,
        server.exit.then(exit =>
          assert.fail(`the server ended before it was ready: ${inspect(exit)}`)
        ),
      ]);
      const started = Date.now();
      assert.deepEqual(await server.stop(1000), { code: 3, signal: null });
      // The first step waits its whole deadline; the second ends at once.
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= 900 && elapsed < 5000, `the stop took ${elapsed} ms`);
      assert.deepEqual(lines, ["ready", "fast", "immediate"]);
    } finally {
      server.child.kill("SIGKILL");
      await server.exit;
      await log.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("reports a server program that cannot be started", async () => {
    const directory = await mkdtemp(join(tmpdir(), "portable-postgres-process-"));
    const log = new ServerLog(join(directory, "server.log"), undefined);
    try {
      const server = spawnServer(join(directory, "missing"), join(directory, "data"), [],
        environment, log);
      assert.deepEqual(await server.exit, { code: null, signal: null });
      assert.equal(server.exited(), true);
      assert.match(String(server.spawnError()), /ENOENT/);
    } finally {
      await log.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("reports a spawn that ran out of file descriptors", async () => {
    // Out of descriptors, Node.js returns a child without output streams and reports the error a tick later.
    // A separate process with a low limit runs out of them, so that this test process keeps its own.
    const script = `
      import { closeSync, openSync } from "node:fs";
      import { ServerLog, spawnServer } from ${
        JSON.stringify(new URL("../src/server.ts", import.meta.url).href)
      };
      const log = new ServerLog("/dev/null", undefined);
      const held = [];
      try {
        for (;;) held.push(openSync("/dev/null", "r"));
      } catch {}
      let server;
      try {
        server = spawnServer("/bin/true", "/nonexistent", [], {}, log);
      } finally {
        for (const fd of held) closeSync(fd);
      }
      await server.exit;
      console.log(server.exited(), server.spawnError()?.code);
      await log.close();
    `;
    const result = await run("/bin/sh", [
      "-c",
      'ulimit -n 256 && exec "$0" --input-type=module --eval "$1"',
      process.execPath,
      script,
    ], { environment, timeout: 30_000 });
    assert.equal(result.code, 0, result.output);
    assert.equal(result.stdout.trim(), "true EMFILE");
  });
});
