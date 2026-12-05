/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Typed errors of the public API. Invalid arguments are reported as `TypeError` instead. */

/** How many problems an error message lists; the error's `problems` keeps all of them. */
const maxListedProblems = 5;

/** The host has no matching native archive, or it is below the archive's minimum. */
export class UnsupportedPlatformError extends Error {
  override readonly name = "UnsupportedPlatformError";
  /** `process.platform` of the host. */
  readonly platform: string;
  /** `process.arch` of the host. */
  readonly arch: string;
  /** The detected C library on Linux, `undefined` elsewhere or when none was detected. */
  readonly libc: "glibc" | "musl" | undefined;

  constructor(
    message: string,
    host: { platform: string; arch: string; libc?: "glibc" | "musl" | undefined },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.platform = host.platform;
    this.arch = host.arch;
    this.libc = host.libc;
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
