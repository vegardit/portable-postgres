/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Maps the host's operating system, CPU and C library to a native archive target. */
import { existsSync } from "node:fs";
import { UnsupportedPlatformError } from "./errors.ts";

/** Every target that a native release provides an archive for. */
export const targets = [
  "linux-x64-glibc",
  "linux-arm64-glibc",
  "linux-x64-musl",
  "linux-arm64-musl",
  "macos-arm64",
  "windows-x64",
] as const;

/** A native archive target: operating system, CPU architecture and, on Linux, C library. */
export type Target = (typeof targets)[number];

/** What target detection needs to know about a host; tests pass their own facts. */
export interface HostFacts {
  readonly platform: string;
  readonly arch: string;
  /** The glibc version that Node.js reports on a glibc Linux host. */
  readonly glibcVersion?: string | undefined;
  /** Whether the musl dynamic loader for the host's CPU exists. */
  readonly muslLoader?: boolean | undefined;
}

/** The musl loader names under `/lib`, by Node.js CPU name. */
const muslLoaders: Readonly<Record<string, string>> = {
  x64: "/lib/ld-musl-x86_64.so.1",
  arm64: "/lib/ld-musl-aarch64.so.1",
};

/** Reads the facts of the running host. On Linux this creates a diagnostic report and checks one file. */
export function currentHostFacts(): HostFacts {
  if (process.platform !== "linux") return { platform: process.platform, arch: process.arch };
  // Without its network part, the report does no reverse DNS lookup for the process's open sockets, which can
  // take seconds. The setting belongs to the caller, so it comes back afterwards. @types/node does not declare it.
  const settings = process.report as typeof process.report & { excludeNetwork: boolean };
  const excludeNetwork = settings.excludeNetwork;
  settings.excludeNetwork = true;
  let glibcVersion: unknown;
  try {
    const report = settings.getReport() as { header?: { glibcVersionRuntime?: unknown } };
    glibcVersion = report.header?.glibcVersionRuntime;
  } finally {
    settings.excludeNetwork = excludeNetwork;
  }
  const muslLoader = muslLoaders[process.arch];
  return {
    platform: process.platform,
    arch: process.arch,
    glibcVersion: typeof glibcVersion === "string" ? glibcVersion : undefined,
    muslLoader: muslLoader !== undefined && existsSync(muslLoader),
  };
}

/** Returns the target for the host, or throws `UnsupportedPlatformError` when no archive fits it. */
export function hostTarget(facts: HostFacts = currentHostFacts()): Target {
  const { platform, arch } = facts;
  if (platform === "win32" && arch === "x64") return "windows-x64";
  if (platform === "darwin" && arch === "arm64") return "macos-arm64";
  if (platform === "linux" && (arch === "x64" || arch === "arm64")) {
    if (facts.glibcVersion !== undefined) return `linux-${arch}-glibc`;
    if (facts.muslLoader === true) return `linux-${arch}-musl`;
    throw new UnsupportedPlatformError(
      `No portable-postgres archive fits this Linux host: neither glibc nor musl was found (CPU ${arch}).`,
      { platform, arch },
    );
  }
  throw new UnsupportedPlatformError(
    `No portable-postgres archive exists for ${platform} on ${arch}. Supported: ${
      targets.join(", ")
    }.`,
    { platform, arch },
  );
}
