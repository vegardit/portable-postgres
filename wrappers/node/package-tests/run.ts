/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Installs the packages that `pack.ts` made into new projects, as users do, and runs the examples there. Every project
 * has caches of its own: with a used cache, a package manager would not ask the registry, and the wrapper would not need
 * its packages.
 *
 * Usage: node run.ts <directory of pack.ts> <npm|pnpm|bun|yarn> [case]...
 */
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fileSha256 } from "../../../binaries/hash.ts";
import { openInstallation } from "../src/installation.ts";
import { hostTarget } from "../src/platform.ts";
import { deletePatiently } from "../src/util.ts";
import { type CommandResult, failure, runCommand, timeLimit } from "./command.ts";
import tools from "./package.json" with { type: "json" };
import { readIndex, readTarball } from "./packages.ts";
import { startRegistry } from "./registry.ts";

const [packages, managerName = "", ...selected] = process.argv.slice(2);
if (packages === undefined) throw new Error("Expected the directory that pack.ts has written.");

const examples = fileURLToPath(new URL("examples", import.meta.url));
const wrapper = "@vegardit/portable-postgres";
const binaries = wrapper + "-binaries";
const helper = wrapper + "-helper";
const platform = `${wrapper}-${hostTarget()}`;
/** How the result of `select version()` begins for a PostgreSQL release such as `18.7`. */
const banner = (release: string): string => `PostgreSQL ${release} `;
const packedBinaries = (await readIndex(packages)).find(({ manifest }) =>
  manifest.name === binaries
);
// `18.7.1` is the package of PostgreSQL 18.7.
const binariesVersion = packedBinaries?.manifest.version ?? "";
const postgres = banner(binariesVersion.split(".").slice(0, 2).join("."));

/**
 * A package of the workspace in the version that it has installed. Not in this directory's package.json: Dependabot
 * updates a package that the workspace lists, too, only from the root, and fails here.
 */
function fromWorkspace(name: string): string {
  try {
    const manifest = createRequire(import.meta.url)(`${name}/package.json`) as { version: string };
    return `${name}@${manifest.version}`;
  } catch (error) {
    throw new Error(`Run pnpm install first: the test projects install the workspace's ${name}.`, {
      cause: error,
    });
  }
}

const pg = `pg@${tools.dependencies.pg}`;
const vitest = fromWorkspace("vitest");
// Vitest's peer. The other package managers would install it unasked, Yarn does not.
const vite = `vite@${tools.dependencies.vite}`;
const typesNode = fromWorkspace("@types/node");
const typesPg = `@types/pg@${tools.dependencies["@types/pg"]}`;
const typescript = fromWorkspace("typescript");
// The newest 5.x. Its line gets no more releases, so Dependabot need not update it.
const typescript5 = "typescript@5.9.3";

interface PackageManager {
  readonly install: string;
  /** The option that leaves out optional packages, if it has one. */
  readonly withoutOptional?: string;
  /** Whether the packages are in `node_modules`, where every tool finds them. */
  readonly nodeModules: boolean;
  /** The variables that give it caches below a directory. */
  readonly caches: (directory: string) => Record<string, string>;
  /** The project's files that make it use a registry for our packages. */
  readonly settings: (registry: string) => Record<string, string>;
  /** What starts Node.js in a project. */
  readonly node: string;
  /** What starts the command of an installed package. */
  readonly command: (name: string) => string;
  /** The install from a lockfile, which has to leave it as it is, and the files of the lockfile. */
  readonly locked?: { readonly install: string; readonly files: readonly string[] };
}

/** What the package managers have in common that make a `node_modules` directory. */
const withNodeModules = {
  nodeModules: true,
  // Only our packages come from the local registry.
  settings: (registry: string) => ({ ".npmrc": `@vegardit:registry=${registry}\n` }),
  node: "node",
  command: (name: string) => join("node_modules", ".bin", name),
};

const managers: Readonly<Record<string, PackageManager>> = {
  npm: {
    ...withNodeModules,
    install: "npm install --save-dev --no-audit --no-fund",
    withoutOptional: "--omit=optional",
    caches: directory => ({ npm_config_cache: directory }),
    locked: { install: "npm ci --no-audit --no-fund", files: ["package-lock.json"] },
  },
  pnpm: {
    ...withNodeModules,
    install: "pnpm add --save-dev",
    withoutOptional: "--no-optional",
    caches: directory => ({
      pnpm_config_store_dir: join(directory, "store"),
      pnpm_config_cache_dir: join(directory, "cache"),
    }),
    locked: { install: "pnpm install --frozen-lockfile", files: ["pnpm-lock.yaml"] },
  },
  bun: {
    ...withNodeModules,
    install: "bun add --dev",
    withoutOptional: "--omit=optional",
    caches: directory => ({ BUN_INSTALL_CACHE_DIR: directory }),
  },
  // Version 4 with Plug'n'Play, its default: no node_modules, and most packages stay in ZIP files.
  yarn: {
    install: "yarn add --dev",
    nodeModules: false,
    caches: directory => ({ YARN_GLOBAL_FOLDER: directory }),
    settings: registry => ({
      // JSON is YAML, too.
      ".yarnrc.yml": JSON.stringify({
        enableTelemetry: false,
        nodeLinker: "pnp",
        // For the packages from npm: their versions are pinned, and Yarn would refuse one younger than a day.
        npmMinimalAgeGate: 0,
        npmScopes: { vegardit: { npmRegistryServer: registry } },
        unsafeHttpWhitelist: ["127.0.0.1"],
      }),
      // Makes the directory a project of its own, whatever is above it.
      "yarn.lock": "",
    }),
    node: "yarn node",
    command: name => `yarn run ${name}`,
  },
};

interface Project {
  readonly directory: string;
  readonly manager: PackageManager;
  /** The address of the local registry. */
  readonly registry: string;
  /** Runs a command line, in the project unless another directory is given. */
  readonly run: (
    line: string,
    environment?: Record<string, string>,
    directory?: string,
  ) => Promise<CommandResult>;
}

interface Case {
  /** What the user installs, by name. */
  readonly install: readonly string[];
  readonly omitOptional?: true;
  /** For a tool that finds packages only in `node_modules`. */
  readonly needsNodeModules?: true;
  /** Whether the case makes a lockfile for another case, or installs from it instead of by name. */
  readonly lockfile?: "make" | "install";
  /** Whether it downloads from the release that the binaries package names. */
  readonly fromRelease?: true;
  /** The packages of ours that the package manager has to download for that, and no others. */
  readonly downloads: readonly string[];
  readonly check: (project: Project) => Promise<void>;
}

/** The pauses before the second and the third attempt of a case whose installation a network failure broke. */
const installPauses = [30_000, 60_000];

/**
 * The least time for a further attempt. With less, it could only end at the deadline, and report that instead of the
 * network failure. The installations themselves took 1 to 10 s on Windows.
 */
const shortestAttempt = 30_000;

/**
 * What npm, pnpm, Bun and Yarn print when a registry answers with a server error or cannot be reached, as tried on
 * 2026-12-18 with npm 12, pnpm 12, Bun 1.4.5 and Yarn 4.19. A server error counts by its code, whatever text comes with
 * it. Any other failure would only repeat.
 */
const networkFailure = new RegExp(
  [
    String.raw`\bE(?:AI_AGAIN|CONNREFUSED|CONNRESET|HOSTUNREACH|NETUNREACH|NOTFOUND|TIMEDOUT)\b`,
    String.raw`\bsocket hang up\b`,
    // npm
    String.raw`\bcode E5\d\d\b|\bnetwork (?:request|timeout)\b`,
    // pnpm
    String.raw`\berror sending request\b|\bHTTP status server error\b`,
    // Bun
    String.raw`\bDNSResolveFailed\b|\bConnection(?:Refused|Reset|Closed)\b| - 5\d\d$`,
    // Yarn
    String.raw`\bregistry appears to be down\b|\bResponse Code: 5\d\d\b`,
  ].join("|"),
  "im",
);

/** A network failure broke an installation: another attempt can pass. */
class NetworkError extends Error {
  override readonly name = "NetworkError";
}

/** The registry failed or did not answer in time. The remaining cases would only add the same delay. */
class RegistryError extends Error {
  override readonly name = "RegistryError";
}

/** Installs in the time that is left until `deadline`. */
async function install(
  line: string,
  directory: string,
  environment: Record<string, string>,
  deadline: number,
): Promise<void> {
  const result = await runCommand(line, directory, environment, deadline - performance.now());
  if (result.code === 0) return;
  if (result.timedOut) throw new RegistryError(failure(line, result));
  if (networkFailure.test(result.output)) throw new NetworkError(failure(line, result));
  throw new Error(failure(line, result));
}

/**
 * Runs a case, and runs it again in a new project after a network failure broke its installation: a repeat in the same
 * project would find the caches filled, and then its downloads would not show what it installs. All attempts together,
 * with their pauses, get the time of one command, so that an outage cannot use up the time of a CI job.
 */
async function runRepeated(manager: PackageManager, example: Case): Promise<void> {
  // Not `Date.now()`, which moves when the computer's clock is set.
  const deadline = performance.now() + timeLimit;
  for (let attempt = 0;; attempt++) {
    try {
      await runCase(manager, example, deadline);
      return;
    } catch (error) {
      if (!(error instanceof NetworkError)) throw error;
      const wait = installPauses[attempt];
      if (wait === undefined) {
        throw new RegistryError(`${error.message}\nNo further attempt: all ${attempt + 1} failed.`);
      }
      if (performance.now() + wait + shortestAttempt > deadline) {
        throw new RegistryError(
          `${error.message}\nNo further attempt: it would not fit into the ${
            timeLimit / 60_000
          } minutes for all attempts.`,
        );
      }
      const reason = networkFailure.exec(error.message)?.[0] ?? "";
      console.error(
        `A network failure (${reason}) broke the installation. Attempt ${attempt + 2} in ${
          wait / 1000
        } s.`,
      );
      await pause(wait);
    }
  }
}

/** Where the case `lockfile` leaves a project for `from-lockfile`, which can run on another host. */
function handover(): string {
  const directory = process.env["PORTABLE_POSTGRES_TEST_LOCKFILES"];
  assert.ok(directory, "Set PORTABLE_POSTGRES_TEST_LOCKFILES to a directory, see CONTRIBUTING.md.");
  // A name of its own, because the case `lockfile` deletes the folder: npm and pnpm keep folders under their own
  // names, such as %APPDATA%\npm, where the variable might point.
  return join(resolve(directory), `portable-postgres-${managerName}`);
}

/**
 * Refuses packages that are not made of the archives in `directory`, a build that is not released yet: the packages of
 * an earlier release would pass the cases as well. That directory needs this host's archive only, and the binaries
 * package names it by version and digest.
 */
async function requireCandidate(directory: string): Promise<void> {
  assert.ok(packedBinaries, `There is no ${binaries} among the packages.`);
  const files = await readTarball(await readFile(join(packages ?? "", packedBinaries.file)));
  const descriptor = JSON.parse(
    Buffer.from(files.get("descriptor.json") ?? []).toString("utf8"),
  ) as { readonly archives: Readonly<Record<string, { url: string; sha256: string }>> };
  const archive = descriptor.archives[hostTarget()];
  assert.ok(archive, `${binaries} names no archive for ${hostTarget()}.`);
  const name = basename(new URL(archive.url).pathname);
  const digest = await fileSha256(join(directory, name)).catch((error: unknown) => {
    throw new Error(
      `${binaries} ${binariesVersion} names ${name}, which is not in ${directory}: the packages are not `
        + "made of this build's archives.",
      { cause: error },
    );
  });
  assert.equal(
    digest,
    archive.sha256,
    `${name} in ${directory} is not the archive that ${binaries} names: the packages are not made of this build's `
      + "archives.",
  );
}

/** The files that make up a project with a lockfile. */
function lockedFiles(manager: PackageManager): string[] {
  return ["package.json", ...manager.locked?.files ?? []];
}

function expectOutput({ code, output }: CommandResult, text: string | RegExp): void {
  assert.equal(code, 0, output);
  assert.match(output, typeof text === "string" ? new RegExp(RegExp.escape(text)) : text);
}

/** Runs the README's first example, which starts a server and stops it. */
async function quickStart({ manager, run }: Project): Promise<void> {
  expectOutput(await run(`${manager.node} quick-start.ts`), postgres);
}

/** Checks all examples with `compiler` and the settings of `tsconfig.json`. */
function typeCheck(compiler: string): Case {
  return {
    install: [wrapper, binaries, pg, typesPg, typesNode, vitest, vite, compiler],
    downloads: [wrapper, binaries, platform],
    check: async ({ manager, run }) => {
      const result = await run(`${manager.command("tsc")} --listFiles`);
      // Without them in the program, a check that passed would say nothing about them.
      expectOutput(result, /portable-postgres[\\/]dist[\\/]index\.d\.ts/);
      expectOutput(result, /portable-postgres-binaries[\\/]index\.d\.ts/);
    },
  };
}

const cases: Readonly<Record<string, Case>> = {
  "quick-start": {
    install: [wrapper, binaries, pg],
    downloads: [wrapper, binaries, platform],
    check: quickStart,
  },
  "vitest": {
    install: [wrapper, binaries, pg, vitest, vite],
    downloads: [wrapper, binaries, platform],
    check: async ({ manager, run }) => {
      expectOutput(await run(`${manager.command("vitest")} run`), /1 passed/);
    },
  },
  "extensions": {
    install: [wrapper, binaries, pg],
    downloads: [wrapper, binaries, platform],
    check: async ({ manager, run }) => {
      expectOutput(await run(`${manager.node} extensions.ts`), "pg_cron, timescaledb, vector");
    },
  },
  "command": {
    install: [wrapper, binaries],
    downloads: [wrapper, binaries, platform],
    check: async ({ manager, run }) => {
      // The installed command itself: `npx` would download the package if the command were missing.
      const command = manager.command("portable-postgres");
      const offline = { PORTABLE_POSTGRES_OFFLINE: "1" };
      expectOutput(await run(`${command} install`, offline), "installations");
      expectOutput(await run(`${command} info`, offline), `binaries package: ${binariesVersion}`);
    },
  },
  // TypeScript 7 does not find packages through Yarn's Plug'n'Play, 7.1.2 not even @types/node. Yarn patches
  // TypeScript 5 for it, so the next case covers Plug'n'Play.
  "types": { ...typeCheck(typescript), needsNodeModules: true },
  "types-typescript-5": typeCheck(typescript5),
  // A package that uses the wrapper, such as a company's test helpers. The application lists only that package and the
  // binaries package, and is started from another directory.
  "nested": {
    install: [helper, binaries],
    downloads: [helper, wrapper, binaries, platform],
    check: async ({ directory, manager, run }) => {
      const script = pathToFileURL(join(directory, "nested.js")).href;
      const line = `${manager.node} -e "import(process.env.SCRIPT)"`;
      // Yarn starts Node.js only inside a project.
      const where = manager === managers["yarn"] ? directory : tmpdir();
      expectOutput(await run(line, { SCRIPT: script }, where), "postgres://");
    },
  },
  "without-platform-package": {
    install: [wrapper, binaries, pg],
    omitOptional: true,
    downloads: [wrapper, binaries],
    check: async ({ manager, run }) => {
      const { code, output } = await run(`${manager.node} quick-start.ts`);
      assert.equal(code, 1, output);
      assert.match(output, new RegExp(`The package ${RegExp.escape(platform)}.* is not installed`));
      assert.match(output, /source: "download"/);
    },
  },
  "download": {
    install: [wrapper, binaries, pg],
    omitOptional: true,
    fromRelease: true,
    downloads: [wrapper, binaries],
    check: async ({ manager, run }) => {
      expectOutput(await run(`${manager.node} download.ts`), postgres);
    },
  },
  // One lockfile for hosts of both C libraries, such as a team's glibc machines and CI in a musl container: it has to
  // name the platform packages of both. The first case makes it, the second installs from it, maybe on another host.
  "lockfile": {
    install: [wrapper, binaries, pg],
    downloads: [wrapper, binaries, platform],
    lockfile: "make",
    check: async ({ directory, manager, registry }) => {
      const target = handover();
      await rm(target, { recursive: true, force: true });
      await mkdir(target, { recursive: true });
      for (const file of lockedFiles(manager)) await cp(join(directory, file), join(target, file));
      await writeFile(join(target, "registry.txt"), registry);
    },
  },
  "from-lockfile": {
    install: [],
    downloads: [wrapper, binaries, platform],
    lockfile: "install",
    check: quickStart,
  },
  "supplied-installation": {
    install: [wrapper, pg],
    downloads: [wrapper],
    check: async ({ manager, run }) => {
      const installation = process.env["PORTABLE_POSTGRES_TEST_INSTALLATION"];
      assert.ok(installation, "Set PORTABLE_POSTGRES_TEST_INSTALLATION, see CONTRIBUTING.md.");
      // The installation's own version, not that of the packages: in the Release workflow's dry run, the packages are of a
      // build that is not released yet, and the installation is of the pinned release.
      const { postgresqlVersion } = await openInstallation(resolve(installation));
      expectOutput(
        await run(`${manager.node} supplied-installation.ts`, {
          INSTALLATION: resolve(installation),
        }),
        banner(postgresqlVersion),
      );
    },
  },
};

async function runCase(manager: PackageManager, example: Case, deadline: number): Promise<void> {
  const locked = example.lockfile === "install" ? handover() : undefined;
  // The lockfile keeps the registry's address, with its port.
  const port = locked === undefined
    ? 0
    : Number(new URL(await readFile(join(locked, "registry.txt"), "utf8")).port);
  await using registry = await startRegistry(resolve(packages ?? ""), port);
  const root = await realpath(await mkdtemp(join(tmpdir(), "pp-")));
  const temporary = join(root, "temporary");
  await mkdir(temporary);
  try {
    const directory = join(root, "project");
    await cp(examples, directory, { recursive: true });
    await writeFile(
      join(directory, "package.json"),
      JSON.stringify({ name: "project", private: true, type: "module" }),
    );
    for (const [file, content] of Object.entries(manager.settings(registry.url))) {
      await writeFile(join(directory, file), content);
    }
    const options = example.omitOptional === true ? [manager.withoutOptional] : [];
    let command = [manager.install, ...options, ...example.install].join(" ");
    if (locked !== undefined) {
      for (const file of lockedFiles(manager)) await cp(join(locked, file), join(directory, file));
      command = manager.locked?.install ?? "";
    }
    await install(command, directory, manager.caches(join(root, "manager")), deadline);
    if (locked !== undefined) {
      for (const file of lockedFiles(manager)) {
        assert.equal(await readFile(join(directory, file), "utf8"),
          await readFile(join(locked, file), "utf8"),
          `The install from the lockfile changed ${file}.`);
      }
    }
    assert.deepEqual(
      registry.requested(),
      [...example.downloads].sort(),
      "It downloaded other packages than expected.",
    );
    const own = {
      PORTABLE_POSTGRES_CACHE: join(root, "cache"),
      TEMP: temporary,
      TMP: temporary,
      TMPDIR: temporary,
    };
    await example.check({
      directory,
      manager,
      registry: registry.url,
      run: (line, environment, where = directory) =>
        runCommand(line, where, { ...own, ...environment }),
    });
    assert.deepEqual(await serverDirectories(temporary), [],
      "A server's directory was left behind.");
  } finally {
    // The server of an example that failed can still run, and then it needs its files.
    if ((await serverDirectories(temporary)).length > 0) {
      console.error(`A server may still be running, so its files are kept: ${root}`);
    } else {
      // Only reported: thrown, it would replace the error of the example.
      await deletePatiently([() => rm(root, { recursive: true, force: true })]).catch(
        (error: unknown) => console.error(`Could not delete ${root}: ${String(error)}`),
      );
    }
  }
}

async function serverDirectories(temporary: string): Promise<string[]> {
  // Only directories: on Windows, the wrapper also writes a file with this prefix, which stays if it is locked.
  return (await readdir(temporary, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name.startsWith("portable-postgres-"))
    .map(entry => entry.name);
}

const manager = managers[managerName];
if (manager === undefined) {
  throw new Error(`Expected a package manager: ${Object.keys(managers).join(", ")}.`);
}
// The native archives of a build that is not released yet, as in the Release workflow's dry run. The Wrapper workflow
// passes an empty value for none.
const candidate = process.env["PORTABLE_POSTGRES_TEST_CANDIDATE"] || undefined;
const possible = Object.keys(cases).filter(name =>
  (manager.withoutOptional !== undefined || cases[name]?.omitOptional !== true)
  // Its release does not exist yet.
  && (candidate === undefined || cases[name]?.fromRelease !== true)
  && (manager.nodeModules || cases[name]?.needsNodeModules !== true)
  && (manager.locked !== undefined || cases[name]?.lockfile === undefined)
);
// The cases with a lockfile run only when named: the second needs the first, maybe on another host.
const byDefault = possible.filter(name => cases[name]?.lockfile === undefined);
const names = selected.length === 0 ? byDefault : selected;
// Before any install: without the variable, the case `lockfile` would fail only after its install.
if (names.some(name => cases[name]?.lockfile !== undefined)) handover();
if (candidate !== undefined) await requireCandidate(resolve(candidate));
for (const [index, name] of names.entries()) {
  const example = cases[name];
  if (example === undefined || !possible.includes(name)) {
    throw new Error(`No case ${name} for ${managerName}, expected: ${possible.join(", ")}.`);
  }
  const label = `${managerName}, ${hostTarget()}, Node.js ${process.versions.node}: ${name}`;
  const start = performance.now();
  try {
    await runRepeated(manager, example);
    console.log(`passed  ${label} (${((performance.now() - start) / 1000).toFixed(1)} s)`);
  } catch (error) {
    console.error(`FAILED  ${label}\n${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    if (error instanceof RegistryError) {
      const rest = names.slice(index + 1);
      console.error(
        (rest.length > 0 ? `Skipped to limit the delay: ${rest.join(", ")}. ` : "")
          + "If https://status.npmjs.org shows an outage, rerun once it is over; otherwise check the network.",
      );
      break;
    }
  }
}
