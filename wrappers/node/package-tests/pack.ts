/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Packs everything that a test project installs: the wrapper, the packages of a native release, and the helper package
 * of the examples. It writes the tarballs and their index into a new directory.
 *
 * Usage: node pack.ts <release assets directory> <new output directory>
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtempDisposable, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runSuccessfully } from "./command.ts";
import { indexPath, type Manifest, type PackedPackage, readTarball } from "./packages.ts";

const [assets, output] = process.argv.slice(2);
if (assets === undefined || output === undefined) {
  throw new Error("Expected the directory of the release's assets and a new output directory.");
}
const pathOf = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const directory = resolve(output);
await mkdir(directory);
const index: PackedPackage[] = [];

/** Copies a tarball to the output and returns the names of the files in it. */
async function add(tarball: string): Promise<string[]> {
  const bytes = await readFile(tarball);
  const files = await readTarball(bytes);
  // From the tarball, because pnpm changes the manifest when it packs.
  const manifest = JSON.parse(
    Buffer.from(files.get("package.json") ?? []).toString("utf8"),
  ) as Manifest;
  const file = `${basename(manifest.name)}-${manifest.version}.tgz`;
  await writeFile(join(directory, file), bytes);
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  index.push({ file, integrity, manifest });
  return [...files.keys()].sort();
}

// This also checks the wrapper's package.
await runSuccessfully("pnpm package", pathOf(".."));
await add(pathOf("../wrapper.tgz"));

// Outside the repository, so that pnpm does not take the packages for a part of its workspace.
await using staging = await mkdtempDisposable(join(tmpdir(), "pp-pack-"));
const packages = join(staging.path, "packages");
await promisify(execFile)(process.execPath, [
  pathOf("../../../binaries/npm/build.ts"),
  resolve(assets),
  packages,
]);
await cp(pathOf("examples/helper"), join(packages, "helper"), { recursive: true });
for (const name of await readdir(packages)) {
  const source = join(packages, name);
  const files = (await readdir(source)).sort();
  await runSuccessfully("pnpm pack --silent", source);
  const tarball = (await readdir(source)).find(file => file.endsWith(".tgz"));
  assert.ok(tarball !== undefined, `pnpm made no tarball of ${name}`);
  // tests/npm-packages.test.ts compares what is in these directories with the expected files.
  assert.deepEqual(await add(join(source, tarball)), files, `The tarball of ${name} differs`);
}
await writeFile(indexPath(directory), JSON.stringify(index, null, 2) + "\n");
console.log(`${directory}: ${index.length} packages`);
