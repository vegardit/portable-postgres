/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readArchive } from "../src/archive.ts";

/** The parts of a `package.json` that the checks and the registry use. */
export interface Manifest {
  readonly name: string;
  readonly version: string;
  readonly license?: string;
  readonly types: string;
  readonly bin: Readonly<Record<string, string>>;
  readonly exports: Readonly<Record<string, string | Readonly<Record<string, string>>>>;
  readonly dependencies?: unknown;
  readonly optionalDependencies?: unknown;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: unknown;
  readonly preferUnplugged?: boolean;
}

/** A packed package: what a registry says about it, and its tarball's name. */
export interface PackedPackage {
  readonly file: string;
  readonly integrity: string;
  readonly manifest: Manifest;
}

const indexName = "packages.json";

export const indexPath = (directory: string): string => join(directory, indexName);

/** Reads the index that `pack.ts` writes beside the tarballs. */
export async function readIndex(directory: string): Promise<readonly PackedPackage[]> {
  return JSON.parse(await readFile(indexPath(directory), "utf8")) as PackedPackage[];
}

/** Returns the files of a package's tarball by their path in the package. */
export async function readTarball(tarball: Buffer): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  // Any target but Windows selects the reader for `.tar.gz`.
  for await (const entry of readArchive(tarball, "linux-x64-glibc")) {
    if (entry.kind !== "file") throw new Error(`${entry.path} is no plain file`);
    files.set(entry.path.replace(/^package\//, ""), await entry.content());
  }
  return files;
}
