/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/** Reads the release identity from immutable Git objects for publication and PR reconciliation. */
import { isDeepStrictEqual } from "node:util";
import { root, repositoryPath } from "../paths.ts";
import { capture } from "../process.ts";
import type { Source } from "./sources.ts";
import { pinFiles } from "./update.ts";
import { versionForPins } from "./version.ts";

export function revisionFile(repository: string, revision: string, path: string): string {
  return capture("git", ["-C", repository, "show", revision + ":" + path], {
    maxBuffer: 16 * 1024 * 1024,
  });
}

export function revisionPins(repository: string, revision: string): Source[] {
  return JSON.parse(
    revisionFile(repository, revision, repositoryPath(pinFiles.sources)),
  ) as Source[];
}

export function releaseAt(
  repository: string,
  revision: string,
): { pins: Source[]; version: string } {
  const pins = revisionPins(repository, revision);
  const { packagingRevision } = JSON.parse(
    revisionFile(repository, revision, repositoryPath(pinFiles.revision)),
  );
  return { pins, version: versionForPins(pins, packagingRevision) };
}

/** A release queued behind an updater merge can still be targeting its original main commit. */
export function requireCurrentReleasePins(
  repository: string,
  candidate: string,
  main: string,
): void {
  const built = releaseAt(repository, candidate);
  const current = releaseAt(repository, main);
  if (built.version === current.version && !isDeepStrictEqual(built.pins, current.pins)) {
    throw new Error("Different pins on main now claim the same release tag for " + built.version
      + ". Start Release again from main.");
  }
}

if (import.meta.main) requireCurrentReleasePins(root, "HEAD", "FETCH_HEAD");
