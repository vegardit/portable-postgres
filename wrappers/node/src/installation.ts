/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Opens an extracted native installation read-only: checks its manifest against the artifact contract and this
 * wrapper's compatibility rule, and optionally every payload file against the manifest.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, constants, lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { delimiter, join, posix, resolve } from "node:path";
import { shellPathProblem } from "./child.ts";
import {
  artifactFormat,
  artifactFormatVersion,
  type ExecutableName,
  executableNames,
  requiredExtensions,
  supportedMajors,
} from "./compatibility.ts";
import { InstallError } from "./errors.ts";
import type { HostLibrary } from "./host.ts";
import { linkDestination, PathTable, payloadPathProblem } from "./paths.ts";
import { hostTarget, type Target, targets } from "./platform.ts";
import { describeError, isRecord } from "./util.ts";
import { ansiCodePage, windowsPathProblem } from "./windows.ts";

/** The manifest at the installation root. */
export const manifestName = "native-artifact.json";

/** An extracted native installation that passed the checks of `openInstallation`. */
export interface Installation {
  /** Absolute, resolved installation directory. */
  readonly root: string;
  readonly target: Target;
  /** PostgreSQL release, for example `18.7`. */
  readonly postgresqlVersion: string;
  /** Packaging revision of the native archive, for example `1`. */
  readonly packagingRevision: number;
  /** Native version as in the archive name, for example `18.7-r1`. */
  readonly nativeVersion: string;
  /** Bundled extensions with the version that `CREATE EXTENSION` installs by default. */
  readonly extensions: ReadonlyArray<{ readonly name: string; readonly version: string }>;
  /** Absolute paths of the programs the wrapper runs. */
  readonly executables: Readonly<Record<ExecutableName, string>>;
}

export interface OpenInstallationOptions {
  /**
   * `"manifest"` (default) checks the manifest and the four programs.
   * `"files"` also checks every payload file, link and directory against the manifest and hashes every file.
   * On Linux and macOS, both modes also refuse programs that this process has no permission to execute.
   */
  readonly verify?: "manifest" | "files" | undefined;
}

/** A payload entry of the manifest after its checks. */
export type PayloadEntry =
  | {
    readonly path: string;
    readonly kind: "file";
    readonly sha256: string;
    readonly executable: boolean;
  }
  | { readonly path: string; readonly kind: "symlink"; readonly target: string };

/** The parts of a manifest that the wrapper uses, after its checks. */
export interface CheckedManifest {
  readonly target: Target;
  readonly postgresqlVersion: string;
  readonly packagingRevision: number;
  readonly extensions: ReadonlyArray<{ readonly name: string; readonly version: string }>;
  /** Relative payload paths of the four programs. */
  readonly executables: Readonly<Record<ExecutableName, string>>;
  /** Payload entries by path. */
  readonly files: ReadonlyMap<string, PayloadEntry>;
  /** What the host must provide; empty in a manifest whose host review is open, such as a local candidate's. */
  readonly hostLibraries: readonly HostLibrary[];
}

/** An installation that passed the checks, with what the start needs from its manifest and the handle does not show. */
export interface OpenedInstallation {
  readonly installation: Installation;
  readonly hostLibraries: readonly HostLibrary[];
}

/** The result of `checkManifest`: the checked manifest, or every problem found. */
export type ManifestCheck =
  | { readonly manifest: CheckedManifest; readonly problems: readonly [] }
  | { readonly manifest: undefined; readonly problems: readonly string[] };

/** How many files `verify: "files"` hashes at the same time. */
const hashConcurrency = 8;

/**
 * The largest manifest the wrapper reads, far above the few hundred kilobytes of a real one, so that a damaged
 * file is refused instead of being read whole.
 */
const manifestSizeLimit = 16 * 1024 * 1024;

/**
 * Opens and checks an extracted installation without writing to it.
 * Rejects with `InstallError` when the installation is missing, damaged, for another target, incompatible with
 * this wrapper, or has programs that this process has no permission to execute, and with
 * `UnsupportedPlatformError` when no archive target fits the host.
 */
export async function openInstallation(
  root: string,
  options: OpenInstallationOptions = {},
): Promise<Installation> {
  return (await openWithManifest(root, options)).installation;
}

/** `openInstallation` for the wrapper's own use. */
export async function openWithManifest(
  root: string,
  options: OpenInstallationOptions = {},
): Promise<OpenedInstallation> {
  if (typeof root !== "string" || root === "") {
    throw new TypeError("The installation root must be a non-empty path.");
  }
  // A JavaScript caller passing "files" directly must not silently get the lighter manifest check.
  if (!isRecord(options)) throw new TypeError("Installation options must be an object.");
  const { verify = "manifest" }: { verify?: unknown } = options;
  if (verify !== "manifest" && verify !== "files") {
    throw new TypeError(
      `Unknown verify mode ${JSON.stringify(verify)}; use "manifest" or "files".`,
    );
  }
  const expectedTarget = hostTarget();
  const requested = resolve(root);
  // The annotation lets control-flow analysis see that a call never returns.
  const fail: (summary: string, problems: readonly string[], cause?: unknown) => never = (
    summary,
    problems,
    cause,
  ) => {
    throw new InstallError(
      summary,
      { location: requested, problems },
      cause === undefined ? undefined : { cause },
    );
  };

  let directory = requested;
  try {
    directory = await realpath(requested);
  } catch (error) {
    fail(
      `${requested} is not an extracted portable-postgres archive.`,
      [`cannot read ${manifestName}: ${describeError(error)}`],
      error,
    );
  }
  let text = "";
  try {
    const path = join(directory, manifestName);
    const info = await lstat(path);
    if (!info.isFile()) throw new Error("not a regular file");
    if (info.size > manifestSizeLimit) {
      throw new Error(`the file is larger than ${manifestSizeLimit / 1024 / 1024} MiB`);
    }
    text = await readFile(path, "utf8");
  } catch (error) {
    fail(
      `${requested} is not an extracted portable-postgres archive.`,
      [`cannot read ${manifestName}: ${describeError(error)}`],
      error,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    fail(`${requested} has a damaged manifest.`, [`${manifestName} is not valid JSON`], error);
  }

  const check = checkManifest(parsed, expectedTarget);
  if (check.manifest === undefined) {
    fail(`${requested} is not a compatible portable-postgres installation.`, check.problems);
  }
  const { manifest } = check;
  const posixModes = manifest.target !== "windows-x64";
  const { problems, cause } = verify === "files"
    ? await checkPayload(directory, manifest, posixModes)
    : await checkPrograms(directory, manifest);
  if (problems.length > 0) {
    fail(`${requested} does not match its manifest.`, problems, cause);
  }
  if (posixModes) {
    const runnable = await checkRunnable(directory, manifest);
    if (runnable.problems.length > 0) {
      fail(`${requested} has programs that this process cannot run.`, runnable.problems,
        runnable.cause);
    }
  }

  const absolute = (path: string): string => join(directory, ...path.split("/"));
  const installation: Installation = Object.freeze({
    root: directory,
    target: manifest.target,
    postgresqlVersion: manifest.postgresqlVersion,
    packagingRevision: manifest.packagingRevision,
    nativeVersion: `${manifest.postgresqlVersion}-r${manifest.packagingRevision}`,
    extensions: Object.freeze(
      manifest.extensions.map(({ name, version }) => Object.freeze({ name, version })),
    ),
    executables: Object.freeze({
      postgres: absolute(manifest.executables.postgres),
      initdb: absolute(manifest.executables.initdb),
      pg_ctl: absolute(manifest.executables.pg_ctl),
      psql: absolute(manifest.executables.psql),
    }),
  });
  return { installation, hostLibraries: manifest.hostLibraries };
}

/**
 * Why PostgreSQL could not run from an installation at `path`, or `undefined` when it could. An instance directory may
 * have the path's delimiter in its name, because it is never on `PATH`.
 */
export async function installationPathProblem(path: string): Promise<string | undefined> {
  // The installation's programs run with their own directory first on PATH. The part behind the delimiter would be an
  // entry of its own, maybe a directory that others can write to, and Windows would not find the server's libraries.
  if (path.includes(delimiter)) {
    return `contains ${delimiter}, which separates the directories in PATH`;
  }
  return process.platform === "win32"
    ? windowsPathProblem(path, await ansiCodePage())
    : shellPathProblem(path);
}

/**
 * Checks a parsed `native-artifact.json` against the parts of the artifact contract that the wrapper relies on
 * and against this wrapper's compatibility rule: format 1, the expected target, a supported PostgreSQL
 * major, the four programs, and every required extension. Any packaging revision is accepted.
 */
export function checkManifest(value: unknown, expectedTarget: Target): ManifestCheck {
  const problems: string[] = [];
  const decoded = decodeManifest(value, problems);
  if (decoded === undefined) return { manifest: undefined, problems };
  const { target, postgresqlVersion } = decoded;
  if (!(targets as readonly string[]).includes(target)) {
    problems.push(`unknown target ${JSON.stringify(target)}`);
  } else if (target !== expectedTarget) {
    problems.push(`the installation is for ${target}, but this host needs ${expectedTarget}`);
  }
  if (!supportedMajors.includes(Number(postgresqlVersion.split(".")[0]))) {
    problems.push(
      `PostgreSQL ${postgresqlVersion} is not supported; this wrapper runs PostgreSQL ${
        supportedMajors.join(", ")
      }`,
    );
  }
  const files = checkFiles(decoded.files, expectedTarget === "windows-x64", problems);
  const executables = checkExecutables(decoded.executables, expectedTarget, files, problems);
  checkExtensions(decoded.extensions, problems);
  if (problems.length > 0 || executables === undefined) return { manifest: undefined, problems };
  return {
    manifest: {
      target: expectedTarget,
      postgresqlVersion,
      packagingRevision: decoded.packagingRevision,
      extensions: decoded.extensions,
      executables,
      files,
      hostLibraries: decoded.hostLibraries,
    },
    problems: [],
  };
}

/** The fields of a manifest that the wrapper reads, with their JSON types checked. */
interface DecodedManifest {
  readonly packagingRevision: number;
  readonly target: string;
  readonly postgresqlVersion: string;
  readonly files: readonly PayloadEntry[];
  readonly executables: Readonly<Record<string, unknown>>;
  readonly extensions: ReadonlyArray<{ readonly name: string; readonly version: string }>;
  readonly hostLibraries: readonly HostLibrary[];
}

/**
 * Returns the fields that the wrapper reads as typed data, or `undefined` after adding to `problems` why it
 * cannot: the manifest is no object, has another format, or has a field of another type. The rules then work on
 * typed data only.
 */
function decodeManifest(value: unknown, problems: string[]): DecodedManifest | undefined {
  if (!isRecord(value)) {
    problems.push("the manifest is not a JSON object");
    return undefined;
  }
  if (value["format"] !== artifactFormat) {
    problems.push(`format is ${JSON.stringify(value["format"])}, expected "${artifactFormat}"`);
    return undefined;
  }
  if (value["formatVersion"] !== artifactFormatVersion) {
    problems.push(
      `format version ${JSON.stringify(value["formatVersion"])} is not supported;`
        + ` this wrapper reads version ${artifactFormatVersion}`,
    );
    // The other fields mean nothing in another format version.
    return undefined;
  }
  const field = <T>(
    name: string,
    decode: (field: unknown) => T | undefined,
    problem: (field: unknown) => string,
  ): T | undefined => {
    const decoded = decode(value[name]);
    if (decoded === undefined) problems.push(problem(value[name]));
    return decoded;
  };
  const packagingRevision = field(
    "packagingRevision",
    revision =>
      typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 1
        ? revision
        : undefined,
    revision => `invalid packaging revision ${JSON.stringify(revision)}`,
  );
  const target = field(
    "target",
    name => typeof name === "string" ? name : undefined,
    name => `unknown target ${JSON.stringify(name)}`,
  );
  const postgresqlVersion = field(
    "postgresqlVersion",
    version => typeof version === "string" && /^\d+\.\d+$/.test(version) ? version : undefined,
    version => `invalid PostgreSQL version ${JSON.stringify(version)}`,
  );
  const executables = field(
    "executables",
    names => isRecord(names) ? names : undefined,
    () => "executables is not an object",
  );
  const files = decodeFiles(value["files"], problems);
  const extensions = decodeExtensions(value["extensions"], problems);
  if (
    packagingRevision === undefined || target === undefined || postgresqlVersion === undefined
    || executables === undefined || files === undefined || extensions === undefined
  ) {
    return undefined;
  }
  const hostLibraries = decodeHostLibraries(value["hostRequirements"]);
  return {
    packagingRevision,
    target,
    postgresqlVersion,
    files,
    executables,
    extensions,
    hostLibraries,
  };
}

/**
 * The libraries in `hostRequirements`, which is `null` while the host review is open. They only improve the errors of a
 * start on a host that lacks something, so an entry without its texts is left out instead of refusing the installation.
 */
function decodeHostLibraries(value: unknown): HostLibrary[] {
  const libraries = isRecord(value) ? value["libraries"] : undefined;
  if (!Array.isArray(libraries)) return [];
  return (libraries as unknown[]).flatMap(item => {
    const { name, requirement }: Record<string, unknown> = isRecord(item) ? item : {};
    return typeof name === "string" && typeof requirement === "string"
      ? [{ name, requirement }]
      : [];
  });
}

function decodeFiles(value: unknown, problems: string[]): PayloadEntry[] | undefined {
  if (!Array.isArray(value)) {
    problems.push("files is not a list");
    return undefined;
  }
  const before = problems.length;
  const entries: PayloadEntry[] = [];
  for (const item of value as unknown[]) {
    const path = isRecord(item) ? item["path"] : undefined;
    if (!isRecord(item) || typeof path !== "string") {
      problems.push("a files entry has no path");
      continue;
    }
    const { kind, sha256, executable, target } = item;
    if (kind === "file") {
      if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
        problems.push(`invalid SHA-256 for ${path}`);
      } else if (typeof executable === "boolean") {
        entries.push({ path, kind, sha256, executable });
      } else {
        problems.push(`invalid executable flag for ${path}`);
      }
    } else if (kind === "symlink") {
      if (typeof target !== "string" || target === "") {
        problems.push(`invalid link target for ${path}`);
      } else {
        entries.push({ path, kind, target });
      }
    } else {
      problems.push(`unsupported kind ${JSON.stringify(kind)} for ${path}`);
    }
  }
  return problems.length > before ? undefined : entries;
}

function decodeExtensions(
  value: unknown,
  problems: string[],
): Array<{ readonly name: string; readonly version: string }> | undefined {
  if (!Array.isArray(value)) {
    problems.push("extensions is not a list");
    return undefined;
  }
  const before = problems.length;
  const extensions: Array<{ readonly name: string; readonly version: string }> = [];
  for (const item of value as unknown[]) {
    const name = isRecord(item) ? item["name"] : undefined;
    const version = isRecord(item) ? item["version"] : undefined;
    if (typeof name !== "string" || typeof version !== "string") {
      problems.push("an extensions entry has no name or version");
      continue;
    }
    extensions.push({ name, version });
  }
  return problems.length > before ? undefined : extensions;
}

/**
 * Checks every payload path by the contract's path rules, their order, names that collide when case is ignored,
 * and that every link points directly at a listed file of the installation.
 */
function checkFiles(
  decoded: readonly PayloadEntry[],
  windows: boolean,
  problems: string[],
): Map<string, PayloadEntry> {
  const entries = new Map<string, PayloadEntry>();
  const names = new PathTable();
  let previous: string | undefined;
  for (const entry of decoded) {
    const { path } = entry;
    const pathProblem = payloadPathProblem(path);
    if (pathProblem !== undefined) {
      problems.push(pathProblem);
      continue;
    }
    if (previous !== undefined && previous >= path) {
      problems.push(`files is not sorted or repeats ${path}`);
    }
    previous = path;
    const collision = names.add(path, false);
    if (collision !== undefined) {
      problems.push(collision);
      continue;
    }
    if (entry.kind === "symlink" && windows) {
      problems.push(`symbolic link in a Windows installation: ${path}`);
    } else {
      entries.set(path, entry);
    }
  }
  // A link must point directly at a listed regular file of the installation: not outside, not at a directory,
  // and not at another link.
  for (const entry of entries.values()) {
    if (entry.kind !== "symlink") continue;
    const destination = linkDestination(entry.path, entry.target);
    if (destination === undefined || entries.get(destination)?.kind !== "file") {
      problems.push(
        `link ${entry.path} does not point to a file of the installation: ${entry.target}`,
      );
    }
  }
  return entries;
}

function checkExecutables(
  names: Readonly<Record<string, unknown>>,
  target: Target,
  files: ReadonlyMap<string, PayloadEntry>,
  problems: string[],
): Record<ExecutableName, string> | undefined {
  const suffix = target === "windows-x64" ? ".exe" : "";
  const result: Partial<Record<ExecutableName, string>> = {};
  for (const name of executableNames) {
    const expected = `bin/${name}${suffix}`;
    if (names[name] !== expected) {
      problems.push(`executable ${name} is ${JSON.stringify(names[name])}, expected "${expected}"`);
      continue;
    }
    const file = files.get(expected);
    if (file?.kind !== "file") problems.push(`executable ${expected} is not listed as a file`);
    // Windows has no executable permission; its manifests list every file as not executable.
    else if (target !== "windows-x64" && !file.executable) {
      problems.push(`executable ${expected} is not listed as executable`);
    } else result[name] = expected;
  }
  return executableNames.every(name => result[name] !== undefined)
    ? result as Record<ExecutableName, string>
    : undefined;
}

/**
 * Checks that every required extension is listed, and none twice. The release validation proved each
 * extension's files and default version before the archive got its digest. The full check's hashes show that
 * the files are unchanged; the names and versions in the manifest are taken as the release wrote them.
 */
function checkExtensions(
  extensions: ReadonlyArray<{ readonly name: string }>,
  problems: string[],
): void {
  const names = new Set<string>();
  for (const { name } of extensions) {
    if (names.has(name)) problems.push(`extension ${name} is listed twice`);
    names.add(name);
  }
  const missing = requiredExtensions.filter(name => !names.has(name));
  if (missing.length > 0) problems.push(`required extensions are missing: ${missing.join(", ")}`);
}

/** The problems of a disk check, and the first file system error behind them. */
interface DiskCheck {
  readonly problems: string[];
  readonly cause: unknown;
}

/** Checks that the four programs exist as regular files in real directories. */
async function checkPrograms(directory: string, manifest: CheckedManifest): Promise<DiskCheck> {
  const problems: string[] = [];
  let cause: unknown;
  const parents = new Set<string>();
  for (const path of Object.values(manifest.executables)) {
    for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent))
      parents.add(parent);
  }
  // `lstat` on a program follows a linked parent directory (a symbolic link or a Windows junction), so the
  // program could be one of another installation.
  for (const parent of parents) {
    try {
      if (!(await lstat(join(directory, ...parent.split("/")))).isDirectory()) {
        problems.push(`${parent} is not a real directory`);
      }
    } catch (error) {
      cause ??= error;
      problems.push(`${parent}: ${describeError(error)}`);
    }
  }
  if (problems.length > 0) return { problems, cause };
  for (const path of Object.values(manifest.executables)) {
    try {
      const info = await lstat(join(directory, ...path.split("/")));
      if (!info.isFile()) problems.push(`${path} is not a regular file`);
    } catch (error) {
      cause ??= error;
      problems.push(`${path}: ${describeError(error)}`);
    }
  }
  return { problems, cause };
}

/**
 * Returns which of the four programs this process cannot run. The modes alone do not show it: a program of root
 * with mode 0744 passes the other checks but runs only for root, and a file system mounted without execute
 * permission refuses every program. Windows has no execute permission to check.
 */
async function checkRunnable(directory: string, manifest: CheckedManifest): Promise<DiskCheck> {
  const problems: string[] = [];
  let cause: unknown;
  for (const path of Object.values(manifest.executables)) {
    try {
      await access(join(directory, ...path.split("/")), constants.X_OK);
    } catch (error) {
      cause ??= error;
      problems.push(`${path} cannot be run by this process`);
    }
  }
  return { problems, cause };
}

/**
 * Checks the whole tree against the manifest: no missing or extra entry, every file a regular file with the
 * listed SHA-256, every link resolving to its listed file, and on POSIX targets the listed executable
 * permission. An entry that cannot be read is reported as a problem.
 */
async function checkPayload(
  directory: string,
  manifest: CheckedManifest,
  posixModes: boolean,
): Promise<DiskCheck> {
  const problems: string[] = [];
  let cause: unknown;
  const unreadable = (path: string, error: unknown): void => {
    cause ??= error;
    problems.push(`${path}: ${describeError(error)}`);
  };
  const directories = new Set<string>();
  for (const path of manifest.files.keys()) {
    for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent))
      directories.add(parent);
  }
  const seen = new Set<string>();
  const toHash: Array<{ path: string; sha256: string }> = [];

  async function visitEntry(path: string): Promise<void> {
    const full = join(directory, ...path.split("/"));
    const info = await lstat(full);
    if (info.isDirectory()) {
      if (directories.has(path)) await visit(path);
      else problems.push(`unexpected directory ${path}`);
      return;
    }
    const listed = manifest.files.get(path);
    if (listed === undefined) {
      problems.push(`unexpected file ${path}`);
      return;
    }
    seen.add(path);
    if (listed.kind === "symlink") {
      const problem = info.isSymbolicLink()
        ? await linkProblem(directory, path, listed.target)
        : `${path} is not a symbolic link`;
      if (problem !== undefined) problems.push(problem);
    } else if (info.isFile()) {
      if (posixModes) {
        // As in the manifest, a file counts as executable when any execute bit is set.
        if (((info.mode & 0o111) !== 0) !== listed.executable) {
          problems.push(`${path} has another executable permission than listed`);
        } else if (listed.executable && path.startsWith("bin/") && (info.mode & 0o100) === 0) {
          // As in release validation: bin/ holds the programs, which their owner must be able to run.
          problems.push(`${path} is not executable by its owner`);
        }
      }
      toHash.push({ path, sha256: listed.sha256 });
    } else {
      problems.push(`${path} is not a regular file`);
    }
  }

  async function visit(relative: string): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(
        relative === "" ? directory : join(directory, ...relative.split("/")),
      );
    } catch (error) {
      unreadable(relative === "" ? "the installation directory" : relative, error);
      return;
    }
    for (const name of entries) {
      const path = relative === "" ? name : `${relative}/${name}`;
      if (path === manifestName) continue;
      try {
        await visitEntry(path);
      } catch (error) {
        unreadable(path, error);
      }
    }
  }

  await visit("");
  for (const path of manifest.files.keys()) {
    if (!seen.has(path)) problems.push(`${path} is missing`);
  }
  await forEachLimited(toHash, hashConcurrency, async ({ path, sha256 }) => {
    try {
      if (await sha256File(join(directory, ...path.split("/"))) !== sha256) {
        problems.push(`${path} has another SHA-256 than listed`);
      }
    } catch (error) {
      unreadable(path, error);
    }
  });
  return { problems, cause };
}

/** Returns why the link at `path` does not lead to the file that its listed `target` names. */
async function linkProblem(
  directory: string,
  path: string,
  target: string,
): Promise<string | undefined> {
  const full = join(directory, ...path.split("/"));
  if (await readlink(full) !== target) return `${path} points elsewhere than listed`;
  // The manifest check compares the target as text, in which `missing/../file` names `file`. The file system
  // resolves each segment, so only the resolved link shows that it leads to the listed file. That check has refused
  // every target without a destination.
  const destination = linkDestination(path, target) ?? target;
  let resolved: string | undefined;
  try {
    resolved = await realpath(full);
  } catch {
    // A dangling link; reported below.
  }
  return resolved === join(directory, ...destination.split("/"))
    ? undefined
    : `${path} does not resolve to ${destination}`;
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function forEachLimited<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let item = items[next++]; item !== undefined; item = items[next++]) await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
