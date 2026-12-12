/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The server process. On Linux and macOS the wrapper spawns `postgres` itself, holds its `ChildProcess`, and signals
 * only that process: SIGINT for a fast shutdown, then SIGQUIT for an immediate one. It never signals a process ID that
 * it read from a file. The server gets its own session, so an interrupt in the caller's terminal does not reach it.
 * On Windows the server starts through `pg_ctl` (`windows-server.ts`).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { outputTailSize } from "./child.ts";
import { LineSplitter, TextTail } from "./util.ts";

/** How the server process ended. */
export interface ServerExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** How often a followed `server.log` is read. */
const followInterval = 200;

/**
 * The server's output: appended to `server.log`, kept as a tail for errors, and passed to `onLog`. With `follow`,
 * the server writes `server.log` itself (on Windows, where `pg_ctl -l` hands it the file), and the log reads what is
 * new in it. An attached stream, such as `pg_ctl`'s errors, then reaches only the tail and `onLog`: another handle
 * on the file kept `cmd.exe` from opening it for the server.
 */
export class ServerLog {
  readonly path: string;
  readonly #stream: WriteStream | undefined;
  readonly #tail = new TextTail(outputTailSize);
  readonly #onLog: ((line: string) => void) | undefined;
  readonly #open = new Set<Promise<void>>();
  readonly #watchers = new Set<(line: string) => void>();
  readonly #followed: LineSplitter | undefined;
  #offset = 0;
  #reading: Promise<void> = Promise.resolve();
  /** Reads that are queued or running. */
  #queued = 0;
  readonly #timer: NodeJS.Timeout | undefined;

  constructor(
    path: string,
    onLog: ((line: string) => void) | undefined,
    options: { follow?: boolean } = {},
  ) {
    this.path = path;
    this.#onLog = onLog;
    if (options.follow === true) {
      this.#followed = new LineSplitter(line => this.#line(line));
      this.#timer = setInterval(() => {
        // A read that has not finished yet reads what is new; another one would only queue up behind it.
        if (this.#queued === 0) void this.refresh();
      }, followInterval).unref();
    } else {
      this.#stream = createWriteStream(path, { flags: "a", mode: 0o600 });
      // A failed write must not crash the caller's process; the tail and onLog still get every line.
      this.#stream.on("error", () => {});
    }
  }

  /** Sees every line of the server's output, also those of a followed file. */
  watch(onLine: (line: string) => void): void {
    this.#watchers.add(onLine);
  }

  /** Reads what is new in a followed `server.log` now; does nothing for a written one. */
  refresh(): Promise<void> {
    const followed = this.#followed;
    if (followed === undefined) return Promise.resolve();
    // One read at a time, in order; a failed read leaves the offset, so the next one tries again.
    this.#queued++;
    this.#reading = this.#reading.then(() => this.#readNew(followed)).catch(() => {}).finally(
      () => {
        this.#queued--;
      },
    );
    return this.#reading;
  }

  /** Passes what the server appended to `server.log` since the last read to the line splitter. */
  async #readNew(followed: LineSplitter): Promise<void> {
    let handle;
    try {
      // Opened for each read: an open handle would keep Windows from deleting the directory.
      handle = await open(this.path, "r");
    } catch {
      return;
    }
    try {
      // Up to the size at the start: a server that writes faster than the lines are passed on cannot keep one read
      // going, and the next read takes the rest.
      const { size } = await handle.stat();
      const buffer = Buffer.alloc(64 * 1024);
      while (this.#offset < size) {
        const length = Math.min(buffer.length, size - this.#offset);
        const { bytesRead } = await handle.read(buffer, 0, length, this.#offset);
        if (bytesRead === 0) break;
        this.#offset += bytesRead;
        followed.write(buffer.subarray(0, bytesRead));
      }
    } finally {
      await handle.close();
    }
  }

  #line(line: string): void {
    for (const watcher of this.#watchers) watcher(line);
    this.#tail.append(line + "\n");
    this.#onLog?.(line);
  }

  /** Copies one output stream until it ends, to `server.log` unless following it; `onLine` sees each line first. */
  attach(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
    const lines = new LineSplitter(line => {
      onLine(line);
      this.#line(line);
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    stream.on("data", (chunk: Buffer) => {
      this.#stream?.write(chunk);
      lines.write(chunk);
    });
    // A read error must not end the caller's process; the stream closes after it, and the server's own control
    // decides what that means.
    stream.on("error", () => {});
    stream.once("close", () => {
      lines.end();
      resolve();
    });
    this.#open.add(promise);
    void promise.then(() => this.#open.delete(promise));
  }

  tail(): string {
    return this.#tail.toString();
  }

  /** Waits for the attached streams, at most `timeout` milliseconds, then closes `server.log` or stops following it. */
  async close(timeout = 1000): Promise<void> {
    await Promise.race([Promise.all(this.#open), delay(timeout, undefined, { ref: false })]);
    if (this.#followed !== undefined) {
      clearInterval(this.#timer);
      await this.refresh();
      this.#followed.end();
      return;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#stream?.end(resolve);
    await promise;
  }
}

/** A started server and the facts about it that the start sequence and the handle need. */
export interface ServerProcess {
  /** Settles when the server ends; never rejects. */
  readonly exit: Promise<ServerExit>;
  /** Whether the server has ended. */
  readonly exited: () => boolean;
  /**
   * Whether every process of the server has ended, so that nothing uses its directory any more. True after any end
   * on Linux and macOS, where the postmaster's end is the child's; on Windows only after an observed end, not after
   * a stop that gave up waiting for another process (`windows-server.ts`).
   */
  readonly processesEnded: () => boolean;
  /** Whether the server reported that another process holds its port. */
  readonly portTaken: () => boolean;
  /** Why the server could not be started, if it could not. */
  readonly spawnError: () => Error | undefined;
  /** Whether the process ID in `postmaster.pid` is this server's. */
  readonly ownsPid: (pid: number) => boolean;
  /**
   * A fast shutdown, then an immediate one when the fast one does not end the server within `stepTimeout`. Resolves
   * how the server exited, or `undefined` when it still runs. Both shutdowns end the server with exit code 0, so
   * callers treat any other exit as a failure, except an exit by SIGINT or SIGQUIT on Linux and macOS: the stop's own
   * signal reached a postmaster that had not yet installed its handlers (`postmaster.c`), early in its start and
   * before it started any other process. Rejects, without stopping anything, when no stop signal went out: on
   * Windows, when the server's identity cannot be confirmed or `pg_ctl stop` sends nothing.
   * `final` comes from the cleanup of a failed start, which has no handle to try again with; it changes the stop on
   * Windows only.
   */
  readonly stop: (stepTimeout: number, final?: FinalStop) => Promise<ServerExit | undefined>;
}

/**
 * The stop of a failed start's cleanup, the last one the wrapper makes. On Windows, where it sends no stop signal, it
 * gives the server up, so that Node can exit, and its error says how to end the server.
 */
export interface FinalStop {
  /**
   * Given for a server that has not been ready yet: on Windows the stop first waits that long, and at least one step,
   * for it to become ready, because only a ready server can confirm its identity.
   */
  readonly startupTimeout?: number | undefined;
}

/** Starts `postgres -D <data> <invariants>` with the given environment. */
export function spawnServer(
  postgres: string,
  dataDirectory: string,
  invariants: readonly string[],
  environment: Readonly<Record<string, string>>,
  log: ServerLog,
): ServerProcess & { readonly child: ChildProcess } {
  // Typed as a plain ChildProcess: a spawn that runs out of file descriptors returns without the output streams
  // that the type of this call promises (they are undefined, not even null), and reports the error a tick later.
  const child: ChildProcess = spawn(postgres, ["-D", dataDirectory, ...invariants], {
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
    windowsHide: true,
  });
  let ended = false;
  let portTaken = false;
  let spawnError: Error | undefined;
  const { promise: exit, resolve } = Promise.withResolvers<ServerExit>();
  // "close" comes after the process has ended and its output has been read, so a line that explains the exit,
  // such as a taken port, is never missed.
  child.once("close", (code, signal) => {
    ended = true;
    resolve({ code, signal });
  });
  child.on("error", error => {
    // After a successful spawn, "error" only reports a signal that could not be delivered, and the process may
    // still run: the stop's wait decides. Only a failed spawn, which has no process ID, ends the process here.
    if (child.pid !== undefined) return;
    spawnError = error;
    ended = true;
    resolve({ code: null, signal: null });
  });
  const watch = (line: string): void => {
    if (reportsTakenPort(line)) portTaken = true;
  };
  if (child.stdout) log.attach(child.stdout, watch);
  if (child.stderr) log.attach(child.stderr, watch);
  const server: ServerProcess & { readonly child: ChildProcess } = {
    child,
    exit,
    exited: () => ended,
    processesEnded: () => ended,
    portTaken: () => portTaken,
    spawnError: () => spawnError,
    ownsPid: pid => pid === child.pid,
    stop: async stepTimeout => {
      for (const signal of ["SIGINT", "SIGQUIT"] as const) {
        if (ended) return exit;
        try {
          child.kill(signal);
        } catch {
          // The process ended in the meantime.
        }
        const result = await waitForExit(server, stepTimeout);
        if (result !== undefined) return result;
      }
      return undefined;
    },
  };
  return server;
}

/**
 * Whether a line of the server's output reports that another process holds the port. PostgreSQL adds this hint
 * only to a bind that failed with EADDRINUSE, whose text comes from the C library and differs: "Address already in
 * use" with glibc and on macOS, "Address in use" with musl. Only a taken port is worth another try: an address
 * that the host lacks fails on every port.
 */
export function reportsTakenPort(line: string): boolean {
  return /HINT:\s+Is another postmaster already running on port \d+\?/.test(line);
}

/** The lines of `postmaster.pid` that the wrapper reads, as far as the server has written them. */
export interface PostmasterLines {
  /** The first line: the postmaster's process ID, written long before the status. */
  readonly pid: number | undefined;
  /**
   * The eighth line without its padding: "ready" once the server accepts connections, "stopping" during a
   * shutdown.
   */
  readonly status: string | undefined;
}

/**
 * Reads `postmaster.pid`: "missing" once the server has removed it, as at the end of a shutdown that completed;
 * otherwise what of it is written. A file that exists but cannot be read counts as one with nothing written yet.
 */
export async function readPostmasterFile(
  dataDirectory: string,
): Promise<"missing" | PostmasterLines> {
  let text = "";
  try {
    text = await readFile(join(dataDirectory, "postmaster.pid"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
  }
  return parsePostmasterFile(text);
}

/** Reads the process ID and the status from the text of `postmaster.pid`. */
export function parsePostmasterFile(text: string): PostmasterLines {
  const lines = text.split("\n");
  const pid = Number(lines[0]);
  const status = lines[7]?.trim();
  return {
    pid: Number.isInteger(pid) && pid > 0 ? pid : undefined,
    status: status === undefined || status === "" ? undefined : status,
  };
}

/** The process ID and status line of `postmaster.pid`, or `undefined` while it is missing or incomplete. */
export async function readPostmasterStatus(
  dataDirectory: string,
): Promise<{ pid: number; status: string } | undefined> {
  const file = await readPostmasterFile(dataDirectory);
  return file === "missing" ? undefined : complete(file);
}

/** The process ID and status line of the text of `postmaster.pid`, or `undefined` while it is incomplete. */
export function parsePostmasterStatus(text: string): { pid: number; status: string } | undefined {
  return complete(parsePostmasterFile(text));
}

function complete({ pid, status }: PostmasterLines): { pid: number; status: string } | undefined {
  return pid === undefined || status === undefined ? undefined : { pid, status };
}

/** Closes `server.log` once the server ends: until then the server may still write to it. */
export async function closeLogOnExit(server: ServerProcess, log: ServerLog): Promise<void> {
  await server.exit;
  await log.close();
}

/** Waits up to `timeout` milliseconds for the process to end. */
export async function waitForExit(
  server: ServerProcess,
  timeout: number,
): Promise<ServerExit | undefined> {
  const controller = new AbortController();
  try {
    return await Promise.race([
      server.exit,
      // Cancelling the timer rejects its promise; that is the normal end, not an error.
      delay(timeout, undefined, { signal: controller.signal }).then(() => undefined,
        () => undefined),
    ]);
  } finally {
    controller.abort();
  }
}
