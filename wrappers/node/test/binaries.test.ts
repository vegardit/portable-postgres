/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Checks the lookup of the binaries package through the built wrapper in a project of its own, because the lookup
 * starts at the wrapper's own place in `node_modules`. Run `pnpm build` first.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { binariesRange, supportedMajors } from "../src/compatibility.ts";
import { InstallError } from "../src/errors.ts";
import { installPostgres } from "../src/install.ts";
import { hostTarget } from "../src/platform.ts";
import { createProject, type Project } from "./consumer.ts";

const binaries = "@vegardit/portable-postgres-binaries";
const platformPackage = "@vegardit/portable-postgres-" + hostTarget();

test("declares the binaries package as an optional peer in the range that the lookup accepts", async () => {
  const manifest = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  ) as {
    dependencies?: unknown;
    peerDependencies: unknown;
    peerDependenciesMeta: unknown;
  };
  assert.equal(manifest.dependencies, undefined);
  assert.deepEqual(manifest.peerDependencies, { [binaries]: binariesRange });
  assert.deepEqual(manifest.peerDependenciesMeta, { [binaries]: { optional: true } });
  assert.deepEqual(supportedMajors, [18]);
  assert.equal(binariesRange, ">=18.7.1 <19");
});

test("names the binaries package when it is not installed", async () => {
  // The wrapper's own place in the workspace has none.
  await assert.rejects(installPostgres(), (error: unknown) => {
    assert.ok(error instanceof InstallError);
    assert.equal(error.location, binaries);
    assert.match(error.message, /is not installed/);
    assert.match(error.message, new RegExp(`npm install --save-dev ${binaries}`));
    return true;
  });
});

/** Installs in the project, and returns the error that it rejects with. */
async function failure(project: Project): Promise<{ name: string; message: string }> {
  const result = await project.run(`
    import { installPostgres } from "@vegardit/portable-postgres";
    const error = await installPostgres({ cacheDirectory: "cache" }).then(() => undefined, error => error);
    console.log(JSON.stringify({ name: error?.name, message: error?.message }));
  `);
  assert.equal(result.code, 0, result.output);
  return JSON.parse(result.stdout) as { name: string; message: string };
}

test("refuses packages that are missing, broken or of another version", async () => {
  const archive = { sha256: "0".repeat(64), size: 1 };
  const without = (path: string) => (project: Project): Promise<void> =>
    rm(join(project.binariesPackage, path), { recursive: true });
  const descriptor = (value: unknown) => (project: Project): Promise<void> =>
    writeFile(join(project.binariesPackage, "descriptor.json"), JSON.stringify(value));
  const cases: Array<[string, string, (project: Project) => Promise<void>, RegExp]> = [
    ["no binaries package", "18.7.1", without(""), /portable-postgres-binaries.* is not installed/],
    [
      "no platform package",
      "18.7.1",
      () => Promise.resolve(),
      new RegExp(`${platformPackage}, which holds PostgreSQL for this host, is not installed`),
    ],
    // A package that lacks a file or an export is there, so the advice to install it would not help.
    [
      "no export",
      "18.7.1",
      project =>
        writeFile(join(project.binariesPackage, "package.json"),
          JSON.stringify({ name: binaries, version: "18.7.1", exports: {} })),
      /portable-postgres-binaries is installed but cannot be used/,
    ],
    [
      "another code",
      "18.7.1",
      project => writeFile(join(project.binariesPackage, "index.js"), "export {};"),
      /cannot be used\.\n- it exports no archivePath/,
    ],
    ["no descriptor", "18.7.1", without("descriptor.json"), /is installed but cannot be used/],
    ["no code", "18.7.1", without("index.js"), /is installed but cannot be used/],
    ["no entry for the host", "18.7.1", descriptor({ archives: {} }), /no valid entry for/],
    [
      "a short digest",
      "18.7.1",
      descriptor({ archives: { [hostTarget()]: { sha256: "00", size: 1 } } }),
      /no valid entry for/,
    ],
    [
      "no size",
      "18.7.1",
      descriptor({ archives: { [hostTarget()]: { sha256: archive.sha256 } } }),
      /no valid entry for/,
    ],
    ...["18.6.9", "18.7.0", "19.0.1", "17.9.9", "18.8.1-rc.1", "latest"].map(
      (version): [string, string, (project: Project) => Promise<void>, RegExp] => [
        "the version " + version,
        version,
        () => Promise.resolve(),
        new RegExp(`found version ${RegExp.escape(version)}, supported are >=18\\.7\\.1 <19`),
      ],
    ),
    // Newer ones pass, and the missing platform package is found next.
    ...["18.7.2", "18.8.1", "18.10.1"].map(
      (version): [string, string, (project: Project) => Promise<void>, RegExp] => [
        "the version " + version,
        version,
        () => Promise.resolve(),
        /which holds PostgreSQL for this host, is not installed/,
      ],
    ),
  ];
  for (const [what, version, change, expected] of cases) {
    const project = await createProject(archive, version);
    try {
      await change(project);
      const { name, message } = await failure(project);
      assert.equal(name, "InstallError", `${what}: ${message}`);
      assert.match(message, expected, what);
      // An option that this version of the wrapper refuses would be bad advice.
      assert.doesNotMatch(message, /\bsource\b|\boffline\b/, what);
    } finally {
      await project.remove();
    }
  }
});

test("reports a broken platform package, and keeps the cache where the call was made", async () => {
  const project = await createProject({
    path: join(import.meta.dirname, "consumer.ts"),
    sha256: "0".repeat(64),
    size: 1,
  });
  try {
    // The archive has the wrong size, which the installer finds only after it has created the cache. The lookup of the
    // packages takes a moment, in which the caller can change its working directory.
    await mkdir(join(project.directory, "other"));
    for (
      const [options, environment] of [
        ['{ cacheDirectory: "option" }', {}],
        ["", { PORTABLE_POSTGRES_CACHE: "variable" }],
      ] as const
    ) {
      const { code, stdout, output } = await project.run(
        `
          import { installPostgres } from "@vegardit/portable-postgres";
          const installing = installPostgres(${options});
          process.chdir("other");
          console.log(await installing.catch(error => error.message));
        `,
        environment,
      );
      assert.equal(code, 0, output);
      assert.match(stdout, /cannot be installed\.\n- it has \d+ bytes, expected are 1/);
    }
    assert.deepEqual(await readdir(join(project.directory, "other")), []);
    const names = await readdir(project.directory);
    assert.ok(names.includes("option") && names.includes("variable"), names.join(", "));

    await rm(join(project.platformPackage, "archive"));
    assert.match((await failure(project)).message, /cannot be installed\.\n- .*ENOENT/);
    await writeFile(join(project.platformPackage, "package.json"),
      JSON.stringify({ name: platformPackage, version: "18.7.1", exports: {} }));
    const { name, message } = await failure(project);
    assert.equal(name, "InstallError", message);
    assert.match(message, new RegExp(`${platformPackage} is installed but cannot be used`));
  } finally {
    await project.remove();
  }
});
