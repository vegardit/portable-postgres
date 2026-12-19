/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Lets the Release workflow publish to npm, which a maintainer with npm rights for `@vegardit` does once.
 * npm trusts a workflow only for a package that exists, so a package that is new gets a placeholder version first.
 *
 * Usage: node binaries/npm/setup.ts [--apply]
 * Without `--apply`, it only says what it would do.
 */
import { spawnSync } from "node:child_process";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactTargets } from "../artifact/runtime-layout.ts";
import { packagePrefix, wrapperPackage } from "./build.ts";
import { listing, publishOptions, registryOption } from "./publish.ts";

const repository = "vegardit/portable-postgres";
/** npm trusts a workflow by the name of its file. */
const workflow = "release.yml";
const packages = [
  ...[...artifactTargets, "binaries"].map(name => packagePrefix + name),
  wrapperPackage,
];

/**
 * Runs npm in this terminal, where it asks for the second factor. It goes through a shell, because npm is a script on
 * Windows, so the line must be fixed text.
 */
function npm(line: string, cwd: string): boolean {
  return spawnSync("npm " + line, { cwd, shell: true, stdio: "inherit" }).status === 0;
}

const [flag] = process.argv.slice(2);
if (flag !== undefined && flag !== "--apply") {
  throw new Error("Usage: node binaries/npm/setup.ts [--apply]");
}
await using directory = await mkdtempDisposable(join(tmpdir(), "npm-setup-"));
if (flag === "--apply" && !npm("whoami " + registryOption, directory.path)) {
  throw new Error("npm does not know you. Run npm login, then start this script again.");
}
const failed: string[] = [];
for (const name of packages) {
  const exists = await listing(name) !== undefined;
  if (flag !== "--apply") {
    if (!exists) console.log(`Would publish a placeholder of ${name}.`);
    console.log(`Would let ${workflow} publish ${name}.`);
    continue;
  }
  if (!exists) {
    await writeFile(
      join(directory.path, "package.json"),
      JSON.stringify({
        name,
        version: "0.0.0",
        description: "Placeholder. The first release follows.",
        homepage: `https://github.com/${repository}#readme`,
        repository: { type: "git", url: `git+https://github.com/${repository}.git` },
        license: "Apache-2.0",
      }),
    );
    if (!npm("publish " + publishOptions, directory.path)) {
      throw new Error(`npm did not accept the placeholder of ${name}. Its reason is above.`);
    }
  }
  if (!npm(
    `trust github ${name} --file ${workflow} --repo ${repository} --allow-publish --yes ${registryOption}`,
    directory.path,
  )) {
    failed.push(name);
  }
}
if (failed.length > 0) {
  console.error(
    `npm accepted no trust entry for ${
      failed.join(", ")
    }. Its reasons are above. If an entry exists already, there is`
      + " nothing to do, unless it has expired: then remove it in the package's settings on npmjs.com and start this"
      + " script again.",
  );
  process.exitCode = 1;
} else if (flag === "--apply") {
  console.log(
    "Done. npm drops a trust entry that has published nothing within 2 days, so publish a release before that.",
  );
}
