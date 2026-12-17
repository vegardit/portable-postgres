/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Checks the npm package that `pnpm pack` made of the wrapper: its files, its license and its manifest.
 * `npm pack` makes another one, without the license and with pnpm's `catalog:` in the manifest.
 *
 * Usage: node check-package.ts <tarball>
 */
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { readArchive } from "../src/archive.ts";

interface Manifest {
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

const [tarball] = process.argv.slice(2);
if (tarball === undefined) throw new Error("Expected the path of the package's tarball.");

const files = new Map<string, Uint8Array>();
// Any target but Windows selects the reader for `.tar.gz`.
for await (const entry of readArchive(await readFile(tarball), "linux-x64-glibc")) {
  assert.equal(entry.kind, "file", `${entry.path} is no plain file`);
  files.set(entry.path.replace(/^package\//, ""), await entry.content());
}

// Only the sources: macOS, for example, puts a `.DS_Store` into folders.
const sources = (await readdir(new URL("../src", import.meta.url)))
  .filter(name => name.endsWith(".ts"));
assert.deepEqual(
  [...files.keys()].sort(),
  [
    "LICENSE.txt",
    "package.json",
    ...sources.map(name => name.replace(/\.ts$/, "")).flatMap(
      name => [`dist/${name}.js`, `dist/${name}.d.ts`],
    ),
  ].sort(),
  // The compiler never deletes what it wrote for a source that is gone.
  "The package has other files than expected. If files in dist are too many, delete wrappers/node/dist and build again.",
);
assert.deepEqual(
  Buffer.from(files.get("LICENSE.txt") ?? []),
  await readFile(new URL("../../../LICENSE.txt", import.meta.url)),
  "The package's license differs from the repository's.",
);

const text = Buffer.from(files.get("package.json") ?? []).toString("utf8");
assert.doesNotMatch(text, /"(catalog|workspace):/, "The manifest has a version only pnpm knows.");
const manifest = JSON.parse(text) as Manifest;
assert.equal(manifest.license, "Apache-2.0");
for (
  const path of [
    manifest.types,
    ...Object.values(manifest.bin),
    ...Object.values(manifest.exports).flatMap(target =>
      typeof target === "string" ? [target] : Object.values(target)
    ),
  ]
) {
  assert.ok(files.has(path.replace(/^\.\//, "")), `The manifest names ${path}, which is missing.`);
}
assert.equal(manifest.dependencies, undefined, "The wrapper has no runtime dependencies.");
assert.equal(manifest.optionalDependencies, undefined, "The wrapper has no runtime dependencies.");
const binaries = "@vegardit/portable-postgres-binaries";
assert.deepEqual(Object.keys(manifest.peerDependencies ?? {}), [binaries]);
assert.deepEqual(manifest.peerDependenciesMeta, { [binaries]: { optional: true } });
// Yarn Plug'n'Play otherwise leaves the package in a ZIP file. The supervisor is a Node process without Yarn's file
// access, so it could not load its own module from there.
assert.equal(manifest.preferUnplugged, true, "Yarn must unpack the wrapper to the disk.");
console.log(`${tarball}: ${files.size} files as expected`);
