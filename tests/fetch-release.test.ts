/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks that a released archive is only handed on when it matches its release descriptor. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { artifactTargets } from "../binaries/artifact/runtime-layout.ts";
import { readReleaseDescriptor, requireArchiveName } from "../binaries/descriptor.ts";
import { fetchReleaseArchive } from "../binaries/fetch-release.ts";
import { root } from "../binaries/paths.ts";
import { temporaryDirectories } from "./temporary-directories.ts";

const { directory: createDirectory, cleanup } = temporaryDirectories("fetch-release");
afterEach(cleanup);

const content = "released archive";
const sha256 = createHash("sha256").update(content).digest("hex");

/** Writes a descriptor with one `linux-x64-glibc` archive served from a data URL. */
async function descriptor(
  directory: string,
  archive: Partial<{ sha256: string; size: number }> = {},
): Promise<string> {
  const path = join(directory, "portable-postgres-18.7-r1.json");
  await writeFile(
    path,
    JSON.stringify({
      version: "18.7-r1",
      tag: "native-v18.7-r1",
      archives: {
        "linux-x64-glibc": {
          url: "data:application/octet-stream," + encodeURIComponent(content),
          sha256,
          size: Buffer.byteLength(content),
          ...archive,
        },
      },
    }),
  );
  return path;
}

it("prints only the archive path, which the Wrapper workflow captures", async () => {
  const directory = await createDirectory();
  const downloads = join(directory, "downloads");
  const { stdout } = await promisify(execFile)(process.execPath, [
    join(root, "binaries/fetch-release.ts"),
    await descriptor(directory),
    "linux-x64-glibc",
    downloads,
  ]);
  const lines = stdout.split("\n");
  expect(lines).toHaveLength(2);
  expect(lines[1]).toBe("");
  await expect(readFile(lines[0]!, "utf8")).resolves.toBe(content);
});

it("hands on the target's archive when digest and size match the descriptor", async () => {
  const directory = await createDirectory();
  const downloads = join(directory, "downloads");
  const path = await fetchReleaseArchive(await descriptor(directory), "linux-x64-glibc", downloads);
  await expect(readFile(path, "utf8")).resolves.toBe(content);
  await expect(
    fetchReleaseArchive(await descriptor(directory, { size: 1 }), "linux-x64-glibc", downloads),
  ).rejects.toThrow("the descriptor says 1");
  await expect(readFile(path, "utf8")).resolves.toBe(content);
});

it("keeps nothing of an archive whose digest or size disagrees with the descriptor", async () => {
  const directory = await createDirectory();
  const downloads = join(directory, "downloads");
  await expect(
    fetchReleaseArchive(
      await descriptor(directory, { sha256: "0".repeat(64) }),
      "linux-x64-glibc",
      downloads,
    ),
  ).rejects.toThrow("integrity check failed");
  await expect(
    fetchReleaseArchive(await descriptor(directory, { size: 1 }), "linux-x64-glibc", downloads),
  ).rejects.toThrow(`has ${Buffer.byteLength(content)} bytes, the descriptor says 1`);
  await expect(readdir(downloads)).resolves.toEqual([]);
});

it("reads the release that the wrapper pins, with its own archive for every target", async () => {
  // The Wrapper workflow downloads this release for each target, but it does not run when only the
  // descriptor rules change.
  const pinned = await readReleaseDescriptor(join(root, "wrappers/node/test/native-release.json"));
  expect(Object.keys(pinned.archives).sort()).toEqual([...artifactTargets].sort());
  // The download checks only the digest, which a new version with the previous release's URLs would pass.
  for (const target of artifactTargets) requireArchiveName(pinned, target);
});

it("refuses a target that the descriptor does not list", async () => {
  const directory = await createDirectory();
  await expect(
    fetchReleaseArchive(await descriptor(directory), "windows-x64", join(directory, "downloads")),
  ).rejects.toThrow("has no windows-x64 archive for native-v18.7-r1");
});
