/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Writes an archive's entries into a new directory. Every entry is checked before it is written, against the path and
 * link rules of the artifact contract (docs/native-artifact.md, "Paths, links, and permissions"). A link's target is
 * checked as text here, in which `missing/../file` names `file`; the caller then checks the result against the manifest,
 * also where each link really leads. The archive's digest was checked before, so all this is a second line of defence.
 */
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArchiveEntry } from "./archive.ts";
import { manifestName } from "./installation.ts";
import { linkDestination, payloadPathProblem, payloadRoots, PathTable } from "./paths.ts";

/** How many files are written at the same time: on Windows, four take about half as long as one, and more no less. */
const writers = 4;

/**
 * The modes of everything that an installation consists of. The archive decides only which files are executable, so no
 * set-ID bit and no write permission for others comes from it, and the caller's umask can only take permissions away.
 */
export const executableMode = 0o755;
export const fileMode = 0o644;

/**
 * Extracts into `directory`, which must be new and empty. After a failure or an abort, `directory` holds a part of the
 * archive, and nothing writes to it any more.
 */
export async function extractArchive(
  entries: AsyncIterable<ArchiveEntry> | Iterable<ArchiveEntry>,
  directory: string,
  signal?: AbortSignal,
): Promise<void> {
  const files = new Set<string>();
  const links: Array<Extract<ArchiveEntry, { kind: "symlink" }>> = [];
  const directories = new DirectoryMaker(directory);

  // The entries after their checks, in the archive's order, which the writers share.
  async function* checked(): AsyncGenerator<ArchiveEntry, void, undefined> {
    const names = new PathTable();
    for await (const entry of entries) {
      signal?.throwIfAborted();
      const problem = entryProblem(entry) ?? names.add(entry.path, entry.kind === "directory");
      if (problem !== undefined) throw new Error(problem);
      if (entry.kind === "file") files.add(entry.path);
      yield entry;
    }
  }
  const source = checked();
  const write = async (): Promise<void> => {
    for await (const entry of source) {
      if (entry.kind === "directory") {
        await directories.make(entry.path);
      } else if (entry.kind === "symlink") {
        // Last, so that no file can be written through a link, and when every file that it can lead to is known.
        links.push(entry);
      } else {
        await directories.make(parentOf(entry.path));
        // "wx" never writes to what is already there, such as a name that only this file system treats as equal.
        await writeFile(pathIn(directory, entry.path), await entry.content(), {
          flag: "wx",
          mode: entry.executable ? executableMode : fileMode,
        });
      }
    }
  };
  // A writer that fails ends the iteration for the others, which still finish the files that they have begun. Only
  // then may the caller delete the directory.
  const results = await Promise.allSettled(Array.from({ length: writers }, write));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  for (const { path, target } of links) {
    signal?.throwIfAborted();
    const destination = linkDestination(path, target);
    if (destination === undefined || !files.has(destination)) {
      throw new Error(`link ${path} does not point to a file of the archive: ${target}`);
    }
    await directories.make(parentOf(path));
    await symlink(target, pathIn(directory, path));
  }
}

/** Returns why an entry must not be written, judged by its own path and kind. */
function entryProblem({ path, kind }: ArchiveEntry): string | undefined {
  if (path === "" || payloadRoots.includes(path)) {
    return kind === "directory" ? undefined : `${path === "" ? "the root" : path} is no directory`;
  }
  if (path === manifestName) return kind === "file" ? undefined : `${path} is no file`;
  return payloadPathProblem(path);
}

/** The path of an entry's directory; empty for the root. */
function parentOf(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf("/"), 0));
}

function pathIn(directory: string, path: string): string {
  return join(directory, ...path.split("/"));
}

/** Makes each directory once, after its parent, however many writers ask for it at the same time. */
class DirectoryMaker {
  readonly #root: string;
  readonly #made = new Map<string, Promise<void>>([["", Promise.resolve()]]);

  constructor(root: string) {
    this.#root = root;
  }

  make(path: string): Promise<void> {
    const known = this.#made.get(path);
    if (known !== undefined) return known;
    const made = this.make(parentOf(path))
      .then(() => mkdir(pathIn(this.#root, path), { mode: executableMode }));
    this.#made.set(path, made);
    return made;
  }
}
