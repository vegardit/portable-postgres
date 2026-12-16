/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Compares the host with what an installation needs from it, as far as the host tells before a program runs. */
import { UnsupportedPlatformError } from "./errors.ts";
import { currentHostFacts, type HostFacts, type Target } from "./platform.ts";

/** A library that an installation needs from the host, from `hostRequirements` in its manifest. */
export interface HostLibrary {
  readonly name: string;
  /** In words, for example `GLIBC_2.34 or newer`. */
  readonly requirement: string;
}

/**
 * Throws `UnsupportedPlatformError` when the host is older than the installation's minimum: the glibc version on Linux,
 * the macOS version on macOS. A minimum that is missing or in another form is not checked: only the manifest of a local
 * candidate lacks it, and release validation requires exactly the wording that this function reads. musl has no symbol
 * versions and so no minimum, and Windows reports a missing library only when a program starts (see
 * `missingLibraryProblem`).
 */
export function checkHost(
  target: Target,
  libraries: readonly HostLibrary[],
  facts: HostFacts = currentHostFacts(),
): void {
  const { platform, arch } = facts;
  if (target.endsWith("-glibc")) {
    const minimum = version(requirementOf(libraries, "glibc"), /^GLIBC_(\d+)\.(\d+) or newer$/);
    const found = version(facts.glibcVersion, /^(\d+)\.(\d+)/);
    if (minimum === undefined || found === undefined || !older(found, minimum)) return;
    throw new UnsupportedPlatformError(
      `This host has glibc ${found.join(".")}, but the installation needs glibc ${
        minimum.join(".")
      } or newer.`,
      {
        platform,
        arch,
        libc: "glibc",
        requirement: { name: "glibc", found: found.join("."), required: minimum.join(".") },
      },
    );
  }
  if (target === "macos-arm64") {
    const minimum = version(requirementOf(libraries, "/usr/lib/libSystem.B.dylib"),
      /^macOS (\d+)(?:\.\d+)* or newer$/)?.[0];
    const darwin = version(facts.darwinVersion, /^(\d+)\./)?.[0];
    if (minimum === undefined || darwin === undefined) return;
    const found = macOSVersion(darwin);
    if (found >= minimum) return;
    throw new UnsupportedPlatformError(
      `This host has macOS ${found}, but the installation needs macOS ${minimum} or newer.`,
      {
        platform,
        arch,
        requirement: { name: "macOS", found: String(found), required: String(minimum) },
      },
    );
  }
}

/** The requirement of a library; names compare without letter case, as in the artifact contract. */
function requirementOf(libraries: readonly HostLibrary[], name: string): string | undefined {
  return libraries.find(library => library.name.toLowerCase() === name.toLowerCase())?.requirement;
}

/** The numbers that `pattern` captures in `text`, or `undefined` when it does not match. */
function version(text: string | undefined, pattern: RegExp): number[] | undefined {
  const match = text === undefined ? null : pattern.exec(text);
  return match === null ? undefined : match.slice(1).map(Number);
}

/** Whether version `a` is older than version `b`, both as major and minor. */
function older(a: readonly number[], b: readonly number[]): boolean {
  const [majorA = 0, minorA = 0] = a;
  const [majorB = 0, minorB = 0] = b;
  return majorA === majorB ? minorA < minorB : majorA < majorB;
}

/**
 * The major version of macOS for a major version of its kernel, Darwin, which `os.release()` reports without starting a
 * program: macOS 15 has Darwin 24, and macOS 26, which followed it, has Darwin 25.
 */
function macOSVersion(darwin: number): number {
  return darwin >= 25 ? darwin + 1 : darwin - 9;
}

/** The exit codes with which Windows ends a program that it could not load, with what they mean. */
const loadFailures: ReadonlyMap<number, string> = new Map([
  // STATUS_DLL_NOT_FOUND and STATUS_ENTRYPOINT_NOT_FOUND. No program exits with such a number on Linux or macOS.
  [0xC0_00_01_35, "did not find a DLL that it needs"],
  [0xC0_00_01_39, "found a DLL without a function that it needs"],
]);

/**
 * Explains the exit code of a program that Windows could not load, or returns `undefined` for any other. The code does
 * not name the DLL, so the cause can be the host or the installation's own files.
 */
export function missingLibraryProblem(
  exitCode: number | null,
  libraries: readonly HostLibrary[],
): string | undefined {
  const failure = exitCode === null ? undefined : loadFailures.get(exitCode);
  if (failure === undefined) return undefined;
  const names = libraries.map(library => library.name).join(", ");
  return `Windows ${failure}. Either the installation is damaged, which openInstallation(root, { verify: "files" }) `
    + `shows, or this host lacks one of the system libraries that it needs${
      names === "" ? "" : ": " + names
    }.`;
}
