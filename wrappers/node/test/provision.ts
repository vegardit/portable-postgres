/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Installs a released archive into a cache through the packages of a project, as an application does, and prints the
 * installation's root, on which the tests then run. Run `pnpm build` first.
 *
 * Usage: node provision.ts <archive> <cache directory>
 */
import { resolve } from "node:path";
import { hostTarget } from "../src/platform.ts";
import { createProject } from "./consumer.ts";
import pinnedRelease from "./native-release.json" with { type: "json" };

const [archive, cache] = process.argv.slice(2);
if (archive === undefined || cache === undefined) {
  throw new Error("Expected the path of the archive and the cache directory.");
}
const project = await createProject({
  path: resolve(archive),
  ...pinnedRelease.archives[hostTarget()],
});
try {
  const { code, stdout, output } = await project.run(
    `
      import { installPostgres } from "@vegardit/portable-postgres";
      console.log((await installPostgres({ cacheDirectory: process.env.CACHE })).root);
    `,
    { CACHE: resolve(cache) },
  );
  if (code !== 0) throw new Error("The installation failed: " + output);
  process.stdout.write(stdout);
} finally {
  await project.remove();
}
