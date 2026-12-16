/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * `installPostgres`, and the installation of a start that names none: finds the archive in the npm packages, checks its
 * digest, extracts it once into the cache, and opens it from there.
 */
import { createHash } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import { readArchive } from "./archive.ts";
import { findBinaries, type TrustedArchive } from "./binaries.ts";
import {
  CacheEntry,
  type CacheLocation,
  cacheLocation,
  type CacheTimings,
  defaultTimings,
} from "./cache.ts";
import { InstallError } from "./errors.ts";
import { extractArchive } from "./extract.ts";
import { type Installation, type OpenedInstallation, openWithManifest } from "./installation.ts";
import { type InstallConfig, installConfig, type InstallOptions } from "./options.ts";
import { hostTarget } from "./platform.ts";
import { describeError, unlessAborted } from "./util.ts";

/** Changes that only the wrapper's tests use; the package does not export them. */
export interface InstallHooks {
  readonly timings?: Partial<CacheTimings> | undefined;
  /** Runs when the installation is complete in its staging directory, before the rename; the install waits for it. */
  readonly beforePublish?: ((staging: string) => Promise<void>) | undefined;
}

/**
 * Makes the PostgreSQL of the installed binaries package ready to start, and resolves to its installation. Only the
 * first call for a release writes to the cache. A start without the option `installation` does the same, so a call is
 * needed only to do the work ahead of time, for example while building an image.
 */
export async function installPostgres(options?: InstallOptions): Promise<Installation> {
  const { signal, ...config } = installConfig(options);
  return (await provision(config, signal)).installation;
}

/** Finds the host's archive in the npm packages and opens its installation, after extracting it if needed. */
export async function provision(
  config: InstallConfig,
  signal: AbortSignal | undefined,
): Promise<OpenedInstallation> {
  signal?.throwIfAborted();
  // Before anything waits: until then the caller cannot have changed its working directory or environment.
  const location = cacheLocation(config.cacheDirectory);
  const archive = await unlessAborted(findBinaries(hostTarget()), signal);
  return installArchive(archive, { location, timeout: config.timeout }, signal);
}

/** Opens the installation of an archive from the cache, after extracting it into the cache if needed. */
export async function installArchive(
  archive: TrustedArchive,
  { location, timeout }: { readonly location: CacheLocation; readonly timeout: number },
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
    // Before anything is created: without the platform package there is nothing to install.
    const path = archive.locate();
    const entry = await CacheEntry.create(location, name);
    const staging = await entry.stage();
    // Nothing writes to it any more by then. What cannot be deleted stays as a leftover, which must not hide an error.
    cleanup.defer(() =>
      rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    );
    const lock = await entry.lock(limit, { ...defaultTimings, ...hooks.timings }, holder => {
      step = "waiting for another installer: " + holder;
    });
    if (lock !== undefined) {
      cleanup.defer(() => lock.release());
      step = "extracting the archive " + path;
      await build(path, archive, entry, staging, limit);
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

/** Checks the archive and extracts it into the staging directory, whose whole content is then checked. */
async function build(
  path: string,
  archive: TrustedArchive,
  entry: CacheEntry,
  staging: string,
  signal: AbortSignal,
): Promise<void> {
  const refuse = (problems: readonly string[], cause?: unknown, where = ""): InstallError =>
    new InstallError(
      `The archive ${path} cannot be installed${where}.`,
      { location: path, problems },
      cause === undefined ? undefined : { cause },
    );
  let bytes: Buffer;
  try {
    // The size first, so that only as much is read as the trusted source announces.
    const facts = await stat(path);
    if (!facts.isFile() || facts.size !== archive.size) {
      throw refuse([
        facts.isFile()
          ? `it has ${facts.size} bytes, expected are ${archive.size}`
          : "it is not a file",
      ]);
    }
    // Read once, so that the bytes whose digest is checked are the ones that are extracted.
    bytes = await readFile(path);
  } catch (error) {
    throw error instanceof InstallError ? error : refuse([describeError(error)], error);
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== archive.sha256) {
    throw refuse([`its SHA-256 is ${digest}, expected is ${archive.sha256}`]);
  }
  signal.throwIfAborted();
  try {
    await extractArchive(readArchive(bytes, archive.target), staging, signal);
    signal.throwIfAborted();
    await openWithManifest(staging, { verify: "files" });
  } catch (error) {
    signal.throwIfAborted();
    // The staging directory, which the check's own summary names, is deleted at the end. The cache can be the cause too,
    // for example when its disk is full or its file system does not run programs.
    throw refuse(error instanceof InstallError ? error.problems : [describeError(error)], error,
      ` in the cache ${entry.cache}`);
  }
}
