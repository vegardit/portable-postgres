/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The code of the binaries npm package: it finds the archive of this release in the platform package of a
 * target. binaries/npm/build.ts copies it into the package next to the generated package.json and the
 * release's descriptor.json.
 */
import { fileURLToPath } from "node:url";
import descriptor from "./descriptor.json" with { type: "json" };
import manifest from "./package.json" with { type: "json" };

// "@vegardit/portable-postgres-binaries" names its platform packages "@vegardit/portable-postgres-<target>".
const platformPackagePrefix = manifest.name.slice(0, -"binaries".length);

/**
 * Returns the path of the target's archive, or `undefined` when its platform package is not installed, for
 * example on another platform or after `npm install --omit=optional`. The platform packages are optional
 * dependencies of this package, and strict layouts (pnpm, Yarn Plug'n'Play) let only this package resolve them.
 * Check the archive against the descriptor's SHA-256 before using it.
 *
 * @param {string} target - A target of this release, such as `linux-x64-glibc`.
 * @returns {string | undefined} The archive's absolute path, or `undefined` without the platform package.
 */
export function archivePath(target) {
  if (!Object.hasOwn(descriptor.archives, target)) {
    throw new TypeError(`Unknown target: ${String(target)}`);
  }
  try {
    // The export names the archive file itself, so resolving it runs no code of the platform package.
    const url = import.meta.resolve(platformPackagePrefix + target + "/archive");
    // The cast gives the linter a type: this file imports files that exist only in the built package, so it is
    // outside the TypeScript program.
    return /** @type {string} */ (fileURLToPath(url));
  } catch (error) {
    // Node reports a missing package as ERR_MODULE_NOT_FOUND. Yarn Plug'n'Play can use MODULE_NOT_FOUND.
    if (
      error instanceof Error && "code" in error
      && (error.code === "ERR_MODULE_NOT_FOUND" || error.code === "MODULE_NOT_FOUND")
    ) {
      return undefined;
    }
    throw error;
  }
}
