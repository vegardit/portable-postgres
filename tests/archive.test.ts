/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks archive header normalization independently of the native binaries in the payload. */
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { writeNativeArchive } from "../binaries/artifact/archive.ts";
import { artifactManifestName } from "../binaries/artifact/artifact.ts";
import { archivedManifestText } from "../binaries/release.ts";

// Removes a file right after the packer has listed its directory, as a concurrent cleanup would.
const vanishing = vi.hoisted((): { path?: string } => ({}));
vi.mock(import("node:fs/promises"), async importOriginal => {
  const actual = await importOriginal();
  const readdir = async (...args: Parameters<typeof actual.readdir>): Promise<unknown> => {
    const entries: unknown = await actual.readdir(...args);
    if (vanishing.path !== undefined) {
      await actual.rm(vanishing.path);
      delete vanishing.path;
    }
    return entries;
  };
  return { ...actual, readdir: readdir as typeof actual.readdir };
});

it("fails instead of packing an installation without a file that it listed", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "portable-postgres-archive-"));
  try {
    const installation = join(temporary, "installation");
    await mkdir(installation);
    await writeFile(join(installation, "kept"), "kept");
    await writeFile(join(installation, "removed"), "removed");
    vanishing.path = join(installation, "removed");
    await expect(writeNativeArchive(installation, join(temporary, "archive.tar.gz"))).rejects
      .toThrow("ENOENT");
  } finally {
    delete vanishing.path;
    await rm(temporary, { recursive: true, force: true });
  }
});

it("refuses to read the manifest of an archive whose compressed data is cut off", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "portable-postgres-archive-"));
  try {
    const installation = join(temporary, "installation");
    await mkdir(installation);
    await writeFile(join(installation, artifactManifestName), "{}");
    const archive = join(temporary, "archive.tar.gz");
    await writeNativeArchive(installation, archive);
    await expect(archivedManifestText(archive)).resolves.toBe("{}");
    // Without the gzip trailer the tar data is still complete, so only the decompression notices.
    await writeFile(archive, (await readFile(archive)).subarray(0, -8));
    await expect(archivedManifestText(archive)).rejects.toThrow("unexpected end of file");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

it("refuses to pack a name that would need a PAX header", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "portable-postgres-archive-"));
  try {
    const installation = join(temporary, "candidate installation");
    await mkdir(join(installation, "share"), { recursive: true });
    await writeFile(join(installation, "share/café.txt"), "a non-ASCII name");
    await expect(writeNativeArchive(installation, join(temporary, "archive.tar.gz"))).rejects
      .toThrow('unsupported header type "x"');
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

it("packs anonymous ownership, fixed timestamps, and sorted entries despite input mtime changes", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "portable-postgres-archive-"));
  try {
    const installation = join(temporary, "candidate installation");
    await mkdir(join(installation, "sub"), { recursive: true });
    const file = join(installation, "z-last");
    await writeFile(file, "file");
    await writeFile(join(installation, "sub/a file"), "nested file");
    const windows = process.platform === "win32";
    if (!windows) await symlink("z-last", join(installation, "link"));

    const first = join(temporary, "first.tar.gz");
    const second = join(temporary, "second.tar.gz");
    await writeNativeArchive(installation, first);
    const later = new Date("2020-01-01T00:00:00Z");
    await utimes(file, later, later);
    await writeNativeArchive(installation, second);
    const compressed = await readFile(first);
    expect(compressed.equals(await readFile(second))).toBe(true);
    expect(compressed.readUInt32LE(4)).toBe(0);

    const archive = gunzipSync(compressed);
    const paths: string[] = [];
    for (let offset = 0; archive[offset];) {
      const field = (start: number, length: number) =>
        archive.toString("ascii", offset + start, offset + start + length).split("\0")[0]!;
      const size = Number.parseInt(field(124, 12), 8);
      paths.push(field(0, 100));
      // Empty owner fields carry no builder identity; tar readers treat them as user and group 0.
      for (const [start, length] of [[108, 8], [116, 8], [265, 32], [297, 32]] as const) {
        expect(field(start, length).trim()).toBe("");
      }
      expect(Number.parseInt(field(100, 8), 8) & 0o022).toBe(0);
      expect(Number.parseInt(field(136, 12), 8)).toBe(946_684_800);
      offset += 512 + Math.ceil(size / 512) * 512;
    }
    expect(paths).toEqual([
      "./",
      ...(windows ? [] : ["./link"]),
      "./sub/",
      "./sub/a file",
      "./z-last",
    ]);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
