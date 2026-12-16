/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Makes a project that has the built wrapper, the binaries package and a platform package in its `node_modules`, flat as
 * npm installs them, so that the tests go through the wrapper's real lookup. Run `pnpm build` first. The binaries
 * package has the real resolver; its other files, and the platform package, are written here, because the script that
 * makes the real packages needs the archives of every target.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cp,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostTarget } from "../src/platform.ts";

const packageDirectory = fileURLToPath(new URL("..", import.meta.url));
const resolver = fileURLToPath(new URL("../../../binaries/npm/index.js", import.meta.url));

export interface ProjectArchive {
  /** The archive's file, or `undefined` for a project without the platform package. */
  readonly path?: string | undefined;
  /** Where the descriptor says that the archive can be downloaded. */
  readonly url?: string | undefined;
  readonly sha256: string;
  readonly size: number;
}

export interface RunResult {
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  /** Standard output and standard error. */
  readonly output: string;
}

export interface RunningProgram {
  readonly child: ChildProcess;
  readonly result: Promise<RunResult>;
}

type Environment = Readonly<Record<string, string>>;

export interface Project {
  readonly directory: string;
  readonly binariesPackage: string;
  readonly platformPackage: string;
  /** Runs a module's source as the project's own code, with the project as the working directory. */
  readonly run: (source: string, environment?: Environment) => Promise<RunResult>;
  /** Starts the wrapper's command with the project as the working directory. */
  readonly command: (args: readonly string[], environment?: Environment) => RunningProgram;
  readonly remove: () => Promise<void>;
}

export async function createProject(archive: ProjectArchive, version = "18.7.1"): Promise<Project> {
  // Resolved, because Node's resolver returns real paths and macOS keeps the temporary directory behind a symlink.
  const directory = await realpath(await mkdtemp(join(tmpdir(), "portable-postgres-project-")));
  try {
    return await fillProject(directory, archive, version);
  } catch (error) {
    // Most often the wrapper is not built yet.
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    throw error;
  }
}

async function fillProject(
  directory: string,
  archive: ProjectArchive,
  version: string,
): Promise<Project> {
  const target = hostTarget();
  const scope = join(directory, "node_modules", "@vegardit");
  const wrapper = join(scope, "portable-postgres");
  const binariesPackage = join(scope, "portable-postgres-binaries");
  const platformPackage = join(scope, "portable-postgres-" + target);
  const write = (path: string, value: unknown): Promise<void> =>
    writeFile(path, JSON.stringify(value));
  await mkdir(wrapper, { recursive: true });
  for (const name of ["package.json", "dist"]) {
    await cp(join(packageDirectory, name), join(wrapper, name), { recursive: true });
  }
  await mkdir(binariesPackage);
  await cp(resolver, join(binariesPackage, "index.js"));
  await write(join(binariesPackage, "package.json"), {
    name: "@vegardit/portable-postgres-binaries",
    version,
    type: "module",
    exports: {
      ".": "./index.js",
      "./descriptor.json": "./descriptor.json",
      "./package.json": "./package.json",
    },
  });
  await write(join(binariesPackage, "descriptor.json"), {
    archives: { [target]: { url: archive.url, sha256: archive.sha256, size: archive.size } },
  });
  if (archive.path !== undefined) {
    await mkdir(platformPackage);
    await write(join(platformPackage, "package.json"), {
      name: "@vegardit/portable-postgres-" + target,
      version,
      exports: { "./archive": "./archive" },
    });
    const copy = join(platformPackage, "archive");
    // A second name for the file where that is possible, because a real archive has more than 30 MB.
    await link(archive.path, copy).catch(() => cp(archive.path ?? "", copy));
  }
  await write(join(directory, "package.json"), { name: "project", type: "module" });
  const { bin } = JSON.parse(await readFile(join(wrapper, "package.json"), "utf8")) as {
    bin: Record<string, string>;
  };
  const start = (args: readonly string[], environment: Environment = {}): RunningProgram => {
    const child = spawn(process.execPath, args, {
      cwd: directory,
      env: { ...process.env, ...environment },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5 * 60_000,
      windowsHide: true,
    });
    let stdout = "";
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      stdout += text;
      output += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      output += text;
    });
    const result = once(child, "close").then(([code, signal]): RunResult => ({
      code: code as number | null,
      signal: signal as string | null,
      stdout,
      output,
    }));
    return { child, result };
  };
  return {
    directory,
    binariesPackage,
    platformPackage,
    run: async (source, environment) => {
      const script = join(directory, "main.js");
      await writeFile(script, source);
      return start([script], environment).result;
    },
    command: (args, environment) =>
      start([join(wrapper, bin["portable-postgres"] ?? ""), ...args], environment),
    remove: () => rm(directory, { recursive: true, force: true, maxRetries: 5 }),
  };
}
