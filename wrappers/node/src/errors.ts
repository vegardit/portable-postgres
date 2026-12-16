/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Typed errors of the public API. Invalid arguments are reported as `TypeError` instead. */
import type { ServerExit } from "./server.ts";
import { describeError } from "./util.ts";

/** How many problems an error message lists; the error's `problems` keeps all of them. */
const maxListedProblems = 5;

/** What an installation needs from the host and the host does not have. */
export interface HostRequirement {
  /** `glibc` or `macOS`. */
  readonly name: string;
  readonly found: string;
  readonly required: string;
}

/** The host has no matching native archive, or it is below the archive's minimum. */
export class UnsupportedPlatformError extends Error {
  override readonly name = "UnsupportedPlatformError";
  /** `process.platform` of the host. */
  readonly platform: string;
  /** `process.arch` of the host. */
  readonly arch: string;
  /** The detected C library on Linux, `undefined` elsewhere or when none was detected. */
  readonly libc: "glibc" | "musl" | undefined;
  /** The version that the host lacks, when an archive exists for it but the host is too old. */
  readonly requirement: HostRequirement | undefined;

  constructor(
    message: string,
    host: {
      platform: string;
      arch: string;
      libc?: "glibc" | "musl" | undefined;
      requirement?: HostRequirement | undefined;
    },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.platform = host.platform;
    this.arch = host.arch;
    this.libc = host.libc;
    this.requirement = host.requirement;
  }
}

/** An installation or archive is missing, damaged, unsafe or incompatible with this wrapper. */
export class InstallError extends Error {
  override readonly name = "InstallError";
  /** The installation directory or archive the error is about. */
  readonly location: string;
  /** Every problem that the check found, in the order found; the message lists the first few. */
  readonly problems: readonly string[];

  constructor(
    summary: string,
    details: { location: string; problems: readonly string[] },
    options?: ErrorOptions,
  ) {
    const shown = details.problems.slice(0, maxListedProblems);
    const hidden = details.problems.length - shown.length;
    super(
      [
        summary,
        ...shown.map(problem => "- " + problem),
        ...hidden > 0 ? [`- and ${hidden} more`] : [],
      ]
        .join("\n"),
      options,
    );
    this.location = details.location;
    this.problems = Object.freeze([...details.problems]);
  }
}

/** The step of `startPostgres` that failed. */
export type StartPhase = "preflight" | "initdb" | "start" | "ready" | "bootstrap";

/** How many lines of output an error message shows; the error's `log` keeps more. */
const maxMessageLines = 20;

/** Starting the server failed or did not finish in time. */
export class StartError extends Error {
  override readonly name = "StartError";
  readonly phase: StartPhase;
  /** Exit code of the program that failed, when it exited with one. */
  readonly exitCode: number | undefined;
  /** Signal that ended the program that failed, when one did. */
  readonly signal: string | undefined;
  /** The last output of initdb, the server or psql, at most 16 KiB, without the password. */
  readonly log: string;
  /** The instance directory when it was kept for diagnosis; `undefined` when it was deleted. */
  readonly directory: string | undefined;

  constructor(
    summary: string,
    details: {
      phase: StartPhase;
      exitCode?: number | undefined;
      signal?: string | undefined;
      log?: string | undefined;
      directory?: string | undefined;
    },
    options?: ErrorOptions,
  ) {
    const log = details.log ?? "";
    const lines = log.trimEnd().split("\n").slice(-maxMessageLines);
    super(
      [
        summary,
        ...details.directory === undefined
          ? []
          : [`The instance directory is kept: ${details.directory}`],
        ...log.trim() === "" ? [] : ["Last output:", ...lines.map(line => "  " + line)],
      ].join("\n"),
      options,
    );
    this.phase = details.phase;
    this.exitCode = details.exitCode;
    this.signal = details.signal;
    this.log = log;
    this.directory = details.directory;
  }
}

/**
 * The server could not be proven stopped, it had exited on its own, or its directory could not be deleted.
 * The instance directory is kept in every case.
 */
export class StopError extends Error {
  override readonly name = "StopError";
  /** The instance directory, which is kept. */
  readonly directory: string;
  /** How the server exited, when it did. */
  readonly exit: ServerExit | undefined;

  constructor(
    message: string,
    details: { directory: string; exit?: ServerExit | undefined },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.directory = details.directory;
    this.exit = details.exit;
  }
}

/** The error of a start whose cleanup failed too: the start's own error first, then the cleanup's, which names what is left. */
export function cleanupFailed(original: unknown, cleanupError: unknown): AggregateError {
  return new AggregateError([original, cleanupError],
    `Starting PostgreSQL failed, and cleaning up failed too: ${describeError(cleanupError)}`, {
    cause: cleanupError,
  });
}
