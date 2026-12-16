/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * A process that installs an archive, for the tests with several installers at the same time. When it has extracted the
 * archive itself, it prints `extracted` before the rename, and with the last argument `hang` it then waits until it is
 * killed. At the end it prints the root of the installation, or the error's message and exits with code 1. It never ends
 * itself, so that a timer that is left over would show.
 *
 * Usage: node installer.ts <archive> <SHA-256> <size> <cache directory> [hang]
 */
import { installArchive } from "../src/install.ts";
import { hostTarget } from "../src/platform.ts";

const [path = "", sha256 = "", size = "", cacheDirectory = "", hang] = process.argv.slice(2);
const beforePublish = async (): Promise<void> => {
  console.log("extracted");
  if (hang === undefined) return;
  await new Promise(resolve => {
    setTimeout(resolve, 60_000);
  });
};
try {
  const { installation } = await installArchive(
    { target: hostTarget(), sha256, size: Number(size), locate: () => path },
    { location: { path: cacheDirectory, named: true }, timeout: 60_000 },
    undefined,
    { beforePublish },
  );
  console.log(installation.root);
} catch (error) {
  console.log(String(error));
  process.exitCode = 1;
}
