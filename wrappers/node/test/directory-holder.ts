/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * A process that works in a directory, which keeps Windows from removing it: the process holds its working directory
 * open without sharing its deletion.
 */
import { spawn } from "node:child_process";

/** A process that works in a directory until `release` ends it. */
export interface DirectoryHolder {
  readonly release: () => Promise<void>;
}

/** Starts a Node process that works in `directory`, and resolves once it surely runs. */
export async function holdDirectory(directory: string): Promise<DirectoryHolder> {
  const holder = spawn(process.execPath, [
    "-e",
    "process.stdout.write('running'); setTimeout(() => {}, 60_000)",
  ], {
    cwd: directory,
    stdio: ["ignore", "pipe", "ignore"],
  });
  // Only a process that runs surely holds its working directory; its spawn event can come earlier, which presumably
  // let a removal succeed once on GitHub's runners.
  await new Promise<void>((resolve, reject) => {
    holder.stdout.once("data", () => resolve());
    holder.once("error", reject);
    holder.once("exit",
      () => reject(new Error("The process that holds the directory ended before it ran")));
  });
  return {
    release: async () => {
      if (holder.exitCode !== null || holder.signalCode !== null) return;
      const ended = new Promise(resolve => holder.once("exit", resolve));
      holder.kill();
      await ended;
    },
  };
}
