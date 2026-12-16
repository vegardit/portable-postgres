/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Finds the native archive in the npm packages that the caller installed beside the wrapper: the binaries package, which
 * brings the digest of every archive and is trusted like the wrapper's own code, and through it the platform package
 * with the archive, which the digest then checks.
 */
import { binariesRange, oldestBinaries, supportedMajors } from "./compatibility.ts";
import { InstallError } from "./errors.ts";
import type { Target } from "./platform.ts";
import { isRecord } from "./util.ts";

const binariesPackage = "@vegardit/portable-postgres-binaries";

/** An archive whose size and digest come from a trusted source. */
export interface TrustedArchive {
  readonly target: Target;
  /** 64 lowercase hex digits. */
  readonly sha256: string;
  readonly size: number;
  /** Returns the archive's path. Asked only when the cache does not hold the archive's installation. */
  readonly locate: () => string;
}

/** The error codes of a package that is not installed: Node's, and the one that Yarn Plug'n'Play can use. */
const missingCodes: ReadonlySet<unknown> = new Set(["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"]);

/** Finds the host's archive. Rejects with `InstallError` when the binaries package is missing, broken or unsupported. */
export async function findBinaries(target: Target): Promise<TrustedArchive> {
  try {
    // From this module and not from the working directory: strict layouts (pnpm, Yarn Plug'n'Play) show a peer only to
    // the package that declares it. Resolving first tells a missing package from one that lacks a file of its own.
    import.meta.resolve(binariesPackage);
  } catch (error) {
    if (!missingCodes.has((error as NodeJS.ErrnoException).code)) {
      throw broken(binariesPackage, error);
    }
    throw new InstallError(
      `The package ${binariesPackage}, which brings PostgreSQL, is not installed.`,
      {
        location: binariesPackage,
        problems: [
          `install it beside the wrapper, for example: npm install --save-dev ${binariesPackage}`,
          "or pass the option installation with the directory of an extracted archive",
        ],
      },
      { cause: error },
    );
  }
  const version = await importDefault("package.json")
    .then(manifest => isRecord(manifest) ? manifest["version"] : undefined);
  if (!supported(version)) {
    throw new InstallError(
      `The installed version of ${binariesPackage} does not fit this wrapper.`,
      {
        location: binariesPackage,
        problems: [`found version ${String(version)}, supported are ${binariesRange}`],
      },
    );
  }
  const descriptor = await importDefault("descriptor.json");
  const archives = isRecord(descriptor) ? descriptor["archives"] : undefined;
  const archive = isRecord(archives) ? archives[target] : undefined;
  const { sha256, size }: Record<string, unknown> = isRecord(archive) ? archive : {};
  if (
    typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(size)
  ) {
    throw broken(binariesPackage, new Error(`its descriptor has no valid entry for ${target}`));
  }
  const { archivePath } = await importFrom("") as { archivePath?: unknown };
  if (typeof archivePath !== "function") {
    throw broken(binariesPackage, new Error("it exports no archivePath"));
  }
  return {
    target,
    sha256,
    size: size as number,
    locate: () => {
      const platformPackage = binariesPackage.replace(/binaries$/, target);
      let path: unknown;
      try {
        path = archivePath(target);
      } catch (error) {
        // It reports only a missing package as `undefined`.
        throw broken(platformPackage, error);
      }
      if (typeof path === "string") return path;
      throw new InstallError(
        `The package ${platformPackage}, which holds PostgreSQL for this host, is not installed.`,
        {
          location: platformPackage,
          problems: [
            `it is an optional dependency of ${binariesPackage}: install again without omitting optional `
            + "dependencies, on this platform",
            "or pass the option installation with the directory of an extracted archive",
          ],
        },
      );
    },
  };
}

/** Whether a version of the binaries package is in `binariesRange`; a prerelease is not. */
function supported(version: unknown): boolean {
  const parts = typeof version === "string" ? /^(\d+)\.(\d+)\.(\d+)$/.exec(version) : null;
  if (parts === null) return false;
  const numbers = parts.slice(1).map(Number);
  if (!supportedMajors.includes(numbers[0] ?? 0)) return false;
  const different = oldestBinaries.findIndex((oldest, index) => numbers[index] !== oldest);
  return different === -1 || (numbers[different] ?? 0) > (oldestBinaries[different] ?? 0);
}

/** Imports the package or one of its JSON files. The variable keeps bundlers and TypeScript from looking for it. */
async function importFrom(file: string): Promise<unknown> {
  const specifier = file === "" ? binariesPackage : `${binariesPackage}/${file}`;
  try {
    return await import(specifier, file === "" ? undefined : { with: { type: "json" } });
  } catch (error) {
    throw broken(binariesPackage, error);
  }
}

async function importDefault(file: string): Promise<unknown> {
  return (await importFrom(file) as { default?: unknown }).default;
}

function broken(name: string, cause: unknown): InstallError {
  return new InstallError(
    `The package ${name} is installed but cannot be used.`,
    {
      location: name,
      problems: [cause instanceof Error ? cause.message : String(cause)],
    },
    { cause },
  );
}
