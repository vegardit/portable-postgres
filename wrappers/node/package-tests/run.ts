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
import { cp, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hostTarget } from "../src/platform.ts";
import { type CommandResult, runCommand, runSuccessfully } from "./command.ts";
import tools from "./package.json" with { type: "json" };
import { readIndex } from "./packages.ts";
import { startRegistry } from "./registry.ts";

const [packages, managerName = "", ...selected] = process.argv.slice(2);
if (packages === undefined) throw new Error("Expected the directory that pack.ts has written.");

const examples = fileURLToPath(new URL("examples", import.meta.url));
const wrapper = "@vegardit/portable-postgres";
const binaries = wrapper + "-binaries";
const helper = wrapper + "-helper";
const platform = `${wrapper}-${hostTarget()}`;
/** On Linux, the platform packages of both C libraries; elsewhere, only the platform package. */
const platformOfEveryLibc = ["glibc", "musl"].map(libc => platform.replace(/glibc$|musl$/, libc));
// `18.7.1` is the package of PostgreSQL 18.7.
const binariesVersion = (await readIndex(packages))
  .find(({ manifest }) => manifest.name === binaries)?.manifest.version ?? "";
const postgres = `PostgreSQL ${binariesVersion.split(".").slice(0, 2).join(".")} `;
const pg = `pg@${tools.dependencies.pg}`;
const vitest = `vitest@${tools.dependencies.vitest}`;
// Vitest's peer. The other package managers would install it unasked, Yarn does not.
const vite = `vite@${tools.dependencies.vite}`;

interface PackageManager {
  readonly install: string;
  /** The option that leaves out optional packages, if it has one. */
  readonly withoutOptional?: string;
  /** It downloads the optional packages that it leaves out. */
  readonly downloadsLeftOut?: true;
  /** It installs the platform packages of both C libraries. The wrapper then takes the right one. */
  readonly ignoresLibc?: true;
  /** The variables that give it caches below a directory. */
  readonly caches: (directory: string) => Record<string, string>;
  /** The project's files that make it use a registry for our packages. */
  readonly settings: (registry: string) => Record<string, string>;
  /** What starts Node.js in a project. */
  readonly node: string;
  /** What starts the command of an installed package. */
  readonly command: (name: string) => string;
}

/** What the package managers have in common that make a `node_modules` directory. */
const withNodeModules = {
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
  },
  pnpm: {
    ...withNodeModules,
    install: "pnpm add --save-dev",
    withoutOptional: "--no-optional",
    caches: directory => ({
      pnpm_config_store_dir: join(directory, "store"),
      pnpm_config_cache_dir: join(directory, "cache"),
    }),
  },
  bun: {
    ...withNodeModules,
    install: "bun add --dev",
    withoutOptional: "--omit=optional",
    downloadsLeftOut: true,
    ignoresLibc: true,
    caches: directory => ({ BUN_INSTALL_CACHE_DIR: directory }),
  },
  // Version 4 with Plug'n'Play, its default: no node_modules, and most packages stay in ZIP files.
  yarn: {
    install: "yarn add --dev",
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
  /** The packages of ours that the package manager has to download for that, and no others. */
  readonly downloads: readonly string[];
  readonly check: (project: Project) => Promise<void>;
}

function expectOutput({ code, output }: CommandResult, text: string | RegExp): void {
  assert.equal(code, 0, output);
  assert.match(output, typeof text === "string" ? new RegExp(RegExp.escape(text)) : text);
}

const cases: Readonly<Record<string, Case>> = {
  "quick-start": {
    install: [wrapper, binaries, pg],
    downloads: [wrapper, binaries, platform],
    check: async ({ manager, run }) => {
      expectOutput(await run(`${manager.node} quick-start.ts`), postgres);
    },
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
    downloads: [wrapper, binaries],
    check: async ({ manager, run }) => {
      expectOutput(await run(`${manager.node} download.ts`), postgres);
    },
  },
  "supplied-installation": {
    install: [wrapper, pg],
    downloads: [wrapper],
    check: async ({ manager, run }) => {
      const installation = process.env["PORTABLE_POSTGRES_TEST_INSTALLATION"];
      assert.ok(installation, "Set PORTABLE_POSTGRES_TEST_INSTALLATION, see CONTRIBUTING.md.");
      expectOutput(
        await run(`${manager.node} supplied-installation.ts`, {
          INSTALLATION: resolve(installation),
        }),
        postgres,
      );
    },
  },
};

async function runCase(manager: PackageManager, example: Case): Promise<void> {
  await using registry = await startRegistry(resolve(packages ?? ""));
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
    await runSuccessfully(
      [manager.install, ...options, ...example.install].join(" "),
      directory,
      manager.caches(join(root, "manager")),
    );
    const leftOut = example.omitOptional === true && manager.downloadsLeftOut === true
      ? [platform]
      : [];
    const expected = new Set(
      [...example.downloads, ...leftOut].flatMap(name =>
        name === platform && manager.ignoresLibc === true ? platformOfEveryLibc : [name]
      ),
    );
    assert.deepEqual(
      registry.requested(),
      [...expected].sort(),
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
      await remove(root);
    }
  }
}

/** Deletes a directory. Windows can keep a file locked for a moment after its program has ended. */
async function remove(directory: string): Promise<void> {
  // Not with the option `maxRetries`: it tries again at every level of the tree, which takes many minutes when a file
  // deep in `node_modules` stays locked.
  for (let attempt = 1;; attempt++) {
    try {
      await rm(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 5) {
        // Only reported: thrown, it would replace the error of the example.
        console.error(`Could not delete ${directory}: ${String(error)}`);
        return;
      }
      await setTimeout(attempt * 500);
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
const possible = Object.keys(cases).filter(name =>
  manager.withoutOptional !== undefined || cases[name]?.omitOptional !== true
);
for (const name of selected.length === 0 ? possible : selected) {
  const example = cases[name];
  if (example === undefined || !possible.includes(name)) {
    throw new Error(`No case ${name} for ${managerName}, expected: ${possible.join(", ")}.`);
  }
  const label = `${managerName}, ${hostTarget()}, Node.js ${process.versions.node}: ${name}`;
  const start = performance.now();
  try {
    await runCase(manager, example);
    console.log(`passed  ${label} (${((performance.now() - start) / 1000).toFixed(1)} s)`);
  } catch (error) {
    console.error(`FAILED  ${label}\n${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
