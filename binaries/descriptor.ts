/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** The release descriptor `portable-postgres-<version>.json`: where each archive is and what it must hash to. */
import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { ArtifactTarget } from "./artifact/runtime-layout.ts";
import { nativeArchiveName, nativeReleaseTag } from "./sources/version.ts";

const releaseDescriptorSchema = z.object({
  version: z.string().regex(/^\d+\.\d+-r[1-9]\d*$/, "invalid native version"),
  tag: z.string().min(1),
  archives: z.record(
    z.string(),
    z.object({
      url: z.string().min(1),
      sha256: z.string().regex(/^[a-f0-9]{64}$/, "invalid archive SHA-256"),
      size: z.number().int().positive(),
    }),
  ),
});
export type ReleaseDescriptor = z.infer<typeof releaseDescriptorSchema>;

export async function readReleaseDescriptor(path: string): Promise<ReleaseDescriptor> {
  const descriptor = releaseDescriptorSchema.parse(JSON.parse(await readFile(path, "utf8")));
  const expectedTag = nativeReleaseTag(descriptor.version);
  if (descriptor.tag !== expectedTag) {
    throw new Error(`Invalid release tag ${descriptor.tag} in ${path}, expected ${expectedTag}`);
  }
  return descriptor;
}

/**
 * Requires the target's URL to name the archive of the descriptor's version. A descriptor with a new version but
 * the previous release's URLs and digests passes every digest check. The download does not call this, because
 * its tests serve archives from other URLs; the wrapper's pinned descriptor is checked by its test instead.
 */
export function requireArchiveName(descriptor: ReleaseDescriptor, target: ArtifactTarget): void {
  const name = nativeArchiveName(target, descriptor.version);
  const url = descriptor.archives[target]?.url;
  if (url?.endsWith("/" + name) !== true) {
    throw new Error(`The descriptor's ${target} URL does not name ${name}: ${url ?? "none"}`);
  }
}
