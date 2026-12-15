/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The server on Windows. It starts through `pg_ctl`, because `postgres` refuses an administrator's token and `pg_ctl`
 * drops it. `pg_ctl` also delivers the stop signals, through a pipe that it finds by the process ID in
 * `postmaster.pid`, so the wrapper confirms the server's identity right before it stops it. That pipe is PostgreSQL's
 * own (`pgsignal_<pid>`), so a process ID that another program reuses has no such pipe and receives no signal.
 *
 * Windows gives the wrapper no handle of the server, but an end that it can observe: the pipe of `pg_ctl`'s error
 * output. `pg_ctl`, the `cmd.exe` that runs the server and waits for it, and every process of the server inherit its
 * write end (`CreateProcess` with inherited handles in `pg_ctl.c` and `launch_backend.c`). The wrapper's end of the
 * pipe therefore ends when the last of them has ended, also a backend that outlives a crashed postmaster. Until then
 * the open pipe keeps Node alive, as the server's child process does on Linux and macOS. A process that inherited the
 * pipe without belonging to the server, such as one that another thread of this process started at the same moment
 * as `pg_ctl`, keeps it open too: after a shutdown that something else started, the end is then reported, and Node
 * released, only when that process ends, or when a `stop()` finds `postmaster.pid` removed (see `stop`).
 *
 * The rules that this control keeps:
 * - Exit code 0 only when the wrapper's own `pg_ctl stop` sent its signal, every process has ended, and the server
 *   removed `postmaster.pid` without logging `abnormal database system shutdown`. The postmaster removes the file on
 *   every exit, also on the exit with code 1 after a crash during the shutdown, which it announces with that line;
 *   only a postmaster that was killed or crashed itself leaves the file behind. Any other end has an unknown exit
 *   status, and `stop()` keeps the instance directory.
 * - Every process has ended (`processesEnded`) only once the pipe has closed, so the start's cleanup does not delete
 *   a directory that another process may still use. A failed read also closes the wrapper's end, but ends nothing:
 *   the end is then the stop's to decide, by `postmaster.pid`.
 * - No stop signal without a confirmed identity. A refused stop sends nothing, and a later one tries again, unless the
 *   query failed because the server had ended: then the stop returns that end.
 * - A server that a failed start's cleanup sends no stop signal, because it never sees it ready or cannot confirm its
 *   identity, is left running and released: the wrapper no longer waits for its end, which the error that names its
 *   process ID leaves to the caller.
 * - `stop()` fails only while no stop signal has gone out. After one, the server is shutting down because of the
 *   wrapper, and the handle must not report that end as one that came on its own: a later `stop()` neither asks for
 *   the identity again nor fails because a further `pg_ctl stop` cannot be started, but waits for the end. After the
 *   immediate signal, a later `stop()` sends nothing more and only waits.
 * - `pg_ctl`'s own output is in the log before the end is reported: the pipe carries it and ends after it.
 *
 * The control can also take over a server that runs already but whose `pg_ctl start` another process ran, such as a
 * supervisor that has ended (`adoptWindowsServer`). No pipe reports that server's end, so its end, and that of every
 * one of its processes, is the removal of `postmaster.pid`, which the postmaster makes when it exits, after its
 * other processes. A postmaster that was killed or crashed leaves the file, so its end is never reported, and a stop
 * fails, because the identity query fails while the file remains. For the same reason only the stop() that sent the
 * first signal sends any: a later one only waits, since its signal could reach a process that reuses the ID of a
 * postmaster that crashed meanwhile.
 */
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { run, type RunResult } from "./child.ts";
import {
  type FinalStop,
  readPostmasterFile,
  readPostmasterStatus,
  reportsTakenPort,
  type ServerExit,
  type ServerLog,
  type ServerProcess,
  waitForExit,
} from "./server.ts";
import { describeError } from "./util.ts";

/** The running `pg_ctl start`, as the server control sees it. */
export interface PgCtlStart {
  /** `undefined` when `pg_ctl` could not be started. */
  readonly pid?: number | undefined;
  /** `pg_ctl`'s standard error; missing only when `pg_ctl` could not be started. */
  readonly stderr: Readable | null | undefined;
  readonly on: (event: "error", listener: (error: Error) => void) => unknown;
}

/** How the server control runs `pg_ctl`. Tests replace it. */
export interface PgCtlProcesses {
  /** Starts `pg_ctl start` with the given arguments; its standard error is a pipe. */
  readonly start: (args: readonly string[]) => PgCtlStart;
  /** Runs another `pg_ctl` command to its end and resolves its exit code and output; rejects when it cannot start. */
  readonly run: (
    args: readonly string[],
    timeout: number,
  ) => Promise<Pick<RunResult, "code" | "output">>;
}

/** The `pg_ctl` at `path`, run with `environment`. */
export function pgCtlProcesses(
  path: string,
  environment: Readonly<Record<string, string>>,
): PgCtlProcesses {
  return {
    start: args =>
      spawn(path, args, {
        env: environment,
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      }),
    run: (args, timeout) => run(path, args, { environment, timeout }),
  };
}

/** How often a stop looks at `postmaster.pid` while a start may still bring the server up. */
const startPollInterval = 50;

/** How often the control of a server that it took over looks whether `postmaster.pid` is gone. */
const adoptedPollInterval = 100;

/**
 * How long a `pg_ctl` command that only sends a signal, or reports the status, may take. Not bounded by the stop's
 * step: `pg_ctl` waits up to a second for the server's signal pipe, and starting it takes time of its own, so a short
 * step would end it before it sends its signal.
 */
const commandTimeout = 10_000;

/**
 * How long a stop whose identity query failed waits for the pipe's close: a server that has just ended fails the query
 * too, and its last processes exit moments later.
 */
const endGrace = 1000;

/**
 * How the postmaster announces that it exits with code 1 after a crash during a shutdown (`postmaster.c`). The wrapper
 * sets `lc_messages` to C, so the line is in English. With `log_error_verbosity = verbose`, an error code comes before
 * the text. A backend can log the same text, for example through `RAISE LOG`; the wrapper then only reports an unknown
 * exit status and keeps the directory.
 */
const abnormalShutdownLine = /LOG:\s+(?:[0-9A-Z]{5}:\s+)?abnormal database system shutdown$/;

/** What the control of a Windows server needs. */
export interface WindowsServerOptions {
  readonly pgCtl: string;
  readonly dataDirectory: string;
  readonly environment: Readonly<Record<string, string>>;
  /** Follows the `server.log` that the server writes. */
  readonly log: ServerLog;
  /**
   * The identity query, which may take `timeout` milliseconds: `undefined` when the server on the port is this one,
   * otherwise why it is not.
   */
  readonly confirmIdentity: (timeout: number) => Promise<string | undefined>;
  /** Runs `pg_ctl`; the one at `pgCtl` by default. */
  readonly processes?: PgCtlProcesses | undefined;
}

/**
 * Starts the server on Windows: `pg_ctl start -W -D <data> -l <server.log> -o "<invariants>"`. `pg_ctl` runs the server
 * through `cmd.exe`, so `invariants` carries only the wrapper's own settings and the paths contain no `%`. With `-W`,
 * `pg_ctl` returns at once: the start sequence waits for the server itself, and the server's end is the pipe's.
 */
export function startWindowsServer(
  options: WindowsServerOptions & { readonly invariants: readonly string[] },
): ServerProcess {
  const processes = options.processes ?? pgCtlProcesses(options.pgCtl, options.environment);
  // pg_ctl's errors, and those of the cmd.exe that it runs, can come before the server writes its log, so they go to
  // the log's tail, which a failed start's error carries, and to onLog; not to server.log, which cmd.exe opens for the
  // server. Its standard output, which only says that it started the server, is ignored.
  const pgCtl = processes.start([
    "start",
    "-W",
    "-D",
    options.dataDirectory,
    "-l",
    options.log.path,
    "-o",
    options.invariants.join(" "),
  ]);
  return controlWindowsServer(options, processes, pgCtl);
}

/**
 * Takes over a server that runs already in `dataDirectory`, whose `pg_ctl start` another process ran; see the module's
 * description for how its end is found.
 */
export function adoptWindowsServer(options: WindowsServerOptions): ServerProcess {
  return controlWindowsServer(options,
    options.processes ?? pgCtlProcesses(options.pgCtl, options.environment), undefined);
}

/** The control of a server that `pgCtl` started, or one that it took over without the pipe when `pgCtl` is missing. */
function controlWindowsServer(
  options: WindowsServerOptions,
  processes: PgCtlProcesses,
  pgCtl: PgCtlStart | undefined,
): ServerProcess {
  const { dataDirectory, log } = options;
  const errors = pgCtl?.stderr ?? undefined;
  let portTaken = false;
  /** The server logged that a crash interrupted its shutdown; it then exits with code 1. */
  let abnormalShutdown = false;
  let spawnError: Error | undefined;
  /** How the server ended, decided once. */
  let result: ServerExit | undefined;
  let ended = false;
  /** The pipe has closed, or pg_ctl could not be started: nothing of the server runs. */
  let processesEnded = false;
  /** The wrapper's end of the pipe closed without the pipe's end: the stop closed it, or a read failed. */
  let released = false;
  // Read through a function in loops: callbacks change the result, which TypeScript's narrowing does not see.
  const decided = (): boolean => result !== undefined;
  const { promise: exit, resolve } = Promise.withResolvers<ServerExit>();
  const end = async (code: 0 | null): Promise<void> => {
    if (result !== undefined) return;
    result = { code, signal: null };
    // The log may still hold the line that explains the end, such as a taken port.
    await log.refresh();
    ended = true;
    resolve(result);
  };
  /**
   * Whether one of the wrapper's own `pg_ctl stop` commands sent its signal. Each command joins in before it runs, so
   * an end that comes while one still runs waits for its result.
   */
  let ownShutdown: Promise<boolean> = Promise.resolve(false);
  /** One of the wrapper's own `pg_ctl stop -m immediate` commands sent its signal. */
  let immediateSent = false;

  log.watch(line => {
    if (reportsTakenPort(line)) portTaken = true;
    if (abnormalShutdownLine.test(line)) abnormalShutdown = true;
  });
  /**
   * Every process of the server has ended: the end is exit code 0 when one of the wrapper's own `pg_ctl stop` commands
   * sent its signal and the server removed `postmaster.pid` without announcing an abnormal shutdown.
   */
  const processesGone = (): void => {
    processesEnded = true;
    void (async () => {
      const own = await ownShutdown;
      // The server writes server.log itself, so the line that announces an abnormal shutdown is read only now.
      await log.refresh();
      await end(
        own && !abnormalShutdown && await readPostmasterFile(dataDirectory) === "missing"
          ? 0
          : null,
      );
    })();
  };
  if (errors !== undefined) {
    // The log's listener comes first, so pg_ctl's last line is in the log before the end is decided.
    log.attach(errors, () => {});
    // A failed read closes the wrapper's end of the pipe as well, but the server's processes may still run, so it
    // counts as a release: the stop then decides the end by postmaster.pid.
    errors.once("error", () => {
      released = true;
    });
    errors.once("close", () => {
      // After a release the close ends no process, and the stop decides the end.
      if (!released) processesGone();
    });
  }
  // Without the pipe, the removal of postmaster.pid is the end. The timer keeps nothing alive: a stop that awaits the
  // end keeps Node alive with its own.
  let polling = false;
  const poller = pgCtl === undefined
    ? setInterval(() => {
      if (polling || processesEnded || released) return;
      polling = true;
      void readPostmasterFile(dataDirectory).then(file => {
        polling = false;
        if (file === "missing" && !processesEnded && !released) processesGone();
      }, () => {
        polling = false;
      });
    }, adoptedPollInterval).unref()
    : undefined;
  void exit.then(() => clearInterval(poller));
  pgCtl?.on("error", error => {
    // After a successful spawn, "error" ends nothing; only a failed spawn has no process ID.
    if (pgCtl.pid !== undefined) return;
    spawnError = error;
    processesEnded = true;
    errors?.destroy();
    void end(null);
  });

  /**
   * The postmaster's end without the pipe: it removes `postmaster.pid` when it exits, after all its children have
   * ended. `pg_ctl status` would only read the same file.
   */
  const postmasterEnded = async (): Promise<boolean> => {
    const gone = await readPostmasterFile(dataDirectory) === "missing";
    // Without the pipe, the removal is the end of every process, and the stop need not wait for the next poll.
    if (gone && pgCtl === undefined && !processesEnded && !released) processesGone();
    return gone;
  };

  /**
   * Gives up on a server that the wrapper cannot stop: nothing counts as ended, but the wrapper closes its end of the
   * pipe, so that Node can exit, and stops following the log, which no reported end will close. `pg_ctl` itself has
   * exited or exits in a moment: with -W it only launches the server, so only the pipe can keep Node alive.
   */
  const release = (): void => {
    released = true;
    clearInterval(poller);
    errors?.destroy();
    void log.close();
  };

  /** Ends with an unknown exit status a server whose end no pipe reports, and releases it. */
  const releaseEnded = async (): Promise<ServerExit> => {
    released = true;
    clearInterval(poller);
    await end(null);
    errors?.destroy();
    return exit;
  };

  /** The stop as `ServerProcess.stop` describes it; `stop` adds what the last one of a failed start needs. */
  const stopOnce = async (
    stepTimeout: number,
    startupTimeout: number | undefined,
  ): Promise<ServerExit | undefined> => {
    if (decided()) return exit;
    if (startupTimeout !== undefined) {
      // A start that is still running, ran out of time or was aborted may still bring the server up, and only a ready
      // server can confirm its identity. A server that shuts down because something else stopped it gets the identity
      // check anyway, which then names why the wrapper sends nothing.
      const wait = Math.max(startupTimeout, stepTimeout);
      const deadline = Date.now() + wait;
      for (;;) {
        if (decided()) return exit;
        const status = (await readPostmasterStatus(dataDirectory))?.status;
        if (status === "ready" || status === "stopping") break;
        if (Date.now() >= deadline) {
          if (await ownShutdown) break;
          throw new Error(
            `The server was not ready within ${wait} ms, so the wrapper could not confirm its identity and sent it `
              + "no stop signal.",
          );
        }
        // A referenced timer: Node must not exit while the caller awaits the stop.
        await delay(startPollInterval);
      }
    }
    // Confirmed until the first signal goes out, and no longer after it: a server that is shutting down accepts no
    // connections, so neither the immediate step nor a later stop() during the shutdown that the first one sent could
    // confirm it again, and only this user can start another server in the private instance directory. A stop that
    // sent nothing proves nothing about a later one, which asks again. The query gets a step of the stop: a start that
    // ran out of time because its own queries were too slow must still be able to stop its server.
    if (!await ownShutdown) {
      const problem = await options.confirmIdentity(stepTimeout);
      if (problem !== undefined) {
        // A server that has just ended fails the query too, for example one that crashed during the start's cleanup.
        // Its end is the stop's result: the pipe reports it moments later.
        const late = await waitForExit(server, endGrace);
        if (late !== undefined) return late;
        // A pipe that has closed is the end even when its report takes longer than the grace, for example while it
        // reads the log, and even when a crash left postmaster.pid behind.
        if (server.processesEnded()) return exit;
        // The server had written postmaster.pid, which it removes only when it has ended, while a process outside it
        // still holds the pipe (see above): that end is the stop's result, with an unknown exit status. The pipe may
        // also have closed just now, while its handler still reads postmaster.pid: that end is the real one.
        if (await postmasterEnded()) return server.processesEnded() ? exit : releaseEnded();
        throw new Error(
          "The wrapper sent the server no stop signal, because it could not confirm that the server on its port is "
            + `its own: ${problem}`,
        );
      }
    }
    // A server taken over without the pipe gets signals from one stop() only: a crash after them leaves postmaster.pid
    // behind unnoticed, so a later stop() could signal a process that reuses the postmaster's ID, and only waits.
    const signals = pgCtl !== undefined || !await ownShutdown;
    /** Why the last pg_ctl stop sent nothing. */
    let failure = "";
    for (const mode of ["fast", "immediate"]) {
      if (decided()) return exit;
      // After the immediate signal the steps only wait: PostgreSQL ignores another one and kills the processes that
      // remain after a few seconds itself (postmaster.c), and pg_ctl finds the postmaster through postmaster.pid, so a
      // signal that a much later stop() sent could reach a process that reuses the postmaster's ID after a crash.
      if (!immediateSent && signals) {
        // -W: pg_ctl only sends the signal, and the step waits for the pipe's end.
        const sent = processes.run(["stop", "-D", dataDirectory, "-m", mode, "-W"], commandTimeout);
        const earlier = ownShutdown;
        ownShutdown = Promise.all([earlier, sent.then(({ code }) => code === 0, () => false)])
          .then(([before, now]) => before || now);
        // A pg_ctl that cannot be started sent nothing. Before any signal went out, the stop fails and a later one
        // tries again; after one, the server is shutting down anyway, and the step waits for its end.
        try {
          const { code, output } = await sent;
          if (code === 0 && mode === "immediate") immediateSent = true;
          if (code !== 0) {
            failure = `pg_ctl stop -m ${mode} ${
              code === null ? "ended without an exit code" : `exited with code ${code}`
            }${output.trim() === "" ? "" : `: ${output.trim()}`}`;
          }
        } catch (error) {
          if (!await ownShutdown) throw error;
        }
      }
      const stopped = await waitForExit(server, stepTimeout);
      if (stopped !== undefined) return stopped;
      if (await postmasterEnded()) {
        // The server removes postmaster.pid just before its last processes exit, so the pipe gets another step.
        const late = await waitForExit(server, stepTimeout);
        if (late !== undefined) return late;
        // The pipe may have closed just now, while its handler still reads postmaster.pid: that end is the real one.
        if (processesEnded) return exit;
        // The pipe is still open: a process that the server started, or one that another thread of this process
        // started at the same moment as pg_ctl, inherited it. Whether such a process uses the directory is unknown,
        // so the end is too, and the wrapper closes its end of the pipe so that Node can exit.
        return releaseEnded();
      }
    }
    // Both steps waited, even when pg_ctl had sent nothing: the server may have ended on its own meanwhile, and that
    // end is the stop's result. A server that still runs without any signal sent is not shutting down, so the stop
    // fails, and a later one tries again.
    if (decided()) return exit;
    if (!await ownShutdown) {
      throw new Error(`The wrapper sent the server no stop signal: ${failure}`);
    }
    return undefined;
  };

  const stop = async (
    stepTimeout: number,
    final?: FinalStop,
  ): Promise<ServerExit | undefined> => {
    if (final === undefined) return stopOnce(stepTimeout, undefined);
    try {
      return await stopOnce(stepTimeout, final.startupTimeout);
    } catch (error) {
      // No stop signal went out, and no later stop will try again: the server's pipe would keep Node alive for as long
      // as the server runs, which nothing ends. An end that came meanwhile, for example while the stop read
      // postmaster.pid for the last time, is the stop's result instead.
      if (decided() || server.processesEnded()) return exit;
      const file = await readPostmasterFile(dataDirectory);
      if (decided() || server.processesEnded()) return exit;
      const pid = file === "missing" ? undefined : file.pid;
      release();
      const reason = describeError(error);
      throw new Error(
        `${reason}${
          /[.!?]$/.test(reason) ? "" : "."
        } The wrapper no longer waits for its end. It may still ${
          pid === undefined ? "start" : `run as process ${pid}`
        }; "${options.pgCtl}" stop -D "${dataDirectory}" -m fast ends it.`,
        { cause: error },
      );
    }
  };

  const server: ServerProcess = {
    exit,
    exited: () => ended,
    processesEnded: () => processesEnded,
    portTaken: () => portTaken,
    spawnError: () => spawnError,
    // The instance directory is new and only this user's, so its postmaster.pid is this server's.
    ownsPid: () => true,
    stop,
  };
  return server;
}
