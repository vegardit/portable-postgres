/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * `supervise: true` with real servers: the supervisor's own process, its stop, and the cleanup after a caller that
 * ends without `stop()` or is killed. A caller is a Node process of its own wherever its end is what a case checks.
 * A supervisor that Node does not let start needs no real server.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { inspect, promisify } from "node:util";
import { StartError, StopError } from "../src/errors.ts";
import type { PostgresInstance } from "../src/instance.ts";
import type { StartOptions } from "../src/options.ts";
import { readPostmasterFile } from "../src/server.ts";
import { startPostgres } from "../src/start.ts";
import { type DirectoryHolder, holdDirectory } from "./directory-holder.ts";
import { createFixture } from "./fixtures.ts";
import {
  installation,
  parentDirectory,
  pgCtl,
  query,
  shutDownImmediately,
  skip,
  test,
} from "./real-server.ts";

const windows = process.platform === "win32";

async function start(parent: string, options: StartOptions = {}): Promise<PostgresInstance> {
  return startPostgres({ installation, supervise: true, directory: parent, ...options });
}

/** The process that created the instance directory: under supervision, the supervisor. */
async function ownerPid(directory: string): Promise<number> {
  const owner: unknown = JSON.parse(await readFile(join(directory, "owner.json"), "utf8"));
  assert.ok(
    typeof owner === "object" && owner !== null && "pid" in owner && typeof owner.pid === "number",
  );
  // A start that ignored supervise would name this process, which the cases that kill the supervisor would kill.
  assert.notEqual(owner.pid, process.pid,
    "the instance directory is this process's, not a supervisor's");
  return owner.pid;
}

/**
 * Whether a process ID is in use. A process that has ended counts as long as nobody has reaped it: an orphan, which a
 * killed supervisor leaves, stays such a zombie where Node is PID 1, as in CI's musl container.
 */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Waits until `done` holds, at most `timeout` milliseconds. */
async function waitFor(
  what: string,
  done: () => boolean | Promise<boolean>,
  timeout = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!await done()) {
    assert.ok(Date.now() < deadline, `${what} within ${timeout} ms`);
    await delay(100);
  }
}

/**
 * Settles as `promise` does, or fails the case after `timeout` milliseconds, so that its `finally` still runs when
 * what the case waits for never comes.
 */
async function within<T>(what: string, promise: Promise<T>, timeout: number): Promise<T> {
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

async function empty(parent: string): Promise<boolean> {
  return (await readdir(parent)).length === 0;
}

/** A caller in a Node process of its own, as `caller` starts it. */
interface Caller {
  /** Its exit code, once it has ended and its output has been read. */
  readonly exit: Promise<number | null>;
  /** Settles when the first line of initdb has reached it through the supervisor. */
  readonly starting: Promise<void>;
  readonly directory: Promise<string>;
  readonly kill: () => void;
}

/**
 * A caller in a Node process of its own: it starts a supervised server in `parent` with the options `start` and the
 * installation `installation`, the tests' own by default, prints "starting" when the first line of initdb reaches it
 * and the instance directory once the server is ready, then moves its own working directory to `parent`. After that it
 * either lets its event loop end without `stop()` or, with `stay`, waits to be killed.
 */
function caller(
  parent: string,
  options: {
    readonly stay?: boolean;
    readonly start?: StartOptions;
    readonly cwd?: string;
    readonly installation?: string;
  } = {},
): Caller {
  const script = [
    "const [source, installation, parent, stay, given] = process.argv.slice(1);",
    "const { startPostgres } = await import(new URL('start.ts', source).href);",
    "let starting = false;",
    "const onLog = (_line, source) => {",
    "  if (!starting && source === 'initdb') console.log('starting');",
    "  starting = true;",
    "};",
    "const server = await startPostgres({ ...JSON.parse(given), installation, supervise: true, directory: parent, onLog });",
    "process.chdir(parent);",
    "console.log(server.directory);",
    "if (stay === 'stay') setInterval(() => {}, 1000);",
  ].join("\n");
  const child = spawn(process.execPath, [
    "--input-type=module",
    "-e",
    script,
    pathToFileURL(join(import.meta.dirname, "..", "src") + "/").href,
    options.installation ?? installation ?? "",
    parent,
    options.stay === true ? "stay" : "end",
    JSON.stringify(options.start ?? {}),
  ], { stdio: ["ignore", "pipe", "inherit"], cwd: options.cwd });
  const starting = Promise.withResolvers<void>();
  const directory = Promise.withResolvers<string>();
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    // Only complete lines: a chunk may end inside one.
    const printed = output.split("\n").slice(0, -1).map(line => line.trim()).filter(line =>
      line !== ""
    );
    if (printed.includes("starting")) starting.resolve();
    const path = printed.find(line => line !== "starting");
    if (path !== undefined) directory.resolve(path);
  });
  // "close" comes after the output has been read, unlike "exit".
  const exit = new Promise<number | null>(resolve => {
    child.once("close", code => {
      starting.reject(new Error(`the caller exited with ${String(code)} before the start went on`));
      directory.reject(
        new Error(`the caller exited with ${String(code)} before the server was ready`),
      );
      resolve(code);
    });
  });
  // A start that never gets that far fails the case instead of hanging it, so that its finally still ends the caller.
  const started = within("the caller's start went on", starting.promise, 120_000);
  const ready = within("the caller's server was ready", directory.promise, 120_000);
  // A case that does not wait for one of them must not end with an unhandled rejection.
  started.catch(() => {});
  ready.catch(() => {});
  return { exit, starting: started, directory: ready, kill: () => child.kill("SIGKILL") };
}

async function postmasterFile(data: string): ReturnType<typeof readPostmasterFile> {
  return readPostmasterFile(data).catch(() => "missing" as const);
}

/**
 * Ends the servers that a failed case left in `parent`, waits until they have removed their postmaster.pid, which a
 * server does last, and returns whether all of them did. The wait is bounded. It sees only servers that have written
 * postmaster.pid: neither initdb nor a server that has yet to write it.
 */
async function endLeftovers(parent: string): Promise<boolean> {
  let ended = true;
  for (const entry of await readdir(parent)) {
    const data = join(parent, entry, "data");
    const file = await postmasterFile(data);
    if (file === "missing") continue;
    if (windows) {
      await pgCtl(join(parent, entry), "stop", "-m", "immediate", "-w").catch(() => {});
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
 * which keeps its files, as in `lifecycle.test.ts`. `retries` for files that a program may still hold a moment.
 */
async function cleanUp(parent: string, retries = 0): Promise<void> {
  if (await endLeftovers(parent)) {
    await rm(parent, { recursive: true, force: true, maxRetries: retries, retryDelay: 500 });
  }
}

test("runs the server in a supervisor of its own, which the caller's stop() ends", { skip },
  async () => {
    const parent = await parentDirectory();
    const lines: string[] = [];
    let server: PostgresInstance | undefined;
    try {
      server = await start(parent, { onLog: line => lines.push(line) });
      const supervisor = await ownerPid(server.directory);
      assert.ok(running(supervisor));
      assert.ok(lines.some(line => line.includes("database system is ready")), lines.join("\n"));
      assert.equal(await query(server, "SELECT 41 + 1;"), "42");
      await server.createDatabase("extra");
      assert.equal(await query(server, "SELECT current_database();", "extra"), "extra");
      await server.stop();
      assert.equal(server.state, "stopped");
      assert.deepEqual(await server.exited, { code: 0, signal: null });
      assert.ok(await empty(parent));
      await waitFor("the supervisor ended", () => !running(supervisor), 10_000);
    } finally {
      await server?.stop().catch(() => {});
      await cleanUp(parent);
    }
  });

test("stops the server and deletes its directory when the caller ends without stop()", { skip },
  async () => {
    const parent = await parentDirectory();
    // A relative installation path counts from the caller's working directory, not from the supervisor's.
    const { exit, directory, kill } = caller(parent, {
      cwd: dirname(installation ?? ""),
      installation: basename(installation ?? ""),
    });
    try {
      assert.ok((await directory).startsWith(parent));
      // The supervisor kept nothing alive, so the caller's event loop ended on its own.
      assert.equal(await within("the caller ended", exit, 60_000), 0);
      await waitFor("the supervisor emptied the parent", () => empty(parent));
    } finally {
      kill();
      await cleanUp(parent);
    }
  });

test(
  "stops the server for a caller that ended, also with a stop step too short for the identity query",
  { skip },
  async () => {
    const parent = await parentDirectory();
    const { exit, directory, kill } = caller(parent, { start: { timeouts: { stop: 1 } } });
    try {
      assert.ok((await directory).startsWith(parent));
      assert.equal(await within("the caller ended", exit, 60_000), 0);
      await waitFor("the supervisor emptied the parent", () => empty(parent));
    } finally {
      kill();
      await cleanUp(parent);
    }
  },
);

test("stops the server and deletes its directory when the caller is killed", { skip }, async () => {
  const parent = await parentDirectory();
  const { exit, directory, kill } = caller(parent, { stay: true });
  try {
    assert.ok((await directory).startsWith(parent));
    kill();
    await exit;
    await waitFor("the supervisor emptied the parent", () => empty(parent));
  } finally {
    kill();
    await cleanUp(parent);
  }
});

test("cleans up a start whose caller is killed while it runs", { skip }, async () => {
  const parent = await parentDirectory();
  const { exit, starting, kill } = caller(parent, { stay: true });
  try {
    await starting;
    kill();
    await exit;
    await waitFor("the supervisor emptied the parent", () => empty(parent));
  } finally {
    kill();
    await cleanUp(parent);
  }
});

test("leaves the caller's working directory free while the server runs", { skip }, async () => {
  const parent = await parentDirectory();
  const workingDirectory = await parentDirectory();
  const { exit, directory, kill } = caller(parent, { stay: true, cwd: workingDirectory });
  try {
    assert.ok((await directory).startsWith(parent));
    // The caller has moved away from it; on Windows a process that still worked in it would keep it from removal.
    await rm(workingDirectory, { recursive: true });
    kill();
    await exit;
    await waitFor("the supervisor emptied the parent", () => empty(parent));
  } finally {
    kill();
    await cleanUp(parent);
    await rm(workingDirectory, { recursive: true, force: true }).catch(() => {});
  }
});

test("reports a server that ended on its own, and keeps its directory", { skip }, async () => {
  const parent = await parentDirectory();
  try {
    const server = await start(parent);
    const supervisor = await ownerPid(server.directory);
    await shutDownImmediately(server.directory);
    await within("exited settled", server.exited, 30_000);
    assert.equal(server.state, "exited");
    // Nothing is left for the supervisor to do: the caller's stop() reports the end without it.
    await waitFor("the supervisor ended", () => !running(supervisor), 10_000);
    await assert.rejects(server.stop(), (error: unknown) => {
      assert.ok(error instanceof StopError, inspect(error));
      assert.match(error.message, /exited on its own/);
      assert.equal(error.directory, server.directory);
      return true;
    });
    assert.ok((await stat(server.directory)).isDirectory());
  } finally {
    await cleanUp(parent);
  }
});

test("rejects with the reason of an abort during a supervised start, and leaves nothing behind", {
  skip,
}, async () => {
  const parent = await parentDirectory();
  try {
    const controller = new AbortController();
    const reason = new Error("enough");
    const started = start(parent, {
      signal: controller.signal,
      // The first line of initdb comes through the supervisor, while the start is under way.
      onLog: (_line, source) => {
        if (source === "initdb") controller.abort(reason);
      },
    });
    await assert.rejects(started, (error: unknown) => error === reason);
    assert.ok(await empty(parent));
  } finally {
    await cleanUp(parent);
  }
});

test("rejects with the supervisor's StartError when the chosen port is taken", { skip },
  async () => {
    const parent = await parentDirectory();
    const holder = createServer();
    try {
      await new Promise<void>(resolve => holder.listen(0, "127.0.0.1", resolve));
      const address = holder.address();
      assert.ok(typeof address === "object" && address !== null);
      await assert.rejects(start(parent, { port: address.port }), (error: unknown) => {
        assert.ok(error instanceof StartError, inspect(error));
        assert.equal(error.phase, "start");
        assert.match(error.message, new RegExp(`Port ${address.port} is taken`));
        assert.equal(error.directory, undefined);
        assert.notEqual(error.log, "");
        return true;
      });
      assert.ok(await empty(parent));
    } finally {
      holder.close();
      await cleanUp(parent);
    }
  });

test("rejects with a StartError when Node does not let the supervisor start", {
  // As root the start fails its preflight before it would start the supervisor.
  skip: process.getuid?.() === 0 && "PostgreSQL refuses to run as root",
}, async () => {
  const fixture = await createFixture();
  try {
    // Without --allow-child-process, Node's permission model makes spawn throw at once instead of emitting "error".
    const script = [
      "const [source, installation] = process.argv.slice(1);",
      "const { startPostgres } = await import(new URL('start.ts', source).href);",
      "const { StartError } = await import(new URL('errors.ts', source).href);",
      "try {",
      "  await startPostgres({ installation, supervise: true });",
      "  console.log('started');",
      "} catch (error) {",
      "  console.log(error instanceof StartError",
      "    ? `StartError ${error.phase}: ${error.message}`",
      "    : `${error.name} ${error.code}`);",
      "}",
    ].join("\n");
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--permission",
      "--allow-fs-read=*",
      "--input-type=module",
      "-e",
      script,
      pathToFileURL(join(import.meta.dirname, "..", "src") + "/").href,
      fixture.root,
    ]);
    assert.match(stdout, /^StartError preflight: Could not start the supervisor: /);
  } finally {
    await fixture.remove();
  }
});

test("names the instance directory when the supervisor is killed during the start", { skip },
  async () => {
    const parent = await parentDirectory();
    let server: PostgresInstance | undefined;
    try {
      const killSupervisor = async (): Promise<void> => {
        const [entry] = await readdir(parent);
        process.kill(await ownerPid(join(parent, entry ?? "")), "SIGKILL");
      };
      const killed = Promise.withResolvers<void>();
      let killing = false;
      const outcome = await start(parent, {
        // The first line of initdb comes through the supervisor after it created the instance directory.
        onLog: (_line, source) => {
          if (source !== "initdb" || killing) return;
          killing = true;
          killed.resolve(killSupervisor());
        },
      }).then(started => {
        server = started;
        return undefined;
      }, (error: unknown) => error);
      // A start that ended before initdb's first line, or lines that no longer come through, start no kill.
      await within("the kill on initdb's first line", killed.promise, 60_000);
      const [entry] = await readdir(parent);
      assert.ok(entry !== undefined);
      assert.ok(outcome instanceof StartError, inspect(outcome));
      assert.match(outcome.message, /The supervisor ended before the server was ready\./);
      assert.equal(outcome.directory, join(parent, entry));
    } finally {
      await server?.stop().catch(() => {});
      // A server may have started before the kill went out, as when this process stalled after initdb's first line.
      // On Linux and macOS initdb ignores the broken pipe to the killed supervisor and runs on until the deletion
      // makes it fail, which the retries outlast.
      await cleanUp(parent, 20);
    }
  });

test(
  windows
    ? "stops the server itself after the supervisor was killed"
    : "names the server's process ID instead of signalling it after the supervisor was killed",
  { skip },
  async () => {
    const parent = await parentDirectory();
    let pid: number | undefined;
    let data: string | undefined;
    try {
      const server = await start(parent);
      const supervisor = await ownerPid(server.directory);
      process.kill(supervisor, "SIGKILL");
      await waitFor("the supervisor ended", () => !running(supervisor), 10_000);
      data = join(server.directory, "data");
      const file = await readPostmasterFile(data);
      pid = file === "missing" ? undefined : file.pid;
      assert.ok(pid !== undefined);
      if (windows) {
        // pg_ctl needs no handle of the server.
        await server.stop();
        assert.equal(server.state, "stopped");
        assert.ok(await empty(parent));
        return;
      }
      const stopped = assert.rejects(server.stop(), (error: unknown) => {
        assert.ok(error instanceof StopError, inspect(error));
        assert.match(error.message, new RegExp(`It may still run as process ${String(pid)};`));
        assert.equal(error.directory, server.directory);
        return true;
      });
      // The stop leaves "ready" before it looks at postmaster.pid, so no statement runs meanwhile.
      await assert.rejects(server.createDatabase("during_stop"), /the server is stopping/);
      await stopped;
      // A stop that cannot prove the end, whenever this process learned of the supervisor's.
      assert.equal(server.state, "stopping");
      // Not signalled: the server still answers, which a process ID alone would not show where an ended one stays a
      // zombie (see running).
      assert.equal(await query(server, "SELECT 1;"), "1");
    } finally {
      // The test ends the server, as the message tells the caller to. Its end is the removal of postmaster.pid: the
      // orphaned process may stay a zombie (see running).
      if (!windows && pid !== undefined && data !== undefined && running(pid)) {
        const dataDirectory = data;
        process.kill(pid, "SIGINT");
        await waitFor("the server ended",
          async () => await postmasterFile(dataDirectory) === "missing");
      }
      // On Windows the case's own stop() ends the server, unless it failed.
      await cleanUp(parent);
    }
  },
);

test("takes over a server that a failed start released, and stops it", {
  skip: skip
    || (windows
      ? false
      : "only Windows releases a server: elsewhere the cleanup signals its own process"),
}, async () => {
  const parent = await parentDirectory();
  try {
    // The server is not ready within 1 ms, so the start's cleanup sends it nothing and releases it.
    await assert.rejects(start(parent, { timeouts: { startup: 1, stop: 1 } }), (error: unknown) => {
      assert.ok(error instanceof AggregateError, inspect(error));
      assert.ok(error.errors[0] instanceof StartError, inspect(error));
      assert.match(error.message, /The supervisor goes on trying to stop the server\./);
      return true;
    });
    await waitFor("the supervisor stopped the server and emptied the parent", () => empty(parent),
      180_000);
  } finally {
    await cleanUp(parent);
  }
});

test("notices the end of a server whose supervisor was killed", {
  skip: skip
    || (windows ? false : "Linux and macOS do not follow a server whose supervisor has ended"),
}, async () => {
  const parent = await parentDirectory();
  try {
    const server = await start(parent);
    const supervisor = await ownerPid(server.directory);
    process.kill(supervisor, "SIGKILL");
    await waitFor("the supervisor ended", () => !running(supervisor), 10_000);
    await shutDownImmediately(server.directory);
    await within("exited settled", server.exited, 30_000);
    assert.equal(server.state, "exited");
    await assert.rejects(server.stop(), /exited on its own/);
  } finally {
    await cleanUp(parent);
  }
});

test(
  "deletes the directory of a stopped server whose supervisor was killed after the deletion failed",
  {
    skip: skip
      || (windows ? false : "only Windows keeps a directory that a process works in from deletion"),
  },
  async () => {
    const parent = await parentDirectory();
    let holder: DirectoryHolder | undefined;
    try {
      const server = await start(parent);
      const supervisor = await ownerPid(server.directory);
      // A process that works in the data directory keeps it, and with it the instance directory, from deletion.
      holder = await holdDirectory(join(server.directory, "data"));
      await assert.rejects(server.stop(), /could not be deleted/);
      assert.equal(server.state, "stopping");
      assert.deepEqual(await within("exited settled", server.exited, 30_000), {
        code: 0,
        signal: null,
      });
      process.kill(supervisor, "SIGKILL");
      await waitFor("the supervisor ended", () => !running(supervisor), 10_000);
      await holder.release();
      // The server stopped before the supervisor ended, so the caller's stop() only deletes the directory.
      await server.stop();
      assert.equal(server.state, "stopped");
      assert.ok(await empty(parent));
    } finally {
      await holder?.release();
      await cleanUp(parent);
    }
  },
);
