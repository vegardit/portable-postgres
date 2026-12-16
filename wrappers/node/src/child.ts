/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Runs the installation's programs: argument arrays and never a shell, a controlled environment, a deadline, and
 * abort. On Linux and macOS every program gets its own process group, so that an interrupt sent to the caller's
 * terminal does not reach it, and a deadline can end the program together with the processes it started.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { delimiter, join } from "node:path";
import { LineSplitter, TextTail } from "./util.ts";

/** How much output a run keeps for error messages. */
export const outputTailSize = 16 * 1024;

/** The largest standard output that a run keeps whole, far above the few lines that the wrapper's queries print. */
const stdoutLimit = 1024 * 1024;

/**
 * How long a run keeps reading after it killed the program at its deadline. The output that the killed processes
 * left in the pipes arrives in this time; a process outside the program's group can keep the pipes open for longer.
 */
const drainTime = 1000;

const windows = process.platform === "win32";

/**
 * The environment of every program that the wrapper starts: only what the operating system needs, the
 * installation's programs first on `PATH`, messages in English, and an empty OpenSSL configuration, so that neither
 * the host's OpenSSL configuration nor a `PG*` variable of the caller can change what the programs do.
 */
export function childEnvironment(
  binDirectory: string,
  opensslConfiguration: string,
): Record<string, string> {
  const environment = hostEnvironment();
  if (windows) {
    const systemRoot = environment["SYSTEMROOT"] ?? "C:\\Windows";
    environment["PATH"] = [binDirectory, join(systemRoot, "System32"), systemRoot].join(delimiter);
    // pg_ctl and initdb run their commands through COMSPEC. Without it, pg_ctl runs "CMD", which Windows also looks
    // for in the current directory, so a cmd.exe placed there would run instead. Their commands need cmd.exe anyway.
    environment["COMSPEC"] = join(systemRoot, "System32", "cmd.exe");
  } else {
    environment["PATH"] = [binDirectory, "/usr/bin", "/bin"].join(delimiter);
  }
  environment["LC_ALL"] = "C";
  environment["OPENSSL_CONF"] = opensslConfiguration;
  return environment;
}

/**
 * The variables of this process that the operating system needs in every child: on Windows its directories and
 * temporary directories, elsewhere the temporary directory, and the time zone. The supervisor gets only these, so
 * that the programs it starts get the same environment as without it.
 */
export function hostEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of windows ? ["SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TZ"] : ["TMPDIR", "TZ"]) {
    const value = process.env[name];
    if (value !== undefined && value !== "") environment[name] = value;
  }
  return environment;
}

/**
 * Returns why initdb could not run from a path on Linux and macOS, or `undefined` when it could. It runs the programs of
 * its own directory through /bin/sh, with their resolved path in double quotes, where these characters keep their
 * meaning: a $(...) in the path would run as a command.
 */
export function shellPathProblem(path: string): string | undefined {
  return /["$`\\]/.test(path)
    ? 'contains ", $, ` or \\, and initdb passes it to a shell'
    : undefined;
}

export interface RunOptions {
  readonly environment: Readonly<Record<string, string>>;
  /** Written to standard input, which is then closed. */
  readonly input?: string | undefined;
  /** Milliseconds until the program and its process group are killed. */
  readonly timeout: number;
  readonly signal?: AbortSignal | undefined;
  /** Receives each line of standard output and standard error. */
  readonly onLine?: ((line: string) => void) | undefined;
  /**
   * Rewrites each line before `output` and `onLine` see it, to hide what the program prints but must not reveal.
   * `stdout` keeps the program's own text.
   */
  readonly redactLine?: ((line: string) => string) | undefined;
}

export interface RunResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  /** Standard output and standard error by line as they arrived, at most the last 16 KiB. */
  readonly output: string;
  /** The deadline ended the program. */
  readonly timedOut: boolean;
  /** The abort signal ended the program. */
  readonly aborted: boolean;
}

/**
 * Runs a program to its end. Rejects only when it cannot be started. `async`, because spawn throws at once for some
 * failures, which callers that are not async themselves, such as `pg_ctl`'s runner on Windows, must get as rejections.
 */
export async function run(
  program: string,
  args: readonly string[],
  options: RunOptions,
): Promise<RunResult> {
  const { promise, resolve, reject } = Promise.withResolvers<RunResult>();
  const child = spawn(program, args, {
    env: options.environment,
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    detached: !windows,
    windowsHide: true,
  });
  const output = new TextTail(outputTailSize);
  let stdout = "";
  let timedOut = false;
  let aborted = false;
  const onLine = (text: string): void => {
    const line = options.redactLine?.(text) ?? text;
    output.append(line + "\n");
    options.onLine?.(line);
  };
  const stdoutLines = new LineSplitter(onLine);
  const stderrLines = new LineSplitter(onLine);
  const stdoutDecoder = new TextDecoder();
  child.stdout?.on("data", (chunk: Buffer) => {
    if (stdout.length < stdoutLimit) stdout += stdoutDecoder.decode(chunk, { stream: true });
    stdoutLines.write(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => stderrLines.write(chunk));
  if (options.input !== undefined) {
    // A program that exits without reading its input closes the pipe; that is not an error of the run.
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  }

  let drainTimer: NodeJS.Timeout | undefined;
  // "close" needs the program's exit and the end of its output. A process that the program started can keep the
  // output open after the program has ended; the run then stops reading the output, so that it settles. Only a
  // program that does not end even when killed keeps the run open.
  const end = (): void => {
    killGroup(child);
    drainTimer ??= setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, drainTime);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    end();
  }, options.timeout);
  const onAbort = (): void => {
    aborted = true;
    end();
  };
  // Unlike addEventListener, addAbortListener runs even when an earlier listener of the caller stops the event.
  let abortListener: Disposable | undefined;
  if (options.signal?.aborted === true) onAbort();
  else if (options.signal !== undefined) abortListener = addAbortListener(options.signal, onAbort);
  const finish = (): void => {
    clearTimeout(timer);
    clearTimeout(drainTimer);
    abortListener?.[Symbol.dispose]();
  };

  child.on("error", error => {
    // After a successful spawn, "error" only reports a signal that could not be delivered; the run still ends
    // with "close". A spawn that failed has no process ID.
    if (child.pid !== undefined) return;
    finish();
    reject(error);
  });
  child.once("close", (code, signal) => {
    finish();
    stdoutLines.end();
    stderrLines.end();
    stdout += stdoutDecoder.decode();
    resolve({ code, signal, stdout, output: output.toString(), timedOut, aborted });
  });
  return promise;
}

/**
 * Kills a program that the wrapper started, with every process in its group on Linux and macOS. The group's ID is
 * the program's own process ID, which the wrapper holds from the spawn and never reads from a file. Node.js sets
 * `exitCode` or `signalCode` in the callback that reaps the program; until then the ID is reserved for it. After
 * that another process can get the ID, so an ended program's group is left alone.
 */
export function killGroup(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (windows) child.kill();
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    // The group ended in the meantime.
  }
}
