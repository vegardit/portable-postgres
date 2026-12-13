/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The supervisor of `supervise: true`, which `supervised.ts` starts as a Node process of its own, in a session or hidden
 * console of its own, so that an interrupt in the caller's terminal does not reach it. It runs the start sequence with
 * the options of the first message and holds the server, as the caller's process would without it. It stops the server
 * and deletes the instance directory when the caller's `stop()` asks, or when the IPC channel closes because the
 * caller's process has ended, also by a kill. Then it exits.
 */
import { setTimeout as delay } from "node:timers/promises";
import { adoptInstance, createInstance, instanceParts, type PostgresInstance } from "./instance.ts";
import { openInstallation } from "./installation.ts";
import { defaultTimeouts } from "./options.ts";
import { readPostmasterFile } from "./server.ts";
import { type Leftover, startFromConfig } from "./start.ts";
import {
  type FromSupervisor,
  type SupervisorConfig,
  toWire,
  type ToSupervisor,
} from "./supervision.ts";

/** How often the supervisor tries to stop the server once the caller has gone, and how long it waits in between. */
const finalAttempts = 10;
const finalRetryInterval = 3000;

/** How long the supervisor waits for a server that a failed start released to become ready, at least. */
const takeoverPatience = 120_000;

const controller = new AbortController();
/** The reason of an abort that the caller asked for, which the caller replaces with its own. */
const abortReason = new Error("The caller aborted the start.");
let instance: PostgresInstance | undefined;
/** Whether a stop of the caller's is under way, which closes the channel itself once its answer is written. */
let stopping = false;

/** The last message sent: messages leave in order, so once it is written, every earlier one is. */
let lastSent: Promise<void> = Promise.resolve();

/**
 * Sends a message and resolves once it is written, or at once when the caller has gone, which the disconnect handler
 * deals with.
 */
function send(message: FromSupervisor): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (process.connected && process.send !== undefined) {
    process.send(message, undefined, undefined, () => resolve());
  } else {
    resolve();
  }
  lastSent = promise;
  return promise;
}

/** Resolves once no message is still being written; a log line may be sent while an earlier one is. */
async function written(): Promise<void> {
  const last = lastSent;
  await last;
  if (last !== lastSent) await written();
}

/**
 * Closes the channel once every message is written, unless the caller has gone: a disconnect drops a message that is
 * still queued, such as the server's end behind the answer to a stop. The process ends once nothing else holds it.
 */
async function disconnect(): Promise<void> {
  await written();
  if (process.connected) process.disconnect?.();
}

async function start(message: Extract<ToSupervisor, { type: "start" }>): Promise<void> {
  const { log, ...config } = message.config;
  let started: PostgresInstance;
  let released: Leftover | undefined;
  try {
    started = await startFromConfig({
      ...config,
      supervise: false,
      signal: controller.signal,
      onLog: log
        ? (line, source) => {
          // Without backpressure: the lines that a busy caller has not read yet wait here. Without a supervisor, such a
          // caller would stall a server on Linux or macOS on its full output pipe instead.
          void send({ type: "log", line, source });
        }
        : undefined,
    }, {
      firstPort: message.firstPort,
      released: leftover => {
        released = leftover;
      },
      created: directory => {
        void send({ type: "directory", path: directory.path });
      },
    });
  } catch (error) {
    const wire = toWire(error, abortReason);
    // The release is the cleanup's failure, which the aggregate's message names.
    await send({
      type: "failed",
      error: released !== undefined && wire.kind === "AggregateError"
        ? { ...wire, message: `${wire.message} The supervisor goes on trying to stop the server.` }
        : wire,
    });
    await disconnect();
    // A stop that sent its signals and ran out of steps is not taken over: as without a supervisor, the error names the
    // kept directory, and this process holds the server until it ends.
    if (released === undefined) return;
    try {
      await takeOver(released, message.config);
    } catch {
      // Nobody is left to tell, and the caller's error already names the server and how to end it.
    }
    return;
  }
  instance = started;
  const parts = instanceParts(started);
  // The caller went away while the start finished: nobody will ask for the stop.
  if (!process.connected || parts === undefined) {
    await stopForGood(started);
    return;
  }
  void send({
    type: "ready",
    port: started.port,
    directory: parts.directory,
    client: parts.client,
  });
  void started.exited.then(async exit => {
    await send({ type: "exit", exit });
    // A server that ended on its own leaves nothing to do: the caller's stop() reports that end without the supervisor.
    // A stop under way closes the channel itself once its answer is written: a disconnect now would come before it.
    if (started.state === "exited" && !stopping) await disconnect();
  });
}

async function stop(started: PostgresInstance): Promise<void> {
  stopping = true;
  let reply: FromSupervisor;
  try {
    await started.stop();
    reply = { type: "stopped" };
  } catch (error) {
    reply = { type: "stop-failed", error: toWire(error, abortReason), state: started.state };
  }
  await send(reply);
  stopping = false;
  // A server that stopped or ended leaves nothing to hold, and the process ends once the channel is closed. One that may
  // still run waits for the caller's next stop() or end. A server that ended while the answer was written has its end
  // queued behind it, which the disconnect waits for.
  if (started.state === "stopped" || started.state === "exited") await disconnect();
}

/**
 * Takes over a Windows server that the failed start's cleanup released, because it was not ready within the start's
 * deadline or could not confirm its identity, and stops it once it can, as for a caller that has gone. A start that
 * failed on short deadlines must not fail the stop as well, so the stop's steps are at least the default ones.
 */
async function takeOver(leftover: Leftover, config: SupervisorConfig): Promise<void> {
  const installation = await openInstallation(config.installationRoot);
  // Only a ready server can confirm its identity; a server that is shutting down or gone needs no wait. Gone is a
  // postmaster.pid that was there and has been removed: a missing one may also not be written yet.
  const deadline = Date.now() + Math.max(config.timeouts.startup, takeoverPatience);
  let seen = false;
  while (Date.now() < deadline) {
    const file = await readPostmasterFile(leftover.directory.data);
    if (file === "missing" ? seen : file.status === "ready" || file.status === "stopping") break;
    seen ||= file !== "missing";
    await delay(finalRetryInterval / 10);
  }
  await stopForGood(adoptInstance({
    host: config.host,
    port: leftover.port,
    user: config.user,
    password: config.password,
    database: config.database,
    installation,
    directory: leftover.directory,
    client: leftover.client,
    bootstrapTimeout: config.timeouts.bootstrap,
  }, {
    keepDirectory: config.keepDirectory,
    stopTimeout: Math.max(config.timeouts.stop, defaultTimeouts.stop),
  }));
}

/**
 * Stops the server for the caller that has gone, a few times if it must: on Windows a stop sends nothing while the
 * server's identity cannot be confirmed, for example while every connection slot is taken. After the last attempt
 * nobody is left to tell, and the directory stays with the server.
 */
async function stopForGood(started: PostgresInstance): Promise<void> {
  // The first attempt goes through the caller's handle, which a stop of the caller's may still be using.
  let handle = started;
  for (let attempt = 1;; attempt++) {
    try {
      await handle.stop();
      return;
    } catch {
      // A server that ended on its own keeps its directory, as it would with the caller's handle.
      if (handle.state === "exited" || attempt === finalAttempts) break;
    }
    // A stop that sent nothing, as on Windows when its step was too short for the identity query, tries again with
    // longer steps. One that sent its signals goes on with the same handle, which knows that they went out: a new one
    // would take the end that they bring about for an end on its own.
    if (handle.state === "ready") handle = withDefaultSteps(handle);
    await delay(finalRetryInterval);
  }
  // This process is the supervisor's own, and on Windows the pipe of a server that still runs would keep it alive for
  // nothing.
  // oxlint-disable-next-line unicorn/no-process-exit
  process.exit(1);
}

/**
 * The handle with stop steps of at least the default length, over the same server and directory. The caller chose its
 * steps for a stop that it awaits; on Windows a step too short for the identity query would fail every attempt.
 */
function withDefaultSteps(handle: PostgresInstance): PostgresInstance {
  const parts = instanceParts(handle);
  if (parts === undefined || parts.stopTimeout >= defaultTimeouts.stop) return handle;
  return createInstance({ ...parts, stopTimeout: defaultTimeouts.stop });
}

process.on("message", (message: ToSupervisor) => {
  switch (message.type) {
    case "start":
      void start(message);
      break;
    case "abort":
      controller.abort(abortReason);
      break;
    case "stop":
      if (instance !== undefined) void stop(instance);
      break;
  }
});

process.once("disconnect", () => {
  // A start under way stops what it started, deletes the directory and fails, which nobody hears any more.
  controller.abort(abortReason);
  // A server that was stopped, or ended on its own, leaves nothing to do.
  if (instance !== undefined && instance.state !== "stopped" && instance.state !== "exited") {
    void stopForGood(instance);
  }
});
