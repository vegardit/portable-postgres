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
import { hasControlCharacter } from "./util.ts";

/** Top-level directories that may hold payload files. */
const payloadRoots = ["bin", "lib", "share", "notices"] as const;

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
  if (segments.length < 2 || !(payloadRoots as readonly string[]).includes(segments[0] ?? "")) {
    return "path outside the payload directories: " + path;
  }
  return undefined;
}

/** Returns the key under which case-insensitive file systems (Windows, macOS) would treat two paths as one. */
export function caseFoldKey(path: string): string {
  return path.toLowerCase();
}
