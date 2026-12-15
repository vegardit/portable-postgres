/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The Windows server control without PostgreSQL, on Windows only: `pg_ctl` is a script, the server's processes are the
 * pipe that they would hold, and `postmaster.pid` is a file that the script writes and removes.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { type ServerExit, ServerLog, type ServerProcess } from "../src/server.ts";
import {
  adoptWindowsServer,
  type PgCtlStart,
  startWindowsServer,
  type WindowsServerOptions,
} from "../src/windows-server.ts";
import { test } from "./windows-only.ts";

/** A process ID that no process has: no multiple of 4, as Windows' are. */
const deadPid = 4_194_305;

/** `pg_ctl start` as the script plays it: a process ID, and the pipe that `pg_ctl` and the server hold. */
class FakeStart implements PgCtlStart {
  pid: number | undefined = 4242;
  readonly stderr = new PassThrough();
  #onError: ((error: Error) => void) | undefined;
  readonly on = (_event: "error", listener: (error: Error) => void): void => {
    this.#onError = listener;
  };

  /** A spawn that failed, as Node reports it: without a process ID, then with "error". */
  fail(error: Error): void {
    this.pid = undefined;
    setImmediate(() => this.#onError?.(error));
  }
}

interface Scenario {
  readonly pgCtl: FakeStart;
  readonly server: ServerProcess;
  /** The `pg_ctl` commands after `start`, such as `stop -m fast`, without the data directory. */
  readonly commands: string[];
  readonly writePidFile: (text: string) => Promise<void>;
  readonly removePidFile: () => Promise<void>;
  /** The server writes a line to `server.log`. */
  readonly writeLog: (line: string) => Promise<void>;
  /** The last process that holds the pipe ends. */
  readonly endProcesses: () => void;
}

/** What the scripted `pg_ctl stop` does; the default is a shutdown that completes. */
type StopScript = (mode: string, scenario: Scenario) => Promise<number | null>;

const completes: StopScript = async (_mode, scenario) => {
  // The server removes postmaster.pid as its last step, then its processes end.
  await scenario.removePidFile();
  setTimeout(() => scenario.endProcesses(), 10);
  return 0;
};

async function withScenario(
  options: {
    readonly stop?: StopScript;
    readonly confirmIdentity?: (timeout: number) => Promise<string | undefined>;
    readonly started?: (pgCtl: FakeStart) => void;
    /** Each read of the followed `server.log` first waits this many milliseconds. */
    readonly slowLog?: number;
    /** The control takes over a ready server that another process started, without `pg_ctl`'s pipe. */
    readonly adopt?: boolean;
  },
  body: (scenario: Scenario) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "portable-postgres-windows-server-"));
  const data = join(directory, "data");
  await mkdir(data);
  const logPath = join(directory, "server.log");
  const slowLog = options.slowLog;
  const log = slowLog === undefined
    ? new ServerLog(logPath, undefined, { follow: true })
    : new (class extends ServerLog {
      override async refresh(): Promise<void> {
        await delay(slowLog);
        await super.refresh();
      }
    })(logPath, undefined, { follow: true });
  const pgCtl = new FakeStart();
  const commands: string[] = [];
  const stop = options.stop ?? completes;
  const pidPath = join(data, "postmaster.pid");
  const scenario: Scenario = {
    pgCtl,
    // Read when a case runs, after the server below exists.
    get server() {
      return server;
    },
    commands,
    writePidFile: async text => {
      await writeFile(pidPath, text);
    },
    removePidFile: () => rm(pidPath, { force: true }),
    writeLog: line => appendFile(logPath, line + "\n"),
    endProcesses: () => {
      if (!pgCtl.stderr.destroyed) pgCtl.stderr.end();
    },
  };
  if (options.adopt === true) await scenario.writePidFile(pidFile(process.pid, "ready"));
  const control: WindowsServerOptions = {
    pgCtl: "pg_ctl",
    dataDirectory: data,
    environment: {},
    log,
    confirmIdentity: options.confirmIdentity ?? (() => Promise.resolve(undefined)),
    processes: {
      start: () => {
        options.started?.(pgCtl);
        return pgCtl;
      },
      run: args => {
        // stop -D <data> -m <mode> -W, the only command after start.
        const mode = args[4] ?? "";
        commands.push(`${args[0] ?? ""} -m ${mode}`);
        return stop(mode, scenario).then(code => ({ code, output: "" }));
      },
    },
  };
  const server = options.adopt === true
    ? adoptWindowsServer(control)
    : startWindowsServer({ ...control, invariants: [] });
  try {
    await body(scenario);
  } finally {
    scenario.endProcesses();
    await log.close(100);
    await rm(directory, { recursive: true, force: true });
  }
}

/** `postmaster.pid` of a server whose postmaster is the process `pid`, with the given status line. */
function pidFile(pid: number, status: string): string {
  return `${pid}\n/data\n1765400000\n5432\n\n127.0.0.1\n  1234     5678\n${status.padEnd(8)}\n`;
}

/**
 * A server that came up: postmaster.pid says ready. The server then runs a moment before a case goes on, except in the
 * case of an early end.
 */
async function ready(
  scenario: Scenario,
  options: { pid?: number; runs?: number } = {},
): Promise<void> {
  await scenario.writePidFile(pidFile(options.pid ?? process.pid, "ready"));
  await delay(options.runs ?? 300);
}

/** The end of the server, or a failure when it does not come within `timeout` milliseconds. */
async function ended(server: ServerProcess, timeout = 5000): Promise<ServerExit> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`the server's end was not reported within ${timeout} ms`)),
      timeout,
    );
  });
  try {
    return await Promise.race([server.exit, late]);
  } finally {
    clearTimeout(timer);
  }
}

const unknown = { code: null, signal: null };

test("stops a ready server with a fast shutdown, and reports exit code 0", async () => {
  await withScenario({}, async scenario => {
    await ready(scenario);
    assert.deepEqual(await scenario.server.stop(1000), { code: 0, signal: null });
    assert.ok(scenario.server.exited());
    assert.ok(scenario.server.processesEnded());
    assert.equal(scenario.commands.filter(command => command.startsWith("stop")).join(","),
      "stop -m fast");
  });
});

test("reports an unknown status when a crash ends its own shutdown, also without postmaster.pid", async () => {
  // The line that announces an abnormal shutdown, also with the error code of log_error_verbosity = verbose.
  for (const abnormal of [
    undefined,
    "LOG:  abnormal database system shutdown",
    "LOG:  00000: abnormal database system shutdown",
  ]) {
    await withScenario({
      stop: async (_mode, scenario) => {
        // A postmaster that crashed itself, or was killed, leaves postmaster.pid behind. After a crash of another
        // process during the shutdown, such as a failed shutdown checkpoint, the postmaster exits with code 1, but it
        // removes postmaster.pid as on every exit.
        if (abnormal !== undefined) {
          await scenario.writeLog("2026-12-11 10:00:00.000 UTC [4242] " + abnormal);
          await scenario.writeLog(
            "2026-12-11 10:00:00.001 UTC [4242] LOG:  database system is shut down",
          );
          await scenario.removePidFile();
        }
        setTimeout(() => scenario.endProcesses(), 10);
        return 0;
      },
    }, async scenario => {
      await ready(scenario);
      assert.deepEqual(await scenario.server.stop(1000), unknown,
        abnormal ?? "postmaster.pid left behind");
    });
  }
});

test("sends nothing while it cannot confirm the identity, and stops on a later call", async () => {
  let problem: string | undefined = "the login failed";
  await withScenario({ confirmIdentity: () => Promise.resolve(problem) }, async scenario => {
    await ready(scenario);
    await assert.rejects(scenario.server.stop(1000),
      /sent the server no stop signal.*the login failed/);
    assert.deepEqual(scenario.commands, []);
    assert.ok(!scenario.server.exited());
    problem = undefined;
    assert.deepEqual(await scenario.server.stop(1000), { code: 0, signal: null });
  });
});

test("gives the identity query a step of the stop as its deadline", async () => {
  const deadlines: number[] = [];
  await withScenario({
    confirmIdentity: timeout => {
      deadlines.push(timeout);
      return Promise.resolve(undefined);
    },
  }, async scenario => {
    await ready(scenario);
    await scenario.server.stop(1234);
    assert.deepEqual(deadlines, [1234]);
  });
});

test("waits on a later call during its own slow shutdown, and neither asks nor signals again", async () => {
  let problem: string | undefined;
  await withScenario({
    confirmIdentity: () => Promise.resolve(problem),
    // Both signals go out, but the shutdown takes longer than the first call's two steps.
    stop: () => Promise.resolve(0),
  }, async scenario => {
    await ready(scenario);
    assert.equal(await scenario.server.stop(100), undefined);
    // Shutting down, the server accepts no connections, so a new identity query would fail.
    await scenario.writePidFile(pidFile(process.pid, "stopping"));
    problem = "the database system is shutting down";
    const stopped = scenario.server.stop(1000);
    await delay(100);
    await scenario.removePidFile();
    scenario.endProcesses();
    assert.deepEqual(await stopped, { code: 0, signal: null });
    // After the immediate signal, PostgreSQL ignores another one and ends the remaining processes itself; a signal
    // much later could only reach a process that reuses the postmaster's ID.
    assert.deepEqual(scenario.commands, ["stop -m fast", "stop -m immediate"]);
  });
});

test("sends nothing during a shutdown that something else started, and reports its end as unknown", async () => {
  await withScenario({
    confirmIdentity: () => Promise.resolve("the database system is shutting down"),
  }, async scenario => {
    await ready(scenario);
    await scenario.writePidFile(pidFile(process.pid, "stopping"));
    await assert.rejects(scenario.server.stop(1000), /no stop signal.*shutting down/);
    assert.deepEqual(scenario.commands, []);
    await scenario.removePidFile();
    scenario.endProcesses();
    assert.deepEqual(await ended(scenario.server), unknown);
  });
});

test("reports a crash as an end with an unknown exit status, also before the status line", async () => {
  for (const early of [false, true]) {
    await withScenario({}, async scenario => {
      // The crashed server leaves postmaster.pid behind; early, with nothing but the process ID.
      if (early) {
        await scenario.writePidFile(`${deadPid}\n`);
      } else {
        await ready(scenario);
        await scenario.writePidFile(pidFile(deadPid, "ready"));
      }
      scenario.endProcesses();
      assert.deepEqual(await ended(scenario.server), unknown,
        early ? "before the status line" : "after it");
    });
  }
});

test("reports an end that comes right after the start", async () => {
  await withScenario({}, async scenario => {
    await ready(scenario, { pid: deadPid, runs: 20 });
    scenario.endProcesses();
    assert.deepEqual(await ended(scenario.server), unknown);
  });
});

test("escalates to an immediate shutdown when the fast one does not end the server", async () => {
  await withScenario({
    stop: (mode, scenario) => mode === "fast" ? Promise.resolve(0) : completes(mode, scenario),
  }, async scenario => {
    await ready(scenario);
    assert.deepEqual(await scenario.server.stop(300), { code: 0, signal: null });
    assert.equal(scenario.commands.filter(command => command.startsWith("stop")).join(","),
      "stop -m fast,stop -m immediate");
  });
});

test("reports a server that two steps do not stop as running, and its late end as the stop's", async () => {
  await withScenario({ stop: () => Promise.resolve(0) }, async scenario => {
    await ready(scenario);
    assert.equal(await scenario.server.stop(200), undefined);
    assert.ok(!scenario.server.exited());
    await scenario.removePidFile();
    scenario.endProcesses();
    assert.deepEqual(await ended(scenario.server), { code: 0, signal: null });
  });
});

test("waits the start's deadline for a server that has not been ready, and stops it", async () => {
  await withScenario({}, async scenario => {
    // pg_ctl has returned, and the server that its cmd.exe starts is still on its way, longer than a step.
    const stopped = scenario.server.stop(100, { startupTimeout: 2000 });
    await delay(300);
    assert.ok(!scenario.server.exited(), "a server without postmaster.pid yet has not ended");
    await scenario.writePidFile(pidFile(process.pid, "ready"));
    assert.deepEqual(await stopped, { code: 0, signal: null });
  });
});

test("releases a server that is not ready within the start's deadline, and sends it nothing", async () => {
  for (const written of [false, true]) {
    await withScenario({}, async scenario => {
      // Without postmaster.pid, or with the process ID of a postmaster that is still starting.
      if (written) await scenario.writePidFile(`${process.pid}\n`);
      await assert.rejects(scenario.server.stop(100, { startupTimeout: 300 }), (error: unknown) => {
        assert.match(String(error), /not ready within 300 ms.*no stop signal.*no longer waits/s);
        assert.match(String(error),
          written ? new RegExp(`may still run as process ${process.pid};`) : /may still start;/);
        assert.match(String(error), /; "pg_ctl" stop -D ".+" -m fast ends it\.$/);
        return true;
      });
      assert.deepEqual(scenario.commands, []);
      assert.ok(scenario.pgCtl.stderr.destroyed,
        "the wrapper's end of the pipe is closed, so Node can exit");
      assert.ok(!scenario.server.exited(), "nothing reported an end");
      assert.ok(!scenario.server.processesEnded(), "the directory must be kept");
    });
  }
});

test("releases, in the failed start's cleanup, a server whose identity it cannot confirm", async () => {
  await withScenario({
    confirmIdentity: () => Promise.resolve("psql did not finish within 300 ms"),
  }, async scenario => {
    await ready(scenario);
    await assert.rejects(scenario.server.stop(300, {}), (error: unknown) => {
      assert.match(String(error),
        /could not confirm .* psql did not finish within 300 ms\. The wrapper no longer waits for its end\./);
      assert.match(String(error), new RegExp(`may still run as process ${process.pid};`));
      return true;
    });
    assert.deepEqual(scenario.commands, []);
    assert.ok(scenario.pgCtl.stderr.destroyed,
      "the wrapper's end of the pipe is closed, so Node can exit");
    assert.ok(!scenario.server.exited(), "nothing reported an end");
    assert.ok(!scenario.server.processesEnded(), "the directory must be kept");
  });
});

test("returns an end that comes while the failed start's cleanup gives up on a server", async () => {
  // The last process ends just before the wait for readiness runs out, and the slow log delays the end's report, so
  // the cleanup gives up on a server whose pipe has already closed.
  await withScenario({ slowLog: 1000 }, async scenario => {
    setTimeout(() => scenario.endProcesses(), 150);
    assert.deepEqual(await scenario.server.stop(100, { startupTimeout: 300 }), unknown);
    assert.ok(scenario.server.processesEnded());
  });
});

test("returns an end that makes the identity query fail, instead of failing", async () => {
  let crash = (): void => {};
  await withScenario({
    confirmIdentity: () => {
      crash();
      return Promise.resolve("server closed the connection unexpectedly");
    },
  }, async scenario => {
    await ready(scenario);
    // The postmaster crashes during the query: it leaves postmaster.pid behind, and its processes end.
    crash = () => setTimeout(() => scenario.endProcesses(), 100);
    assert.deepEqual(await scenario.server.stop(1000), unknown);
    assert.deepEqual(scenario.commands, []);
    assert.ok(scenario.server.processesEnded());
  });
});

test("returns the end of a crashed server that is reported only after the identity query's grace", async () => {
  let crash = (): void => {};
  // Reading the log, which the report of the end does twice, outlasts the second that the stop grants the end.
  await withScenario({
    slowLog: 1500,
    confirmIdentity: () => {
      crash();
      return Promise.resolve("server closed the connection unexpectedly");
    },
  }, async scenario => {
    await ready(scenario);
    // The crashed postmaster leaves postmaster.pid behind, and its processes end during the query.
    crash = () => scenario.endProcesses();
    assert.deepEqual(await scenario.server.stop(1000), unknown);
    assert.deepEqual(scenario.commands, []);
  });
});

test("counts a removed postmaster.pid as the end when the identity query fails while another process holds the pipe", async () => {
  await withScenario({
    confirmIdentity: () => Promise.resolve("connection refused"),
  }, async scenario => {
    await ready(scenario);
    // The server ends on its own, and the pipe stays open.
    await scenario.removePidFile();
    assert.deepEqual(await scenario.server.stop(1000), unknown);
    assert.deepEqual(scenario.commands, []);
    assert.ok(scenario.pgCtl.stderr.destroyed,
      "the wrapper's end of the pipe is closed, so Node can exit");
    assert.ok(!scenario.server.processesEnded(), "the directory must be kept");
  });
});

test("waits instead of failing when a later pg_ctl stop cannot be started after a signal went out", async () => {
  await withScenario({
    // The fast signal is sent, but the shutdown takes longer than its step; then pg_ctl cannot be started.
    stop: mode =>
      mode === "fast" ? Promise.resolve(0) : Promise.reject(new Error("spawn pg_ctl ENOENT")),
  }, async scenario => {
    await ready(scenario);
    assert.equal(await scenario.server.stop(200), undefined);
    await scenario.removePidFile();
    scenario.endProcesses();
    assert.deepEqual(await ended(scenario.server), { code: 0, signal: null });
  });
});

test("does not count an end as its own when its pg_ctl stop could not be started", async () => {
  let problem: string | undefined;
  await withScenario({
    confirmIdentity: () => Promise.resolve(problem),
    stop: () => Promise.reject(new Error("spawn pg_ctl ENOENT")),
  }, async scenario => {
    await ready(scenario);
    await assert.rejects(scenario.server.stop(1000), /ENOENT/);
    assert.ok(!scenario.server.exited());
    // No signal went out, so a later stop asks for the identity again.
    problem = "another server answers on the port";
    await assert.rejects(scenario.server.stop(1000), /could not confirm/);
    assert.deepEqual(scenario.commands, ["stop -m fast"]);
    // A shutdown that something else completes.
    await scenario.removePidFile();
    scenario.endProcesses();
    assert.deepEqual(await ended(scenario.server), unknown);
  });
});

test("fails, and asks for the identity again, when neither pg_ctl stop sent its signal", async () => {
  let identityQueries = 0;
  await withScenario({
    confirmIdentity: () => {
      identityQueries++;
      return Promise.resolve(undefined);
    },
    stop: () => Promise.resolve(1),
  }, async scenario => {
    await ready(scenario);
    await assert.rejects(scenario.server.stop(100),
      /sent the server no stop signal: pg_ctl stop -m immediate exited with code 1/);
    assert.ok(!scenario.server.exited());
    assert.deepEqual(scenario.commands, ["stop -m fast", "stop -m immediate"]);
    await assert.rejects(scenario.server.stop(100), /no stop signal/);
    assert.equal(identityQueries, 2);
  });
});

test("counts a shutdown that ends just after its step as the stop's", async () => {
  await withScenario({
    stop: async (_mode, scenario) => {
      // The fast shutdown removes postmaster.pid before its step of 300 ms runs out, and its last process exits after
      // the step, within the second wait that a removed postmaster.pid grants. The file is gone before pg_ctl
      // returns: removed from a timer, it could still be in the middle of its removal when a stalled machine lets both
      // timers fire together, and the step would read it. The end comes 150 ms after the step's deadline and at least
      // 150 ms before the second one, an order that Node keeps for expired timers however late they fire.
      await scenario.removePidFile();
      setTimeout(() => scenario.endProcesses(), 450);
      return 0;
    },
  }, async scenario => {
    await ready(scenario);
    assert.deepEqual(await scenario.server.stop(300), { code: 0, signal: null });
    assert.equal(scenario.commands.filter(command => command.startsWith("stop")).join(","),
      "stop -m fast");
  });
});

test("decides the end only once pg_ctl stop reported whether it sent its signal", async () => {
  for (const [sent, expected] of [[0, { code: 0, signal: null }], [1, unknown]] as const) {
    await withScenario({
      stop: async (_mode, scenario) => {
        // The server is gone before pg_ctl reports its result.
        await scenario.removePidFile();
        scenario.endProcesses();
        await delay(100);
        return sent;
      },
    }, async scenario => {
      await ready(scenario);
      assert.deepEqual(await scenario.server.stop(1000), expected, `pg_ctl stop exit code ${sent}`);
    });
  }
});

test("settles as unknown when another process keeps the pipe open after the server ended", async () => {
  await withScenario({
    stop: async (_mode, scenario) => {
      await scenario.removePidFile();
      return 0;
    },
  }, async scenario => {
    await ready(scenario);
    assert.deepEqual(await scenario.server.stop(300), unknown);
    assert.ok(scenario.pgCtl.stderr.destroyed,
      "the wrapper's end of the pipe is closed, so Node can exit");
    assert.ok(!scenario.server.processesEnded(),
      "the start's cleanup must not delete the directory");
  });
});

test("counts a failed read of the pipe as no end, and leaves the end to the stop", async () => {
  await withScenario({
    stop: async (_mode, scenario) => {
      await scenario.removePidFile();
      return 0;
    },
  }, async scenario => {
    await ready(scenario);
    // The error closes the wrapper's end of the pipe; the server's processes may still run.
    scenario.pgCtl.stderr.destroy(new Error("read EIO"));
    await delay(100);
    assert.ok(!scenario.server.exited(), "a failed read is no end of the server");
    assert.ok(!scenario.server.processesEnded(),
      "the start's cleanup must not delete the directory");
    assert.deepEqual(await scenario.server.stop(300), unknown);
    assert.ok(!scenario.server.processesEnded());
  });
});

test("ends at once when pg_ctl cannot be started", async () => {
  await withScenario({
    started: pgCtl => pgCtl.fail(new Error("spawn pg_ctl ENOENT")),
  }, async scenario => {
    assert.deepEqual(await ended(scenario.server), unknown);
    assert.match(String(scenario.server.spawnError()), /ENOENT/);
  });
});

test("keeps Node alive while a server process holds the pipe, and lets it exit after the end", async () => {
  const directory = await mkdtemp(join(tmpdir(), "portable-postgres-windows-server-"));
  try {
    // "pg_ctl" is a Node process that starts a detached one, which inherits its error output, writes its own process
    // ID as the postmaster's, and lives for 1.5 s; then "pg_ctl" exits. Nothing else keeps the child process alive.
    const server = `setTimeout(() => {}, 1500);`;
    const pgCtl = [
      `const { spawn } = require("node:child_process");`,
      `const { writeFileSync } = require("node:fs");`,
      `const server = spawn(process.execPath, ["-e", ${JSON.stringify(server)}],`,
      `  { stdio: ["ignore", "ignore", "inherit"], detached: true });`,
      `writeFileSync(process.argv[1], server.pid + "\\n/data\\n0\\n0\\n\\n\\n\\nready   \\n");`,
      `server.unref();`,
    ].join("\n");
    const module = (name: string): string =>
      pathToFileURL(join(import.meta.dirname, "..", "src", name)).href;
    const child = [
      `import { spawn } from "node:child_process";`,
      `import { mkdirSync } from "node:fs";`,
      `import { join } from "node:path";`,
      `import { ServerLog } from ${JSON.stringify(module("server.ts"))};`,
      `import { startWindowsServer } from ${JSON.stringify(module("windows-server.ts"))};`,
      `const directory = process.argv[1];`,
      `const data = join(directory, "data");`,
      `mkdirSync(data);`,
      `const server = startWindowsServer({`,
      `  pgCtl: "pg_ctl", dataDirectory: data, invariants: [], environment: {},`,
      `  log: new ServerLog(join(directory, "server.log"), undefined, { follow: true }),`,
      `  confirmIdentity: () => Promise.resolve(undefined),`,
      `  processes: {`,
      `    start: () => spawn(process.execPath, ["-e", ${JSON.stringify(pgCtl)},`,
      `      join(data, "postmaster.pid")], { stdio: ["ignore", "ignore", "pipe"] }),`,
      `    run: () => Promise.resolve({ code: 1, output: "" }),`,
      `  },`,
      `});`,
      `void server.exit.then(exit => console.log(JSON.stringify(exit)));`,
    ].join("\n");
    const started = Date.now();
    const node = spawn(process.execPath, ["--input-type=module", "-e", child, directory], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    node.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        node.kill();
        reject(new Error("Node did not exit within 30 s of the server's end"));
      }, 30_000);
    });
    const [code] = await Promise.race([
      new Promise<[number | null]>(resolve => node.once("close", exitCode => resolve([exitCode]))),
      late,
    ]).finally(() => clearTimeout(timer));
    const elapsed = Date.now() - started;
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(output), unknown);
    assert.ok(elapsed >= 1400, `Node exited after ${elapsed} ms, while the server still ran`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("stops a server that it took over without its pipe, with exit code 0 once postmaster.pid is gone", async () => {
  await withScenario({ adopt: true }, async scenario => {
    assert.deepEqual(await scenario.server.stop(1000), { code: 0, signal: null });
    assert.deepEqual(scenario.commands, ["stop -m fast"]);
  });
});

test("reports the end of a server that it took over when postmaster.pid goes, with an unknown status", async () => {
  await withScenario({ adopt: true }, async scenario => {
    await delay(300);
    assert.ok(!scenario.server.exited());
    await scenario.removePidFile();
    assert.deepEqual(await ended(scenario.server), unknown);
    assert.ok(scenario.server.processesEnded());
  });
});

test("sends nothing to a server that it took over while it cannot confirm the identity", async () => {
  await withScenario({
    adopt: true,
    confirmIdentity: () => Promise.resolve("password authentication failed"),
  }, async scenario => {
    await assert.rejects(scenario.server.stop(300),
      /could not confirm that the server on its port is its own: password authentication failed/);
    assert.deepEqual(scenario.commands, []);
    assert.ok(!scenario.server.exited());
  });
});

test(
  "ends a server that it took over once a stop sees postmaster.pid gone, also within a step shorter than its polling",
  async () => {
    await withScenario({ adopt: true }, async scenario => {
      assert.deepEqual(await scenario.server.stop(10), { code: 0, signal: null });
    });
  },
);

test("only waits in a later stop of a server that it took over and already signalled", async () => {
  // The postmaster crashed after the fast signal and left postmaster.pid behind, so pg_ctl found no process for the
  // immediate one.
  await withScenario({
    adopt: true,
    stop: mode => Promise.resolve(mode === "fast" ? 0 : 1),
  }, async scenario => {
    assert.equal(await scenario.server.stop(50), undefined);
    assert.deepEqual(scenario.commands, ["stop -m fast", "stop -m immediate"]);
    assert.equal(await scenario.server.stop(50), undefined);
    assert.deepEqual(scenario.commands, ["stop -m fast", "stop -m immediate"]);
  });
});
