/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks the owned instance directory without a real installation. */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createInstanceDirectory, deleteInstanceDirectory } from "../src/instance-directory.ts";

const windows = process.platform === "win32";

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

test("removes the emptied directory on a retry after its removal failed without owner.json", {
  skip: process.platform !== "win32" && process.getuid?.() === 0
    && "root ignores directory permissions",
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), "portable-postgres-directory-"));
  const directory = await createInstanceDirectory(parent);
  // The removal of the directory itself fails, but not the deletion of the files in it: on Linux and macOS because
  // the parent is read-only, on Windows because the directory is another process's working directory, which that
  // process holds open without sharing its deletion. Deny entries in the access lists are no substitute: Node opens a
  // directory for removal with backup semantics, which take an administrator whose backup and restore privileges are
  // enabled past them, presumably as on GitHub's runners, where such entries did not stop the removal.
  let holder: ChildProcess | undefined;
  const release = async (): Promise<void> => {
    if (holder === undefined) {
      await chmod(parent, 0o700);
      return;
    }
    if (holder.pid === undefined || holder.exitCode !== null || holder.signalCode !== null) return;
    const ended = new Promise(resolve => holder?.once("exit", resolve));
    holder.kill();
    await ended;
  };
  try {
    if (windows) {
      const started = spawn(process.execPath, [
        "-e",
        "process.stdout.write('running'); setTimeout(() => {}, 60_000)",
      ], {
        cwd: directory.path,
        stdio: ["ignore", "pipe", "ignore"],
      });
      holder = started;
      // Only a process that runs surely holds its working directory; its spawn event can come earlier, which
      // presumably let the removal succeed once on GitHub's runners.
      await new Promise<void>((resolve, reject) => {
        started.stdout.once("data", () => resolve());
        started.once("error", reject);
        started.once("exit",
          () => reject(new Error("The process that holds the directory ended before it ran")));
      });
    } else {
      await chmod(parent, 0o500);
    }
    await assert.rejects(deleteInstanceDirectory(directory));
    await assert.rejects(stat(join(directory.path, "owner.json")), { code: "ENOENT" });
    await release();
    // What appeared after the check is not known to be the handle's, so the retry does not delete it.
    await writeFile(join(directory.path, "later"), "");
    await assert.rejects(deleteInstanceDirectory(directory), { code: "ENOTEMPTY" });
    await rm(join(directory.path, "later"));
    await deleteInstanceDirectory(directory);
    assert.deepEqual(await readdir(parent), []);
    // Once it is gone, another retry finds nothing left to do.
    await deleteInstanceDirectory(directory);
  } finally {
    await release().catch(() => {});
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
