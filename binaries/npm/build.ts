/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Makes the npm packages of a native release from its descriptor and archives: one platform package per target
 * with the unmodified archive, and the binaries package with the descriptor and a resolver for the archive path.
 * It checks every archive against the descriptor first, changes no archive, and publishes nothing.
 */
import {
  copyFile,
  lstat,
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  hostRequirementsSchema,
  type LicenseInventory,
  licenseInventorySchema,
} from "../artifact/artifact.ts";
import { artifactTargets, type ArtifactTarget } from "../artifact/runtime-layout.ts";
import { readReleaseDescriptor, requireArchiveName } from "../descriptor.ts";
import { fileSha256 } from "../hash.ts";
import { root } from "../paths.ts";
import { archivedManifestText, requireReviewed } from "../release.ts";
import { nativeArchiveName } from "../sources/version.ts";

// The scope is provisional until the owner decides it (parent plan T8); every name derives from this prefix.
const packagePrefix = "@vegardit/portable-postgres-";
const binariesPackage = packagePrefix + "binaries";
const wrapperPackage = "@vegardit/portable-postgres";
const repository = "https://github.com/vegardit/portable-postgres";

const platforms: Record<ArtifactTarget, { label: string; os: string; cpu: string; libc?: string }> =
  {
    "linux-x64-glibc": { label: "Linux x64 with glibc", os: "linux", cpu: "x64", libc: "glibc" },
    "linux-arm64-glibc": {
      label: "Linux arm64 with glibc",
      os: "linux",
      cpu: "arm64",
      libc: "glibc",
    },
    "linux-x64-musl": { label: "Linux x64 with musl", os: "linux", cpu: "x64", libc: "musl" },
    "linux-arm64-musl": { label: "Linux arm64 with musl", os: "linux", cpu: "arm64", libc: "musl" },
    "macos-arm64": { label: "macOS on Apple silicon", os: "darwin", cpu: "arm64" },
    "windows-x64": { label: "Windows x64", os: "win32", cpu: "x64" },
  };

/** The part of an archive's manifest that the packages need; release validation checked the rest. */
const packagedManifestSchema = z.object({
  target: z.enum(artifactTargets),
  postgresqlVersion: z.string(),
  packagingRevision: z.number().int().positive(),
  licenseInventory: licenseInventorySchema,
  hostRequirements: hostRequirementsSchema.nullable(),
});

/**
 * `18.7-r1` becomes `18.7.1`: npm needs three numbers, and update tools then offer a new packaging revision or
 * PostgreSQL minor release as an update within the major.
 */
export function npmVersion(nativeVersion: string): string {
  const parts = /^(\d+)\.(\d+)-r([1-9]\d*)$/.exec(nativeVersion);
  if (parts === null) throw new Error("Not a native version: " + nativeVersion);
  return `${parts[1]}.${parts[2]}.${parts[3]}`;
}

/** Writes the seven package directories into `output`, a new directory, and returns their paths. */
export async function buildNpmPackages(assets: string, output: string): Promise<string[]> {
  const existing = await lstat(output).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (existing) {
    throw Object.assign(new Error(`EEXIST: package output already exists: ${output}`), {
      code: "EEXIST",
      path: output,
    });
  }
  const descriptors = (await readdir(assets)).filter(name =>
    /^portable-postgres-\d+\.\d+-r\d+\.json$/.test(name)
  );
  if (descriptors.length !== 1) {
    throw new Error(
      `Expected one release descriptor in ${assets}, found: ${descriptors.join(", ")}`,
    );
  }
  // Verify the exact copies that will ship, even if a download is replaced during packaging.
  await using staging = await mkdtempDisposable(join(dirname(output), ".npm-packages-"));
  const directory = join(staging.path, "binaries");
  await mkdir(directory);
  const descriptorPath = join(directory, "descriptor.json");
  await copyFile(join(assets, descriptors[0]!), descriptorPath);
  const descriptor = await readReleaseDescriptor(descriptorPath);
  if (descriptors[0] !== `portable-postgres-${descriptor.version}.json`) {
    throw new Error(`${descriptors[0]} describes version ${descriptor.version}`);
  }
  const listed = Object.keys(descriptor.archives).sort();
  if (listed.join(",") !== [...artifactTargets].sort().join(",")) {
    throw new Error(`The descriptor lists ${listed.join(", ")}, not every target`);
  }
  const version = npmVersion(descriptor.version);
  const postgresql = descriptor.version.split("-")[0]!;

  const metadata = {
    homepage: repository + "#readme",
    repository: { type: "git", url: "git+" + repository + ".git" },
  };
  for (const target of artifactTargets) {
    requireArchiveName(descriptor, target);
    const expected = descriptor.archives[target]!;
    const name = nativeArchiveName(target, descriptor.version);
    const platformDirectory = join(staging.path, target);
    await mkdir(platformDirectory);
    const source = join(assets, name);
    const archive = join(platformDirectory, name);
    // Reject a wrong-sized download before copying it. The staged bytes still need their own check.
    await checkArchiveSize(source, expected.size);
    await copyFile(source, archive);
    await checkArchiveSize(archive, expected.size);
    if (await fileSha256(archive) !== expected.sha256) {
      throw new Error(`${name} does not match the descriptor's SHA-256`);
    }
    // The manifest inside the verified archive, not the separately published copy, which no digest covers.
    const manifest = packagedManifestSchema.parse(JSON.parse(await archivedManifestText(archive)));
    if (
      manifest.target !== target
      || `${manifest.postgresqlVersion}-r${manifest.packagingRevision}` !== descriptor.version
    ) {
      throw new Error(
        `${name} contains the manifest of ${manifest.target} ${manifest.postgresqlVersion}`
          + `-r${manifest.packagingRevision}`,
      );
    }
    requireReviewed(name, manifest);
    const { label, os, cpu, libc } = platforms[target];
    await copyFile(join(root, "LICENSE.txt"), join(platformDirectory, "LICENSE.txt"));
    await writeFile(join(platformDirectory, "LICENSE.md"),
      platformLicense(target, name, descriptor.tag, manifest.licenseInventory));
    await writeFile(
      join(platformDirectory, "README.md"),
      `# ${packagePrefix}${target}\n\n`
        + `The ${label} archive of [portable-postgres](${repository}) \`${descriptor.tag}\`, unmodified: `
        + `PostgreSQL ${postgresql} with bundled extensions.\n\n`
        + `Install \`${binariesPackage}\` instead, which selects this package on matching hosts and carries `
        + `the archive's SHA-256. The licenses are in \`LICENSE.md\`.\n`,
    );
    await writeJson(join(platformDirectory, "package.json"), {
      name: packagePrefix + target,
      version,
      description: `PostgreSQL ${postgresql} with bundled extensions for ${label}: the archive of `
        + `portable-postgres ${descriptor.tag} for ${wrapperPackage}.`,
      keywords: ["postgres", "postgresql", "embedded", "portable-postgres"],
      ...metadata,
      license: "SEE LICENSE IN LICENSE.md",
      os: [os],
      cpu: [cpu],
      ...libc === undefined ? {} : { libc: [libc] },
      // The archive is the only export: resolving it runs no code, and the package contains none.
      exports: { "./archive": "./" + name, "./package.json": "./package.json" },
      files: [name, "LICENSE.md", "LICENSE.txt"],
    });
  }

  await copyFile(join(import.meta.dirname, "index.js"), join(directory, "index.js"));
  await copyFile(join(root, "LICENSE.txt"), join(directory, "LICENSE.txt"));
  await writeFile(
    join(directory, "index.d.ts"),
    `/** A target of this release. */\n`
      + `export type Target = ${
        artifactTargets.map(target => JSON.stringify(target)).join(" | ")
      };\n\n`
      + `/**\n`
      + ` * Returns the path of the target's archive, or \`undefined\` when its platform package is not installed.\n`
      + ` * Check the archive against the SHA-256 in \`descriptor.json\` before using it.\n`
      + ` */\n`
      + `export function archivePath(target: Target): string | undefined;\n`,
  );
  await writeFile(join(directory, "README.md"),
    binariesReadme(postgresql, version, descriptor.tag));
  // The wrapper's floor is the Node.js that its CI tests this package with.
  const wrapper = JSON.parse(
    await readFile(join(root, "wrappers/node/package.json"), "utf8"),
  ) as { engines: { node: string } };
  await writeJson(join(directory, "package.json"), {
    name: binariesPackage,
    version,
    description:
      `PostgreSQL ${postgresql} with bundled extensions for ${wrapperPackage}: the archives of `
      + `portable-postgres ${descriptor.tag} for Linux, macOS and Windows.`,
    keywords: ["postgres", "postgresql", "embedded", "embedded-postgres", "portable", "testing"],
    ...metadata,
    license: "Apache-2.0",
    type: "module",
    sideEffects: false,
    exports: {
      ".": { types: "./index.d.ts", default: "./index.js" },
      "./descriptor.json": "./descriptor.json",
      "./package.json": "./package.json",
    },
    types: "./index.d.ts",
    files: ["index.js", "index.d.ts", "descriptor.json", "LICENSE.txt"],
    engines: { node: wrapper.engines.node },
    // Exact versions: the descriptor's digests belong to exactly these archives.
    optionalDependencies: Object.fromEntries(
      artifactTargets.map(target => [packagePrefix + target, version]),
    ),
  });
  // Claim the destination exclusively. Renaming over an existing empty directory can replace caller data.
  await mkdir(output, { mode: 0o700 });
  const written: string[] = [];
  try {
    for (const name of [...artifactTargets, "binaries"]) {
      const destination = join(output, name);
      await rename(join(staging.path, name), destination);
      written.push(destination);
    }
    return written;
  } catch (error) {
    // Only what this call moved: anything else in the directory is not ours to delete.
    for (const destination of written) await rm(destination, { recursive: true, force: true });
    try {
      await rmdir(output);
    } catch {
      // Not empty: another process wrote to it.
    }
    throw error;
  }
}

async function checkArchiveSize(path: string, expected: number): Promise<void> {
  const { size } = await stat(path);
  if (size !== expected) {
    throw new Error(`${basename(path)} has ${size} bytes, the descriptor says ${expected}`);
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2) + "\n");
}

function platformLicense(
  target: ArtifactTarget,
  archive: string,
  tag: string,
  inventory: LicenseInventory,
): string {
  const rows = inventory.components.map(component =>
    `| ${component.id} | ${component.licenses.join(", ")} |`
  );
  return [
    `# Licenses of ${packagePrefix}${target}`,
    "",
    "This package's own files (`package.json`, `README.md` and this file) are released under the Apache",
    "License 2.0; see `LICENSE.txt`.",
    "",
    `\`${archive}\` is the unmodified archive of portable-postgres \`${tag}\`. PostgreSQL, its extensions and`,
    "their dependencies in it keep their own licenses (SPDX identifiers):",
    "",
    "| Component | Licenses |",
    "| --------- | -------- |",
    ...rows,
    "",
    "The archive's `notices/` directory holds their license texts and notices.",
    "Before you redistribute the archive, read the conditions in the License section of the project README:",
    `${repository}#license`,
    "",
  ].join("\n");
}

function binariesReadme(postgresql: string, version: string, tag: string): string {
  return [
    `# ${binariesPackage}`,
    "",
    `PostgreSQL ${postgresql} with the bundled extensions of [portable-postgres](${repository}), native release`,
    `\`${tag}\`, for [\`${wrapperPackage}\`](${repository}/tree/main/wrappers/node).`,
    "Its version selects the PostgreSQL release; install it next to the wrapper:",
    "",
    "```sh",
    `npm install --save-dev ${wrapperPackage} ${binariesPackage}@${version}`,
    "```",
    "",
    "It installs only the archive for your platform, as an optional dependency, and carries the release's",
    "`descriptor.json` with the URL, SHA-256 and size of every archive.",
    "`archivePath(target)` returns the path of a target's archive, or `undefined` when its package is not",
    "installed; check the archive against the descriptor's SHA-256 before using it.",
    "",
    "This package is released under the Apache License 2.0. The `LICENSE.md` of each platform package lists",
    "the licenses of the archive's components.",
    "",
  ].join("\n");
}

if (import.meta.main) {
  const [assets, output] = process.argv.slice(2);
  if (!assets || !output) {
    throw new Error("Expected the release assets directory and a new output directory.");
  }
  for (const directory of await buildNpmPackages(resolve(assets), resolve(output)))
    console.log(directory);
}
