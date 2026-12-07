/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The server process on Linux and macOS. The wrapper spawns `postgres` itself, holds its `ChildProcess`, and signals
 * only that process: SIGINT for a fast shutdown, then SIGQUIT for an immediate one. It never signals a process ID that
 * it read from a file. The server gets its own session, so an interrupt in the caller's terminal does not reach it.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { outputTailSize } from "./child.ts";
import { LineSplitter, TextTail } from "./util.ts";

/** How the server process ended. */
export interface ServerExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** The server's output: appended to `server.log`, kept as a tail for errors, and passed to `onLog`. */
export class ServerLog {
  readonly #stream: WriteStream;
  readonly #tail = new TextTail(outputTailSize);
  readonly #onLog: ((line: string) => void) | undefined;
  readonly #open = new Set<Promise<void>>();

  constructor(path: string, onLog: ((line: string) => void) | undefined) {
    this.#stream = createWriteStream(path, { flags: "a", mode: 0o600 });
    // A failed write must not crash the caller's process; the tail and onLog still get every line.
    this.#stream.on("error", () => {});
    this.#onLog = onLog;
  }

  /** Copies one output stream of the server until it ends; `onLine` sees every line first. */
  attach(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
    const lines = new LineSplitter(line => {
      onLine(line);
      this.#tail.append(line + "\n");
      this.#onLog?.(line);
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    stream.on("data", (chunk: Buffer) => {
      this.#stream.write(chunk);
      lines.write(chunk);
    });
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

  /** Waits for the attached streams, at most `timeout` milliseconds, then closes `server.log`. */
  async close(timeout = 1000): Promise<void> {
    await Promise.race([Promise.all(this.#open), delay(timeout, undefined, { ref: false })]);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#stream.end(resolve);
    await promise;
  }
}

/** A spawned server process and the facts about it that the start sequence and the handle need. */
export interface ServerProcess {
  readonly child: ChildProcess;
  /** Settles when the process ends; never rejects. */
  readonly exit: Promise<ServerExit>;
  /** Whether the process has ended. */
  readonly exited: () => boolean;
  /** Whether the server reported that another process holds its port. */
  readonly portTaken: () => boolean;
  /** Why the process could not be spawned, if it could not. */
  readonly spawnError: () => Error | undefined;
}

/** Starts `postgres -D <data> <invariants>` with the given environment. */
export function spawnServer(
  postgres: string,
  dataDirectory: string,
  invariants: readonly string[],
  environment: Readonly<Record<string, string>>,
  log: ServerLog,
): ServerProcess {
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
  return {
    child,
    exit,
    exited: () => ended,
    portTaken: () => portTaken,
    spawnError: () => spawnError,
  };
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

/** The process ID and status line of `postmaster.pid`, or `undefined` while it is missing or incomplete. */
export async function readPostmasterStatus(
  dataDirectory: string,
): Promise<{ pid: number; status: string } | undefined> {
  let text: string;
  try {
    text = await readFile(join(dataDirectory, "postmaster.pid"), "utf8");
  } catch {
    return undefined;
  }
  return parsePostmasterStatus(text);
}

/**
 * Reads the first line (the process ID) and the eighth line (the status, padded with spaces, which is "ready" once
 * the server accepts connections) of `postmaster.pid`.
 */
export function parsePostmasterStatus(text: string): { pid: number; status: string } | undefined {
  const lines = text.split("\n");
  const pid = Number(lines[0]);
  const status = lines[7]?.trim();
  if (!Number.isInteger(pid) || pid <= 0 || status === undefined || status === "") return undefined;
  return { pid, status };
}

/**
 * Stops the server: a fast shutdown, and an immediate one when the fast one does not end the process within
 * `stepTimeout`. Returns how the process exited, or `undefined` when it still runs. Both shutdowns end the server
 * with exit code 0, so callers treat any other exit as a failure.
 */
export async function stopServerProcess(
  server: ServerProcess,
  stepTimeout: number,
): Promise<ServerExit | undefined> {
  for (const signal of ["SIGINT", "SIGQUIT"] as const) {
    if (server.exited()) return server.exit;
    try {
      server.child.kill(signal);
    } catch {
      // The process ended in the meantime.
    }
    const exit = await waitForExit(server, stepTimeout);
    if (exit !== undefined) return exit;
  }
  return undefined;
}

/** Closes `server.log` once the server ends, after a stop that could not prove the end; the server may still write. */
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
