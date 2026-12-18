/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks what the package tests install from npm besides the packages of this repository. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

type Manifest = Partial<
  Record<"dependencies" | "devDependencies" | "optionalDependencies", Record<string, string>>
>;

async function packageNames(file: URL): Promise<string[]> {
  const manifest = JSON.parse(await readFile(file, "utf8")) as Manifest;
  return Object.keys({
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.optionalDependencies,
  });
}

test("leaves the workspace's packages out of the package tests' package.json", async () => {
  const workspace = new Set([
    ...await packageNames(new URL("../../../package.json", import.meta.url)),
    ...await packageNames(new URL("../package.json", import.meta.url)),
  ]);
  const shared = (await packageNames(new URL("../package-tests/package.json", import.meta.url)))
    .filter(name => workspace.has(name));
  // Dependabot updates the workspace's packages only from the root. In package-tests, it lists such a package together
  // with the workspace's own entry, at the lower version, and fails when only the workspace's files would change.
  assert.deepEqual(shared, [],
    "Remove these packages from package-tests/package.json and from its list in .github/dependabot.yml. "
      + "package-tests/run.ts takes their versions from the workspace.");
});
