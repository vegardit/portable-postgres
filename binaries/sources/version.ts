/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Derives release names from the pinned PostgreSQL version and the tracked packaging revision. */
import type { ArtifactTarget } from "../artifact/runtime-layout.ts";
import revision from "./revision.json" with { type: "json" };
import { sources } from "./sources.ts";

/**
 * Counts the released packagings of one PostgreSQL release. Changes to the archives join the current
 * revision until it has been released; only then does the next change take a new value.
 */
export const packagingRevision: number = revision.packagingRevision;

/**
 * Returns a name such as `18.7-r1`. A three-part form would read like a PostgreSQL version,
 * and PostgreSQL itself has used two-part versions since release 10.
 */
export function versionForPins(
  pins: ReadonlyArray<{ id: string; version: string }>,
  revisionNumber: number,
): string {
  const postgresql = pins.find(source => source.id === "postgresql");
  if (!postgresql || !/^\d+\.\d+$/.test(postgresql.version)) {
    throw new Error("The PostgreSQL pin must name a major.minor release");
  }
  if (!Number.isSafeInteger(revisionNumber) || revisionNumber < 1) {
    throw new Error("The packaging revision must be a positive integer");
  }
  return `${postgresql.version}-r${revisionNumber}`;
}

export function nativeVersion(): string {
  return versionForPins(sources, packagingRevision);
}

export { compareVersions } from "./compare-versions.ts";

/** The Git tag of a native release; the prefix keeps it apart from future wrapper tags. */
export function nativeReleaseTag(version = nativeVersion()): string {
  return "native-v" + version;
}

export function nativeArchiveName(target: ArtifactTarget, version = nativeVersion()): string {
  const extension = target === "windows-x64" ? "zip" : "tar.gz";
  return `portable-postgres-${version}-${target}.${extension}`;
}
