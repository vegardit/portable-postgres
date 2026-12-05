/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Builds small synthetic installations that follow the artifact contract, for tests that need no real archive. */
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { executableNames, requiredExtensions } from "../src/compatibility.ts";
import { hostTarget, type Target } from "../src/platform.ts";

export interface Fixture {
  readonly root: string;
  readonly target: Target;
  /** The manifest as written; tests change a copy and write it back with `writeManifest`. */
  readonly manifest: Record<string, unknown> & { files: Array<Record<string, unknown>> };
  readonly writeManifest: (manifest: unknown) => Promise<void>;
  readonly remove: () => Promise<void>;
}

/**
 * Creates a minimal installation for the host with the required programs, extension payloads and, on POSIX, a link.
 */
export async function createFixture(): Promise<Fixture> {
  const target = hostTarget();
  const windows = target === "windows-x64";
  const root = await mkdtemp(join(tmpdir(), "portable-postgres-fixture-"));
  const files: Array<Record<string, unknown>> = [];
  const addFile = async (path: string, content: string, executable: boolean): Promise<void> => {
    const full = join(root, ...path.split("/"));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
    if (!windows) await chmod(full, executable ? 0o755 : 0o644);
    files.push({
      path,
      kind: "file",
      sha256: createHash("sha256").update(content).digest("hex"),
      executable: executable && !windows,
    });
  };
  for (const name of executableNames)
    await addFile(`bin/${name}${windows ? ".exe" : ""}`, `program ${name}\n`, true);
  await addFile("lib/libpq.so.5.18", "library\n", false);
  for (const name of requiredExtensions) {
    await addFile(`share/extension/${name}.control`, "default_version = '1.0'\n", false);
    await addFile(`share/extension/${name}--1.0.sql`, `-- ${name}\n`, false);
  }
  if (!windows) {
    await symlink("libpq.so.5.18", join(root, "lib", "libpq.so.5"));
    files.push({ path: "lib/libpq.so.5", kind: "symlink", target: "libpq.so.5.18" });
  }
  files.sort((left, right) => (left["path"] as string) < (right["path"] as string) ? -1 : 1);
  const manifest = {
    format: "portable-postgres-native",
    formatVersion: 1,
    packagingRevision: 1,
    target,
    postgresqlVersion: "18.7",
    executables: Object.fromEntries(
      executableNames.map(name => [name, `bin/${name}${windows ? ".exe" : ""}`]),
    ),
    extensions: requiredExtensions.map(name => ({
      name,
      version: "1.0",
      control: `share/extension/${name}.control`,
      sql: [`share/extension/${name}--1.0.sql`],
      libraries: [],
    })),
    files,
  };
  const writeManifest = async (value: unknown): Promise<void> => {
    await writeFile(join(root, "native-artifact.json"), JSON.stringify(value, null, 2));
  };
  await writeManifest(manifest);
  return {
    root,
    target,
    manifest,
    writeManifest,
    remove: () => rm(root, { recursive: true, force: true }),
  };
}
