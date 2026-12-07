/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks the owned instance directory without a real installation. */
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createInstanceDirectory, deleteInstanceDirectory } from "../src/instance-directory.ts";

test("keeps owner.json until everything else is deleted, so that a failed delete can be retried", {
  skip: process.platform === "win32"
    ? "the test denies a deletion through POSIX directory permissions"
    : process.getuid?.() === 0 && "root ignores directory permissions",
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), "portable-postgres-directory-"));
  const directory = await createInstanceDirectory(parent);
  const locked = join(directory.data, "locked");
  try {
    await mkdir(locked, { recursive: true });
    await writeFile(join(locked, "file"), "");
    // Without write permission on its directory, the file cannot be deleted.
    await chmod(locked, 0o500);
    await assert.rejects(deleteInstanceDirectory(directory));
    assert.ok((await stat(join(directory.path, "owner.json"))).isFile());
    await chmod(locked, 0o700);
    await deleteInstanceDirectory(directory);
    assert.deepEqual(await readdir(parent), []);
  } finally {
    await chmod(locked, 0o700).catch(() => {});
    await rm(parent, { recursive: true, force: true });
  }
});

test("deletes nothing when owner.json names another handle or is missing", async () => {
  const parent = await mkdtemp(join(tmpdir(), "portable-postgres-directory-"));
  try {
    const directory = await createInstanceDirectory(parent);
    const kept = join(directory.path, "kept");
    await writeFile(kept, "");
    const ownerFile = join(directory.path, "owner.json");
    const owner = JSON.parse(await readFile(ownerFile, "utf8")) as Record<string, unknown>;
    await writeFile(ownerFile, JSON.stringify({ ...owner, token: "another handle" }));
    await assert.rejects(deleteInstanceDirectory(directory), /belongs to another handle/);
    await rm(ownerFile);
    await assert.rejects(deleteInstanceDirectory(directory), /has no readable owner\.json/);
    assert.ok((await stat(kept)).isFile());
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
