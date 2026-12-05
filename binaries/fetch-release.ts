/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Downloads one target's archive of a published native release and checks it against the release
 * descriptor (`portable-postgres-<version>.json`) before anything extracts it.
 */
import { resolve } from "node:path";
import {
  artifactTargets,
  type ArtifactTarget,
  isArtifactTarget,
} from "./artifact/runtime-layout.ts";
import { readReleaseDescriptor } from "./descriptor.ts";
import { downloadArchive } from "./sources/sources.ts";

/** Returns the path of the verified archive in `directory`. */
export async function fetchReleaseArchive(
  descriptorPath: string,
  target: ArtifactTarget,
  directory: string,
): Promise<string> {
  const descriptor = await readReleaseDescriptor(descriptorPath);
  const archive = descriptor.archives[target];
  if (archive === undefined) {
    throw new Error(`${descriptorPath} has no ${target} archive for ${descriptor.tag}`);
  }
  const { path } = await downloadArchive(directory, target, archive.url, archive.sha256,
    archive.size);
  return path;
}

if (import.meta.main) {
  const [descriptor, target, directory] = process.argv.slice(2);
  if (!descriptor || !isArtifactTarget(target) || !directory) {
    throw new Error(
      `Expected descriptor path, ${artifactTargets.join("|")}, and download directory.`,
    );
  }
  console.log(await fetchReleaseArchive(resolve(descriptor), target, resolve(directory)));
}
