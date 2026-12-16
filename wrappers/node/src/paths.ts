/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The path rules of the native artifact contract (docs/native-artifact.md, "Paths, links, and permissions"),
 * applied to every path that the wrapper reads from a manifest or an archive before it touches the file system.
 */
import { posix } from "node:path";
import { hasControlCharacter } from "./util.ts";

/** Top-level directories that may hold payload files. */
export const payloadRoots: readonly string[] = ["bin", "lib", "share", "notices"];

/**
 * The longest payload path and its most segments. Real paths stay far below both. The checks walk every parent of
 * every path, so the limits also bound what checking a damaged manifest can cost.
 */
const maxPathLength = 255;
const maxPathSegments = 16;

/**
 * Returns why `path` is not a safe relative payload path, or `undefined` when it is.
 * Safe means: relative with `/` separators, no empty, `.` or `..` segment, no character that Windows forbids in
 * a name or that starts an alternate data stream, no control character, no segment ending in a dot or a space,
 * no Windows reserved device name, below one of the payload directories, and at most 255 characters in at most
 * 16 segments.
 */
export function payloadPathProblem(path: string): string | undefined {
  if (path.length === 0) return "empty path";
  if (path.length > maxPathLength) {
    return `path longer than ${maxPathLength} characters: ${path.slice(0, 80)}...`;
  }
  if (hasControlCharacter(path)) return "control character in path: " + JSON.stringify(path);
  if (/[<>:"\\|?*]/.test(path)) return "unsafe character in path: " + path;
  if (path.startsWith("/")) return "absolute path: " + path;
  const segments = path.split("/");
  if (segments.length > maxPathSegments) {
    return `path with more than ${maxPathSegments} segments: ${path}`;
  }
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      return "unsafe segment in path: " + path;
    }
    if (/[. ]$/.test(segment)) return "segment ends in a dot or space: " + path;
    if (/^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(segment)) {
      return "reserved name in path: " + path;
    }
  }
  if (segments.length < 2 || !payloadRoots.includes(segments[0] ?? "")) {
    return "path outside the payload directories: " + path;
  }
  return undefined;
}

/**
 * The names of a tree, to find two paths that cannot both exist on a case-insensitive file system (Windows, macOS).
 * Directories count too, also those that only a path below them names: `share/A/x` and `share/a/y` collide.
 */
export class PathTable {
  /** Every name by its path in lowercase. */
  readonly #names = new Map<string, { path: string; directory: boolean; listed: boolean }>();

  /** Adds a path and its parents, or returns why it cannot stand beside the paths added before. */
  add(path: string, directory: boolean): string | undefined {
    const collision = "paths collide when case is ignored: " + path;
    for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent)) {
      const known = this.#names.get(parent.toLowerCase());
      if (known === undefined) {
        this.#names.set(parent.toLowerCase(), { path: parent, directory: true, listed: false });
      } else if (!known.directory || known.path !== parent) {
        return collision;
      }
    }
    const known = this.#names.get(path.toLowerCase());
    if (known === undefined) {
      this.#names.set(path.toLowerCase(), { path, directory, listed: true });
      return undefined;
    }
    if (known.path === path && known.listed) return "path appears twice: " + path;
    if (known.path !== path || !directory) return collision;
    known.listed = true;
    return undefined;
  }
}

/**
 * Returns the payload path that a link's target leads to as text, or `undefined` when the target is absolute, leaves
 * the payload, or is unsafe. The caller checks that the path is a file, not a directory or another link.
 */
export function linkDestination(path: string, target: string): string | undefined {
  const destination = posix.join(posix.dirname(path), target);
  const unsafe = target.startsWith("/") || /[\\\p{Cc}]/u.test(target)
    || payloadPathProblem(destination) !== undefined;
  return unsafe ? undefined : destination;
}
