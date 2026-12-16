/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * `supervise: true` on the caller's side: the start runs in a supervisor (`supervisor.ts`), and the handle forwards
 * `stop()` to it. Only the start and a stop keep the caller's process alive; otherwise neither the supervisor nor its
 * IPC channel does, and the end of the caller's process closes the channel, upon which the supervisor stops the server.
 * The password crosses only that channel, in the options of the first message.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { extname, join } from "node:path";
import { hostEnvironment } from "./child.ts";
import { cleanupFailed, StartError, StopError } from "./errors.ts";
import type { InstanceDirectory } from "./instance-directory.ts";
import {
  adoptInstance,
  deleteStoppedDirectory,
  exitedOnItsOwn,
  InstanceBase,
  type InstanceDetails,
  type PostgresInstance,
} from "./instance.ts";
import type { Installation } from "./installation.ts";
import type { StartConfig } from "./options.ts";
import { readPostmasterFile, type ServerExit } from "./server.ts";
import { type FromSupervisor, fromWire, type ToSupervisor } from "./supervision.ts";
import { describeError } from "./util.ts";

const windows = process.platform === "win32";

/** The supervisor's module beside this one: `.ts` while the wrapper runs from its sources, as in its own tests. */
function supervisorModule(): string {
  return join(import.meta.dirname, `supervisor${extname(import.meta.filename)}`);
}

/** The supervisor's answer to a stop, or its end before it answered. */
type StopAnswer =
  | Extract<FromSupervisor, { type: "stopped" | "stop-failed" }>
  | { readonly type: "gone" };

/** Starts the server under a supervisor and resolves the handle once the supervisor reports it ready. */
export async function startSupervised(
  config: StartConfig,
  installation: Installation,
  firstPort: number | undefined,
): Promise<PostgresInstance> {
  // The supervisor gets the installation that this process has opened, not how to find or install one.
  const { signal, onLog, supervise: _, installation: __, ...options } = config;
  const notStarted = (error: unknown): StartError =>
    new StartError(`Could not start the supervisor: ${describeError(error)}`, {
      phase: "preflight",
    }, { cause: error });
  let supervisor: ChildProcess;
  try {
    // Without the caller's environment beyond what every child needs: the programs that the supervisor starts get the
    // environment that they would get without it. Detached, it gets a session or a hidden console of its own, and on
    // Windows it stays out of the job object in which Node ends its other children together with itself.
    supervisor = spawn(process.execPath, [supervisorModule()], {
      env: hostEnvironment(),
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      detached: true,
      windowsHide: true,
      // Not the caller's working directory, which on Windows could not be deleted while the supervisor and the
      // programs that it starts work in it. The server's programs keep the installation open anyway.
      cwd: installation.root,
    });
  } catch (error) {
    // Some failures throw at once instead of emitting "error", such as Node's permission model without child processes.
    throw notStarted(error);
  }
  const send = (message: ToSupervisor): void => {
    if (supervisor.connected) supervisor.send(message, undefined, undefined, () => {});
  };
  /** Leaves what is left to a supervisor that still runs, which the end of the channel tells to clean up. */
  const release = (): void => {
    supervisor.unref();
    if (supervisor.connected) supervisor.disconnect();
  };
  /**
   * The handle once the supervisor reported the server ready; the messages after that are its. Before that, the
   * instance directory, which the error names should the supervisor end first.
   */
  const started: { handle?: SupervisedInstance; directory?: string } = {};
  const ready = Promise.withResolvers<SupervisedInstance>();
  supervisor.on("message", (message: FromSupervisor) => {
    switch (message.type) {
      case "directory":
        started.directory = message.path;
        break;
      case "log":
        onLog?.(message.line, message.source);
        break;
      case "ready":
        // Made here, not after the await: a message that comes with this one, such as the server's end, is its.
        started.handle = new SupervisedInstance({
          host: config.host,
          port: message.port,
          user: config.user,
          password: config.password,
          database: config.database,
          installation,
          directory: message.directory,
          client: message.client,
          bootstrapTimeout: config.timeouts.bootstrap,
        }, supervisor, { keepDirectory: config.keepDirectory, stopTimeout: config.timeouts.stop });
        ready.resolve(started.handle);
        break;
      case "failed":
        ready.reject(fromWire(message.error, signal?.reason));
        break;
      default:
        started.handle?.receive(message);
    }
  });
  supervisor.once("error", error => {
    // Only a supervisor that could not be started has no process ID; another error is about a message, whose
    // callback above ignores it.
    if (supervisor.pid !== undefined) return;
    ready.reject(notStarted(error));
  });
  // The channel closes after the last message, unlike the exit event, which may come before it.
  supervisor.once("disconnect", () => {
    const { directory } = started;
    ready.reject(new StartError(
      `The supervisor ended before the server was ready. ${
        directory === undefined
          ? "The server and its directory may be left behind."
          : "The server may still run."
      }`,
      { phase: "start", directory },
    ));
    started.handle?.supervisorEnded();
  });
  // Unlike addEventListener, addAbortListener runs even when an earlier listener of the caller stops the event.
  const abortListener = signal === undefined
    ? undefined
    : addAbortListener(signal, () => send({ type: "abort" }));
  try {
    // The installation's root as this process resolved it: the supervisor works in another directory.
    send({
      type: "start",
      config: { ...options, installation: installation.root, log: onLog !== undefined },
      firstPort,
    });
  } catch (error) {
    // A message that cannot become JSON throws at once; the supervisor, which waits for it, ends with the channel.
    ready.reject(notStarted(error));
  }
  let handle;
  try {
    handle = await ready.promise;
  } catch (error) {
    release();
    throw error;
  } finally {
    abortListener?.[Symbol.dispose]();
  }
  if (signal?.aborted === true) {
    // The abort came while the report of the ready server was on its way, too late for the supervisor's last check:
    // the start counts as aborted, as it would without a supervisor, and stops what it started.
    try {
      await handle.stop();
    } catch (stopError) {
      release();
      throw cleanupFailed(signal.reason, stopError);
    }
    throw signal.reason;
  }
  supervisor.unref();
  supervisor.channel?.unref();
  return handle;
}

/** The handle of a server that a supervisor runs. */
class SupervisedInstance extends InstanceBase {
  readonly exited: Promise<ServerExit>;
  readonly #resolveExit: (exit: ServerExit) => void;
  readonly #supervisor: ChildProcess;
  readonly #details: InstanceDetails;
  readonly #directory: InstanceDirectory;
  readonly #stop: { readonly keepDirectory: boolean; readonly stopTimeout: number };
  #supervisorEnded = false;
  /** The server's end, once the supervisor has reported it. */
  #exit: ServerExit | undefined;
  #answer: PromiseWithResolvers<StopAnswer> | undefined;
  /** On Windows, once the supervisor has ended: the handle of the server that this process took over. */
  #adopted: PostgresInstance | undefined;

  constructor(
    details: InstanceDetails,
    supervisor: ChildProcess,
    stop: { readonly keepDirectory: boolean; readonly stopTimeout: number },
  ) {
    super(details);
    this.#supervisor = supervisor;
    this.#details = details;
    this.#directory = details.directory;
    this.#stop = stop;
    const { promise, resolve } = Promise.withResolvers<ServerExit>();
    this.exited = promise;
    this.#resolveExit = resolve;
    void this.exited.then(() => {
      if (this.currentState === "ready") this.currentState = "exited";
    });
    // The supervisor may have ended before this handle listened.
    if (!supervisor.connected) this.supervisorEnded();
  }

  /** Takes a message of the supervisor after the start. */
  receive(message: FromSupervisor): void {
    if (message.type === "exit") {
      this.#exit = message.exit;
      this.#resolveExit(message.exit);
    }
    if (message.type === "stopped" || message.type === "stop-failed") {
      this.#answer?.resolve(message);
    }
  }

  supervisorEnded(): void {
    this.#supervisorEnded = true;
    this.#answer?.resolve({ type: "gone" });
    // On Windows this process takes over a server that may still run, so that `exited` settles also when it ends on its
    // own. Nothing of that keeps Node alive. Only the reported end tells: a stop whose deletion failed leaves the state
    // `stopping` after the server's end.
    if (windows && this.#exit === undefined
      && (this.currentState === "ready" || this.currentState === "stopping"))
    {
      this.#adopt();
    }
  }

  protected override async stopOnce(): Promise<void> {
    if (this.#supervisorEnded) return this.#stopWithoutSupervisor();
    if (this.currentState === "ready") this.currentState = "stopping";
    const answer = Promise.withResolvers<StopAnswer>();
    this.#answer = answer;
    // The caller awaits the stop, so the channel keeps its process alive until the answer.
    this.#supervisor.channel?.ref();
    let reply: StopAnswer;
    try {
      // A failed write means that the channel has closed, and its disconnect answers instead: it comes after the
      // messages that the supervisor sent before, such as the server's end, which the write's failure would overtake.
      this.#supervisor.send({ type: "stop" } satisfies ToSupervisor, undefined, undefined,
        () => {});
      reply = await answer.promise;
    } finally {
      this.#answer = undefined;
      this.#supervisor.channel?.unref();
    }
    if (reply.type === "stopped") {
      this.currentState = "stopped";
      return;
    }
    if (reply.type === "gone") return this.#stopWithoutSupervisor();
    this.currentState = reply.state;
    throw fromWire(reply.error, undefined);
  }

  /**
   * A server whose supervisor has ended. A server whose end the supervisor reported first needs nothing but its
   * directory deleted, or its end reported. On Windows `pg_ctl` needs no handle of the server, so this process takes
   * a server that may still run over and stops it as it would stop its own. Elsewhere the wrapper never signals a
   * process ID that it read from a file, and only the supervisor held the server's process, so the error names the
   * server for the caller to end.
   */
  async #stopWithoutSupervisor(): Promise<void> {
    const directory = this.#directory;
    const exit = this.#exit;
    if (exit !== undefined) {
      // As the local handle counts it: an end with exit code 0 during a stop is the stop's, and the postmaster reaped
      // its children before, so nothing uses the directory any more.
      if (this.currentState === "stopping" && exit.code === 0) {
        if (!this.#stop.keepDirectory) await deleteStoppedDirectory(directory, exit);
        this.currentState = "stopped";
        return;
      }
      this.currentState = "exited";
      throw exitedOnItsOwn(exit, directory.path);
    }
    if (windows && this.currentState !== "exited") {
      // The handle that takes the server over cannot know whether the supervisor sent a stop signal before it ended.
      // Its identity query fails while the server shuts down, so a stop that sent nothing itself leaves "ready", as a
      // local handle's does.
      const adopted = this.#adopt();
      this.currentState = "stopping";
      try {
        await adopted.stop();
      } finally {
        this.currentState = adopted.state;
      }
      return;
    }
    if (this.currentState === "exited") {
      throw exitedOnItsOwn(await this.exited, directory.path);
    }
    // A stop that cannot prove the end, also when this one never reached the supervisor; set before the read, as every
    // stop leaves "ready" before it waits for anything.
    this.currentState = "stopping";
    const file = await readPostmasterFile(directory.data);
    throw new StopError(
      "The supervisor has ended, and the wrapper never signals a process ID that it read from a file, so it cannot "
        + `stop the server. ${
          file === "missing"
            ? "Its postmaster.pid is gone, so it has probably ended"
            : file.pid === undefined
              ? "It may still run, but its postmaster.pid names no process ID"
              : `It may still run as process ${file.pid}`
        }; its directory is kept: ${directory.path}`,
      { directory: directory.path },
    );
  }

  /** On Windows: the handle of the server that this process took over once the supervisor had ended. */
  #adopt(): PostgresInstance {
    if (this.#adopted === undefined) {
      this.#adopted = adoptInstance(this.#details, this.#stop);
      void this.#adopted.exited.then(exit => this.#resolveExit(exit));
    }
    return this.#adopted;
  }
}
