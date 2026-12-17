/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks the npm packages made from a native release: their layout, their inputs, and the archive resolver. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  cp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { writeNativeArchive } from "../binaries/artifact/archive.ts";
import { artifactManifestName, type ArtifactTarget } from "../binaries/artifact/artifact.ts";
import { artifactTargets } from "../binaries/artifact/runtime-layout.ts";
import type { ReleaseDescriptor } from "../binaries/descriptor.ts";
import { buildNpmPackages, npmVersion } from "../binaries/npm/build.ts";
import * as release from "../binaries/release.ts";
import { nativeArchiveName } from "../binaries/sources/version.ts";
import { temporaryDirectories } from "./temporary-directories.ts";

const { directory, cleanup } = temporaryDirectories("npm");
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

vi.mock(import("node:fs/promises"), async importOriginal => {
  const fs = await importOriginal();
  return {
    ...fs,
    copyFile: vi.fn<typeof copyFile>(fs.copyFile),
    rename: vi.fn<typeof rename>(fs.rename),
  };
});

const version = "18.7-r1";
const tag = "native-v" + version;
const descriptorName = `portable-postgres-${version}.json`;

type FixtureManifest = Record<string, unknown> & {
  licenseInventory: { status: string; components: unknown[] };
};

/**
 * Writes the assets of a fixture release: six small archives whose manifests carry a reviewed license
 * inventory, and the descriptor that names them. `alter` changes one target's manifest before packing.
 */
async function releaseAssets(
  alter?: { target: ArtifactTarget; manifest: (manifest: FixtureManifest) => void },
): Promise<string> {
  const assets = await directory();
  const archives: Record<string, { url: string; sha256: string; size: number }> = {};
  for (const target of artifactTargets) {
    const installation = await directory();
    const manifest: FixtureManifest = {
      target,
      postgresqlVersion: "18.7",
      packagingRevision: 1,
      licenseInventory: {
        status: "verified",
        components: [{
          id: "postgresql",
          licenses: ["PostgreSQL", "BSD-3-Clause"],
          status: "verified",
          files: ["bin/postgres"],
          notices: ["notices/postgresql.txt"],
          noticeSha256: { "notices/postgresql.txt": "a".repeat(64) },
          evidence: ["fixture"],
        }],
      },
      hostRequirements: { status: "verified", os: "fixture", cpu: "fixture", libraries: [] },
    };
    if (alter?.target === target) alter.manifest(manifest);
    await writeFile(join(installation, artifactManifestName), JSON.stringify(manifest));
    const name = nativeArchiveName(target, version);
    await writeNativeArchive(installation, join(assets, name));
    const bytes = await readFile(join(assets, name));
    archives[target] = {
      url: `https://github.com/vegardit/portable-postgres/releases/download/${tag}/${name}`,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
    };
  }
  await writeFile(
    join(assets, descriptorName),
    JSON.stringify({ version, tag, archives }, null, 2) + "\n",
  );
  return assets;
}

type PackageJson = Record<string, unknown> & { files: string[]; engines?: unknown };

const readPackage = async (path: string): Promise<PackageJson> =>
  JSON.parse(await readFile(path, "utf8")) as PackageJson;

const readDescriptor = async (assets: string): Promise<ReleaseDescriptor> =>
  JSON.parse(await readFile(join(assets, descriptorName), "utf8")) as ReleaseDescriptor;

it("turns a native version into an npm version", () => {
  expect(npmVersion("18.7-r1")).toBe("18.7.1");
  expect(npmVersion("19.0-r12")).toBe("19.0.12");
  expect(() => npmVersion("18.7")).toThrow("Not a native version");
});

it("makes a binaries package and one data-only platform package per target", async () => {
  const assets = await releaseAssets();
  const output = join(await directory(), "packages");
  const written = await buildNpmPackages(assets, output);
  expect(written).toHaveLength(7);

  const binaries = join(output, "binaries");
  const manifest = await readPackage(join(binaries, "package.json"));
  expect(manifest).toMatchObject({
    name: "@vegardit/portable-postgres-binaries",
    version: "18.7.1",
    license: "Apache-2.0",
    type: "module",
    engines: (await readPackage("wrappers/node/package.json")).engines,
    optionalDependencies: Object.fromEntries(
      artifactTargets.map(target => ["@vegardit/portable-postgres-" + target, "18.7.1"]),
    ),
  });
  expect(manifest["scripts"]).toBeUndefined();
  // The release's descriptor, byte for byte.
  await expect(readFile(join(binaries, "descriptor.json"), "utf8")).resolves.toBe(
    await readFile(join(assets, descriptorName), "utf8"),
  );
  const binariesFiles = [
    "LICENSE.txt",
    "README.md",
    "descriptor.json",
    "index.d.ts",
    "index.js",
    "package.json",
  ];
  expect((await readdir(binaries)).sort()).toEqual(binariesFiles);
  // npm packs the README and the manifest even when `files` does not list them.
  expect([...manifest.files, "README.md", "package.json"].sort()).toEqual(binariesFiles);

  for (const target of artifactTargets) {
    const platform = join(output, target);
    const name = nativeArchiveName(target, version);
    const platformManifest = await readPackage(join(platform, "package.json"));
    const [system, cpu] = target.split("-");
    expect(platformManifest).toMatchObject({
      name: "@vegardit/portable-postgres-" + target,
      version: "18.7.1",
      os: [system === "windows" ? "win32" : system === "macos" ? "darwin" : "linux"],
      cpu: [cpu],
      license: "SEE LICENSE IN LICENSE.md",
      exports: { "./archive": "./" + name, "./package.json": "./package.json" },
    });
    expect(platformManifest["scripts"]).toBeUndefined();
    expect(platformManifest["libc"]).toEqual(
      target.startsWith("linux-") ? [target.split("-")[2]] : undefined,
    );
    // No JavaScript: nothing of a platform package runs before its archive's digest is checked.
    const platformFiles = ["LICENSE.md", "LICENSE.txt", "README.md", "package.json", name];
    expect((await readdir(platform)).sort()).toEqual(platformFiles);
    expect([...platformManifest.files, "README.md", "package.json"].sort()).toEqual(platformFiles);
    await expect(readFile(join(platform, name))).resolves.toEqual(
      await readFile(join(assets, name)),
    );
    const license = await readFile(join(platform, "LICENSE.md"), "utf8");
    expect(license).toContain("| postgresql | PostgreSQL, BSD-3-Clause |");
    expect(license).toContain("https://github.com/vegardit/portable-postgres#license");
    await expect(readFile(join(platform, "LICENSE.txt"), "utf8")).resolves.toBe(
      await readFile("LICENSE.txt", "utf8"),
    );
  }
});

it("packages the checked bytes when the original downloads change", async () => {
  const assets = await releaseAssets();
  const target = artifactTargets[0];
  const name = nativeArchiveName(target, version);
  const originalArchive = await readFile(join(assets, name));
  const originalDescriptor = await readFile(join(assets, descriptorName));
  const readManifest = release.archivedManifestText;
  vi.spyOn(release, "archivedManifestText").mockImplementation(async path => {
    const manifest = await readManifest(path);
    if (basename(path) === name) {
      await writeFile(join(assets, name), "replaced download");
      await writeFile(join(assets, descriptorName), "{}");
    }
    return manifest;
  });
  const output = join(await directory(), "packages");
  await buildNpmPackages(assets, output);
  await expect(readFile(join(output, target, name))).resolves.toEqual(originalArchive);
  await expect(readFile(join(output, "binaries", "descriptor.json"))).resolves.toEqual(
    originalDescriptor,
  );
});

it("can retry a failed package write and preserves an existing output", async () => {
  const assets = await releaseAssets();
  const output = join(await directory(), "packages");
  vi.mocked(copyFile).mockRejectedValueOnce(new Error("copy failed"));
  await expect(buildNpmPackages(assets, output)).rejects.toThrow("copy failed");
  await expect(readdir(output)).rejects.toThrow("ENOENT");
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(rename).mockImplementationOnce(fs.rename).mockImplementationOnce(async () => {
    // Exercise rollback of an output that already contains one real package.
    await expect(readdir(output)).resolves.toEqual([artifactTargets[0]]);
    throw new Error("move failed");
  });
  await expect(buildNpmPackages(assets, output)).rejects.toThrow("move failed");
  await expect(readdir(output)).rejects.toThrow("ENOENT");
  await expect(buildNpmPackages(assets, output)).resolves.toHaveLength(7);
  const marker = join(output, "caller.txt");
  await writeFile(marker, "keep");
  vi.mocked(copyFile).mockClear();
  await expect(buildNpmPackages(assets, output)).rejects.toThrow("EEXIST");
  expect(copyFile).not.toHaveBeenCalled();
  await expect(readFile(marker, "utf8")).resolves.toBe("keep");
});

it("resolves the archive of an installed platform package and nothing for an absent one", async () => {
  const output = join(await directory(), "packages");
  await buildNpmPackages(await releaseAssets(), output);
  // A flat node_modules with the binaries package and one platform package, as npm installs them.
  // Node's resolver returns real paths, and macOS keeps the temporary directory behind a symlink.
  const project = await realpath(await directory());
  const scope = join(project, "node_modules", "@vegardit");
  await mkdir(scope, { recursive: true });
  await cp(join(output, "binaries"), join(scope, "portable-postgres-binaries"), {
    recursive: true,
  });
  await cp(join(output, "linux-x64-glibc"), join(scope, "portable-postgres-linux-x64-glibc"), {
    recursive: true,
  });
  // A real Node.js process, because the test runner's module loader is not Node's resolver.
  const result = spawnSync(process.execPath, [
    "--input-type=module",
    "--eval",
    `import { archivePath } from "@vegardit/portable-postgres-binaries";
    let unknown;
    try { archivePath("linux-x64"); } catch (error) { unknown = error.constructor.name; }
    console.log(JSON.stringify({
      installed: archivePath("linux-x64-glibc"),
      absent: archivePath("windows-x64") ?? null,
      unknown,
    }));`,
  ], { cwd: project, encoding: "utf8", windowsHide: true });
  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toEqual({
    installed: join(scope, "portable-postgres-linux-x64-glibc",
      nativeArchiveName("linux-x64-glibc", version)),
    absent: null,
    unknown: "TypeError",
  });
});

it("writes nothing when an input disagrees with the descriptor", async () => {
  const cases: Array<[string, () => Promise<string>, string | RegExp]> = [
    ["a tag for another revision", async () => {
      const assets = await releaseAssets();
      const descriptor = await readDescriptor(assets);
      await writeFile(join(assets, descriptorName),
        JSON.stringify({ ...descriptor, tag: "native-v18.7-r2" }));
      return assets;
    }, /tag.*native-v18\.7-r1/i],
    ["a changed archive", async () => {
      const assets = await releaseAssets();
      const name = nativeArchiveName("windows-x64", version);
      const bytes = await readFile(join(assets, name));
      bytes[bytes.length - 1] = bytes.at(-1)! ^ 1;
      await writeFile(join(assets, name), bytes);
      return assets;
    }, "does not match the descriptor's SHA-256"],
    ["a size that disagrees", async () => {
      const assets = await releaseAssets();
      const descriptor = await readDescriptor(assets);
      descriptor.archives["macos-arm64"]!.size += 1;
      await writeFile(join(assets, descriptorName), JSON.stringify(descriptor));
      return assets;
    }, /bytes, the descriptor says/],
    ["a URL of another release", async () => {
      const assets = await releaseAssets();
      const descriptor = await readDescriptor(assets);
      const archive = descriptor.archives["linux-x64-glibc"]!;
      archive.url = archive.url.replaceAll(version, "18.7-r2");
      await writeFile(join(assets, descriptorName), JSON.stringify(descriptor));
      return assets;
    }, "URL does not name portable-postgres-18.7-r1-linux-x64-glibc"],
    ["a missing target", async () => {
      const assets = await releaseAssets();
      const descriptor = await readDescriptor(assets);
      delete descriptor.archives["linux-arm64-musl"];
      await writeFile(join(assets, descriptorName), JSON.stringify(descriptor));
      return assets;
    }, "not every target"],
    ["the manifest of another target", () =>
      releaseAssets({
        target: "linux-x64-musl",
        manifest: manifest => {
          manifest["target"] = "linux-x64-glibc";
        },
      }), "contains the manifest of linux-x64-glibc"],
    ["an unreviewed archive", () =>
      releaseAssets({
        target: "windows-x64",
        manifest: manifest => {
          manifest.licenseInventory.status = "pending";
        },
      }), "has not passed the license and host review"],
    ["an archive without host review", () =>
      releaseAssets({
        target: "macos-arm64",
        manifest: manifest => {
          manifest["hostRequirements"] = null;
        },
      }), "has not passed the license and host review"],
  ];
  for (const [label, assets, error] of cases) {
    const output = join(await directory(), "packages");
    await expect(buildNpmPackages(await assets(), output), label).rejects.toThrow(error);
    await expect(readdir(output), label).rejects.toThrow("ENOENT");
  }
});
