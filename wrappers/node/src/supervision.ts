/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The messages between a caller with `supervise: true` (`supervised.ts`) and its supervisor (`supervisor.ts`). The IPC
 * channel carries JSON, so errors cross it as plain objects and are rebuilt on the caller's side.
 */
import type { BootstrapClient } from "./bootstrap.ts";
import { InstallError, StartError, type StartPhase, StopError } from "./errors.ts";
import type { InstanceDirectory } from "./instance-directory.ts";
import type { PostgresInstance } from "./instance.ts";
import type { StartConfig } from "./options.ts";
import type { ServerExit } from "./server.ts";
import { describeError } from "./util.ts";

/** The checked options as they reach the supervisor: without the callback and the signal, which stay with the caller. */
export type SupervisorConfig =
  & Omit<
    StartConfig,
    "signal" | "onLog" | "supervise" | "installation"
  >
  & {
    /** The resolved root of the installation, which the caller's process has opened or installed. */
    readonly installation: string;
    /** Whether the caller wants the output lines, which the supervisor then sends. */
    readonly log: boolean;
  };

/** A message from the caller to its supervisor. */
export type ToSupervisor =
  | {
    readonly type: "start";
    readonly config: SupervisorConfig;
    readonly firstPort: number | undefined;
  }
  | { readonly type: "abort" }
  | { readonly type: "stop" };

/** A message from the supervisor to its caller. */
export type FromSupervisor =
  | { readonly type: "directory"; readonly path: string }
  | { readonly type: "log"; readonly line: string; readonly source: "initdb" | "server" }
  | {
    readonly type: "ready";
    readonly port: number;
    readonly directory: InstanceDirectory;
    readonly client: BootstrapClient;
  }
  | { readonly type: "failed"; readonly error: WireError }
  | { readonly type: "exit"; readonly exit: ServerExit }
  | { readonly type: "stopped" }
  | {
    readonly type: "stop-failed";
    readonly error: WireError;
    readonly state: PostgresInstance["state"];
  };

/** An error as it crosses the channel. */
export type WireError =
  /** The start was aborted: the caller rejects with its own abort reason. */
  | { readonly kind: "aborted" }
  | {
    readonly kind: "StartError";
    readonly message: string;
    readonly phase: StartPhase;
    readonly exitCode?: number | undefined;
    readonly signal?: string | undefined;
    readonly log: string;
    readonly directory?: string | undefined;
    readonly cause?: WireError | undefined;
  }
  | {
    readonly kind: "StopError";
    readonly message: string;
    readonly directory: string;
    readonly exit?: ServerExit | undefined;
    readonly cause?: WireError | undefined;
  }
  | {
    readonly kind: "InstallError";
    readonly message: string;
    readonly location: string;
    readonly problems: readonly string[];
    readonly cause?: WireError | undefined;
  }
  | {
    readonly kind: "AggregateError";
    readonly message: string;
    readonly errors: readonly WireError[];
    readonly cause?: WireError | undefined;
  }
  | {
    readonly kind: "Error";
    readonly name: string;
    readonly message: string;
    /** The code of a system error, such as `ENOENT`. */
    readonly code?: string | undefined;
    readonly cause?: WireError | undefined;
  };

/** How many causes deep an error crosses the channel; a cycle of causes must not loop. */
const maxDepth = 4;

/** Turns an error into its crossing form; `abortReason` is the supervisor's own reason for an aborted start. */
export function toWire(error: unknown, abortReason: unknown, depth = 0): WireError {
  if (error === abortReason) return { kind: "aborted" };
  if (!(error instanceof Error)) {
    return { kind: "Error", name: "Error", message: describeError(error) };
  }
  const cause = depth < maxDepth && error.cause !== undefined
    ? toWire(error.cause, abortReason, depth + 1)
    : undefined;
  if (error instanceof StartError) {
    return {
      kind: "StartError",
      message: error.message,
      phase: error.phase,
      exitCode: error.exitCode,
      signal: error.signal,
      log: error.log,
      directory: error.directory,
      cause,
    };
  }
  if (error instanceof StopError) {
    return {
      kind: "StopError",
      message: error.message,
      directory: error.directory,
      exit: error.exit,
      cause,
    };
  }
  if (error instanceof InstallError) {
    return {
      kind: "InstallError",
      message: error.message,
      location: error.location,
      problems: error.problems,
      cause,
    };
  }
  if (error instanceof AggregateError) {
    const errors: unknown[] = error.errors;
    return {
      kind: "AggregateError",
      message: error.message,
      errors: errors.map(each => toWire(each, abortReason, depth + 1)),
      cause,
    };
  }
  const code: unknown = (error as NodeJS.ErrnoException).code;
  return {
    kind: "Error",
    name: error.name,
    message: error.message,
    code: typeof code === "string" ? code : undefined,
    cause,
  };
}

/** Rebuilds an error that crossed the channel; an aborted start becomes the caller's `abortReason`. */
export function fromWire(wire: WireError, abortReason: unknown): unknown {
  const cause = (inner: WireError | undefined): ErrorOptions =>
    inner === undefined ? {} : { cause: fromWire(inner, abortReason) };
  switch (wire.kind) {
    case "aborted":
      return abortReason;
    case "StartError": {
      // The message already holds the directory and the last output, which the constructor would add again.
      const error = new StartError(wire.message, {
        phase: wire.phase,
        exitCode: wire.exitCode,
        signal: wire.signal,
      }, cause(wire.cause));
      return Object.assign(error, { log: wire.log, directory: wire.directory });
    }
    case "StopError":
      return new StopError(wire.message, { directory: wire.directory, exit: wire.exit },
        cause(wire.cause));
    case "InstallError": {
      // The message already lists the first problems, which the constructor would add again.
      const error = new InstallError(wire.message, { location: wire.location, problems: [] },
        cause(wire.cause));
      return Object.assign(error, { problems: Object.freeze([...wire.problems]) });
    }
    case "AggregateError":
      return new AggregateError(wire.errors.map(each => fromWire(each, abortReason)), wire.message,
        cause(wire.cause));
    case "Error": {
      const error: NodeJS.ErrnoException = new Error(wire.message, cause(wire.cause));
      error.name = wire.name;
      if (wire.code !== undefined) error.code = wire.code;
      return error;
    }
  }
}
