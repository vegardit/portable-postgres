/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** The `test` of the `windows*.test.ts` files, whose cases test Windows code and run on Windows only. */
import { test as nodeTest } from "node:test";

/**
 * Declares a case that runs on Windows only and is skipped on Linux and macOS. Every `windows*.test.ts` file declares
 * its cases with it, so that the file's name tells where they run. Like a top-level `test` of `node:test`, it leaves
 * nothing to wait for: a failed case goes to the test report.
 */
export function test(name: string, fn: () => Promise<void> | void): void {
  void nodeTest(name, { skip: process.platform !== "win32" && "Windows only" }, fn);
}
