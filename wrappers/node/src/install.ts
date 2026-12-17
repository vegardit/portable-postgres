/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * `installPostgres`, and the installation of a start that names none: gets the archive from the npm packages, a download
 * or a file, checks its digest, extracts it once into the cache, and opens it from there.
 */
import { createHash } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import { checkSize, readArchive } from "./archive.ts";
import { findBinaries, type TrustedArchive } from "./binaries.ts";
import {
  CacheEntry,
  type CacheLocation,
  cacheLocation,
  type CacheTimings,
  defaultTimings,
} from "./cache.ts";
import { download, downloadPatience, urlLabel } from "./download.ts";
import { InstallError } from "./errors.ts";
import { extractArchive } from "./extract.ts";
import { type Installation, type OpenedInstallation, openWithManifest } from "./installation.ts";
import {
  type InstallConfig,
  installConfig,
  type InstallOptions,
  type SourceConfig,
} from "./options.ts";
import { hostTarget, type Target } from "./platform.ts";
import { deletePatiently, describeError, unlessAborted } from "./util.ts";

/** Changes that only the wrapper's tests use; the package does not export them. */
export interface InstallHooks {
  readonly timings?: Partial<CacheTimings> | undefined;
  /** Runs when the installation is complete in its staging directory, before the rename; the install waits for it. */
  readonly beforePublish?: ((staging: string) => Promise<void>) | undefined;
}

/**
 * Makes PostgreSQL ready to start, by default the one of the installed binaries package, and resolves to its
 * installation. Only the first call for a release writes to the cache. A start without the option `installation` does
 * the same, so a call is needed only to do the work ahead of time, for example while building an image.
 */
export async function installPostgres(options?: InstallOptions): Promise<Installation> {
  const { signal, ...config } = installConfig(options);
  return (await provision(config, signal)).installation;
}

/** Finds the archive that the options mean, and opens its installation, after installing it if needed. */
export async function provision(
  config: InstallConfig,
  signal: AbortSignal | undefined,
): Promise<OpenedInstallation> {
  signal?.throwIfAborted();
  // Before anything waits: until then the caller cannot have changed its working directory or environment.
  const location = cacheLocation(config.cacheDirectory);
  const offline = downloadBan(config.offline);
  const archive = await unlessAborted(findArchive(config.source, offline === undefined), signal);
  return installArchive(archive, { location, timeout: config.timeout, offline }, signal);
}

/**
 * Names what forbids downloads: the option, else the variable. Every value of the variable that does not clearly mean
 * "no" counts, so that a typing error never opens the network.
 */
export function downloadBan(
  option: boolean | undefined,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  if (option !== undefined) return option ? "the option offline" : undefined;
  const value = environment["PORTABLE_POSTGRES_OFFLINE"]?.toLowerCase() ?? "";
  return ["", "0", "false"].includes(value)
    ? undefined
    : "the variable PORTABLE_POSTGRES_OFFLINE";
}

/** Finds out which archive the source means. A source with a digest of its own does not need the npm packages. */
async function findArchive(source: SourceConfig, downloads: boolean): Promise<TrustedArchive> {
  const target = hostTarget();
  if (typeof source === "string") return findBinaries(target, source, downloads);
  const { from, sha256, size } = source;
  return { target, sha256, size, locate: () => from };
}

/** Where and how an archive is installed. */
export interface InstallSettings {
  readonly location: CacheLocation;
  readonly timeout: number;
  /** What forbids downloads, or `undefined` when they are allowed. */
  readonly offline?: string | undefined;
}

/** Opens the installation of an archive from the cache, after installing it there if needed. */
export async function installArchive(
  archive: TrustedArchive,
  { location, timeout, offline }: InstallSettings,
  signal: AbortSignal | undefined,
  hooks: InstallHooks = {},
): Promise<OpenedInstallation> {
  signal?.throwIfAborted();
  // The whole digest, so that only the archive that was asked for is ever found.
  const name = `${archive.target}-${archive.sha256}`;
  let step = "opening the cache";
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort(
      new InstallError(`Installing PostgreSQL did not finish within ${timeout} ms.`, {
        location: location.path,
        problems: ["it was " + step],
      }),
    );
  }, timeout);
  const limit = signal === undefined
    ? deadline.signal
    : AbortSignal.any([signal, deadline.signal]);
  const cleanup = new AsyncDisposableStack();
  const work = async (): Promise<OpenedInstallation> => {
    const cached = await CacheEntry.open(location, name);
    if (cached !== undefined && await cached.exists()) return openEntry(cached);
    // Nothing is looked up or created for a call that has ended already.
    limit.throwIfAborted();
    // Before anything is created: without the platform package or the network there is nothing to install.
    const from = archive.locate();
    const isLocal = typeof from === "string";
    const label = isLocal ? from : urlLabel(from);
    if (!isLocal && offline !== undefined) {
      throw new InstallError(
        `The archive ${label} is not downloaded, because ${offline} forbids it.`,
        {
          location: label,
          problems: [
            `its installation is not in the cache ${location.path}`,
            "fill the cache beforehand with the same source, while downloads are allowed",
          ],
        },
      );
    }
    const entry = await CacheEntry.create(location, name);
    const staging = await entry.stage();
    // Nothing writes to it any more by then. What cannot be deleted stays as a leftover, which must not hide an error.
    cleanup.defer(() =>
      deletePatiently([() => rm(staging, { recursive: true, force: true })]).catch(() => {})
    );
    const lock = await entry.lock(limit, { ...defaultTimings, ...hooks.timings }, holder => {
      step = "waiting for another installer: " + holder;
    });
    if (lock !== undefined) {
      cleanup.defer(() => lock.release());
      step = (isLocal ? "reading" : "downloading") + " the archive " + label;
      const bytes = await obtain(archive, from, label, timeout, limit);
      step = "extracting the archive " + label;
      await build(bytes, archive.target, label, entry, staging, limit);
      await hooks.beforePublish?.(staging);
      await entry.publish(staging, limit);
    }
    return openEntry(entry);
  };
  let opened;
  try {
    opened = await unlessAborted(work(), signal);
  } finally {
    clearTimeout(timer);
    // Only now, because an abort during the cleanup must not replace the error of the work.
    await cleanup.disposeAsync();
  }
  // An abort during the cleanup of a success still counts.
  signal?.throwIfAborted();
  return opened;
}

/** Opens an entry of the cache. Each start checks only the manifest and the programs. */
async function openEntry(entry: CacheEntry): Promise<OpenedInstallation> {
  try {
    return await openWithManifest(entry.path);
  } catch (error) {
    if (!(error instanceof InstallError)) throw error;
    // Not repaired here: servers may run from the entry, and no rename replaces a directory in one step. The check
    // also finds only a part of what can be damaged.
    throw new InstallError(
      `The cached installation ${entry.path} cannot be opened. If its files are damaged, stop the servers that use it `
        + "and delete this directory; it is then installed again.",
      { location: entry.path, problems: error.problems },
      { cause: error },
    );
  }
}

/** Reads or downloads an archive, and checks that it is the trusted one. */
async function obtain(
  archive: TrustedArchive,
  from: string | URL,
  label: string,
  timeout: number,
  signal: AbortSignal,
): Promise<Buffer> {
  try {
    const bytes = typeof from === "string"
      ? await readLocal(from, archive.size)
      : await download(from, archive.size, downloadPatience(timeout), signal);
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== archive.sha256) {
      throw new Error(`its SHA-256 is ${digest}, expected is ${archive.sha256}`);
    }
    return bytes;
  } catch (error) {
    signal.throwIfAborted();
    throw refusal(label, error);
  }
}

/** Reads an archive's file, only once, so that the bytes whose digest is checked are the ones that are extracted. */
async function readLocal(path: string, expected: number | undefined): Promise<Buffer> {
  // The size first, so that a wrong file is not read into memory.
  const facts = await stat(path);
  if (!facts.isFile()) throw new Error("it is not a file");
  checkSize(facts.size, expected);
  return readFile(path);
}

/** Extracts an archive into the staging directory, whose whole content is then checked. */
async function build(
  bytes: Buffer,
  target: Target,
  label: string,
  entry: CacheEntry,
  staging: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  try {
    await extractArchive(readArchive(bytes, target), staging, signal);
    signal.throwIfAborted();
    await openWithManifest(staging, { verify: "files" });
  } catch (error) {
    signal.throwIfAborted();
    // The staging directory, which the check's own summary names, is deleted at the end. The cache can be the cause too,
    // for example when its disk is full or its file system does not run programs.
    throw refusal(label, error, ` in the cache ${entry.cache}`);
  }
}

function refusal(label: string, error: unknown, where = ""): InstallError {
  return new InstallError(
    `The archive ${label} cannot be installed${where}.`,
    {
      location: label,
      problems: error instanceof InstallError ? error.problems : [describeError(error)],
    },
    { cause: error },
  );
}
