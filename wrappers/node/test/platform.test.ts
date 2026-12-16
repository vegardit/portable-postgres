/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks the mapping from host facts to archive targets, including the hosts that have no archive. */
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { UnsupportedPlatformError } from "../src/errors.ts";
import { currentHostFacts, hostTarget } from "../src/platform.ts";

test("maps every supported host to its target", () => {
  assert.equal(hostTarget({ platform: "win32", arch: "x64" }), "windows-x64");
  assert.equal(hostTarget({ platform: "darwin", arch: "arm64" }), "macos-arm64");
  assert.equal(hostTarget({ platform: "linux", arch: "x64", glibcVersion: "2.35" }),
    "linux-x64-glibc");
  assert.equal(hostTarget({ platform: "linux", arch: "arm64", glibcVersion: "2.39" }),
    "linux-arm64-glibc");
  assert.equal(hostTarget({ platform: "linux", arch: "x64", muslLoader: true }), "linux-x64-musl");
  assert.equal(hostTarget({ platform: "linux", arch: "arm64", muslLoader: true }),
    "linux-arm64-musl");
});

test("prefers glibc when a glibc host also has a musl loader", () => {
  assert.equal(
    hostTarget({ platform: "linux", arch: "x64", glibcVersion: "2.35", muslLoader: true }),
    "linux-x64-glibc",
  );
});

test("refuses hosts without an archive", () => {
  for (const facts of [
    { platform: "darwin", arch: "x64" },
    { platform: "win32", arch: "arm64" },
    { platform: "freebsd", arch: "x64" },
    { platform: "linux", arch: "riscv64", glibcVersion: "2.39" },
    { platform: "linux", arch: "x64" },
  ]) {
    assert.throws(() => hostTarget(facts), (error: unknown) => {
      assert.ok(error instanceof UnsupportedPlatformError);
      assert.equal(error.platform, facts.platform);
      assert.equal(error.arch, facts.arch);
      return true;
    });
  }
  // The message says what is missing, so the user can tell a libc problem from an unsupported CPU.
  assert.throws(() => hostTarget({ platform: "linux", arch: "x64" }),
    /neither glibc nor musl was found \(CPU x64\)/);
});

test("detects the running host, and only once", () => {
  const facts = currentHostFacts();
  const { mock: report } = mock.method(process.report, "getReport");
  hostTarget();
  assert.deepEqual(currentHostFacts(), facts);
  report.restore();
  assert.equal(report.callCount(), 0);
  assert.equal(facts.platform, process.platform);
  assert.equal(facts.arch, process.arch);
  if (process.platform === "linux") {
    assert.ok(facts.glibcVersion !== undefined || facts.muslLoader === true,
      "neither glibc nor musl detected");
  }
});
