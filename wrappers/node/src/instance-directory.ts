/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The directory that one instance owns: `owner.json`, `data/`, `pwfile` during initdb, `pgpass`, `openssl.cnf` and
 * `server.log`. Only the handle whose token `owner.json` holds deletes it.
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "./util.ts";
import { restrictToCurrentUser } from "./windows.ts";

export interface InstanceDirectory {
  /** The resolved directory, in the one form that every later path uses. */
  readonly path: string;
  /** The random token in `owner.json`. */
  readonly token: string;
  readonly data: string;
  readonly passwordFile: string;
  readonly opensslConfiguration: string;
  readonly serverLog: string;
  /** initdb's password file, which exists only while initdb runs. */
  readonly initdbPasswordFile: string;
}

/** Creates a new instance directory in `parent`, readable only by the current user. */
export async function createInstanceDirectory(parent: string): Promise<InstanceDirectory> {
  // One form for every later path: Windows can give short 8.3 names, and macOS's temporary directory is behind a
  // symlink. The server reports its data directory in resolved form, which the readiness check compares. The name
  // that mkdtemp adds is already in that form, so resolving the parent is enough.
  const path = await mkdtemp(join(await realpath(parent), "portable-postgres-"));
  try {
    // The directory must be the user's alone: pgpass holds the password in plain text, pwfile holds it during initdb,
    // and data/ holds the database. The Windows server control also relies on it: it trusts postmaster.pid as its
    // server's, and after its first stop signal it skips the identity check (see windows-server.ts). On Linux and
    // macOS, mkdtemp creates the directory with mode 0700, and PostgreSQL refuses a data directory that others can
    // access. On Windows, Node ignores the mode and PostgreSQL skips that check, so the directory gets whatever access
    // list the parent passes on. That can include other accounts even inside the user's profile, such as extra
    // entries that a program added to Temp, and outside it, such as a drive root's modify right for Authenticated
    // Users. The restriction leaves only the user's own entry, and refuses the directory when anything else remains in
    // its list, or when something is already in it.
    if (process.platform === "win32") await restrictToCurrentUser(path);
    const token = randomBytes(16).toString("hex");
    const owner = { token, wrapperVersion: await wrapperVersion(), pid: process.pid };
    await writePrivateFile(join(path, "owner.json"), JSON.stringify(owner, null, 2) + "\n");
    const directory: InstanceDirectory = {
      path,
      token,
      data: join(path, "data"),
      passwordFile: join(path, "pgpass"),
      opensslConfiguration: join(path, "openssl.cnf"),
      serverLog: join(path, "server.log"),
      initdbPasswordFile: join(path, "pwfile"),
    };
    await writePrivateFile(directory.opensslConfiguration, "");
    return directory;
  } catch (error) {
    // The directory was created a moment ago and holds nothing of value.
    await rm(path, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** Deletes the directory after checking that its `owner.json` holds this handle's token. */
export async function deleteInstanceDirectory(directory: InstanceDirectory): Promise<void> {
  let owner: unknown;
  try {
    owner = JSON.parse(await readFile(join(directory.path, "owner.json"), "utf8"));
  } catch (error) {
    throw new Error(`${directory.path} has no readable owner.json; it is not deleted.`, {
      cause: error,
    });
  }
  if (!isRecord(owner) || owner["token"] !== directory.token) {
    throw new Error(`${directory.path} belongs to another handle; it is not deleted.`);
  }
  // owner.json goes last, so that a delete that fails half-way can be tried again.
  for (const entry of await readdir(directory.path)) {
    if (entry !== "owner.json") {
      await rm(join(directory.path, entry), { recursive: true, force: true, maxRetries: 3 });
    }
  }
  await rm(directory.path, { recursive: true, force: true, maxRetries: 3 });
}

/** Writes a new file that only the current user can read; fails if it exists. */
export async function writePrivateFile(path: string, content: string): Promise<void> {
  await writeFile(path, content, { flag: "wx", mode: 0o600 });
}

let version: Promise<string> | undefined;

/** The wrapper's version from its `package.json`, one level above both `src/` and `dist/`. */
function wrapperVersion(): Promise<string> {
  version ??= readFile(new URL("../package.json", import.meta.url), "utf8")
    .then(text => {
      const parsed: unknown = JSON.parse(text);
      return isRecord(parsed) && typeof parsed["version"] === "string"
        ? parsed["version"]
        : "unknown";
    })
    .catch(() => "unknown");
  return version;
}
