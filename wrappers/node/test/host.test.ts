/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks the comparison of a host with an installation's needs, with given facts and on the running host. */
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { UnsupportedPlatformError } from "../src/errors.ts";
import { checkHost, type HostLibrary, missingLibraryProblem } from "../src/host.ts";
import { openWithManifest } from "../src/installation.ts";
import { currentHostFacts, hostTarget, type Target } from "../src/platform.ts";
import { startPostgres } from "../src/start.ts";
import { createFixture } from "./fixtures.ts";

const glibc = (requirement: string, name = "glibc"): HostLibrary[] => [{ name, requirement }];
const macOS = (requirement: string): HostLibrary[] => [
  { name: "/usr/lib/libc++.1.dylib", requirement: "System C++ runtime" },
  { name: "/usr/lib/libSystem.B.dylib", requirement },
];
const linux = (glibcVersion: string): Parameters<typeof checkHost>[2] => ({
  platform: "linux",
  arch: "x64",
  glibcVersion,
});
const darwin = (darwinVersion: string): Parameters<typeof checkHost>[2] => ({
  platform: "darwin",
  arch: "arm64",
  darwinVersion,
});

test("accepts a host from the minimum on, and one whose minimum is not known", () => {
  const cases: Array<[Target, HostLibrary[], Parameters<typeof checkHost>[2]]> = [
    ["linux-x64-glibc", glibc("GLIBC_2.34 or newer"), linux("2.34")],
    ["linux-x64-glibc", glibc("GLIBC_2.34 or newer"), linux("2.100")],
    ["linux-x64-glibc", glibc("GLIBC_2.34 or newer"), linux("3.0")],
    ["macos-arm64", macOS("macOS 15.0 or newer"), darwin("24.0.0")],
    ["macos-arm64", macOS("macOS 15.0 or newer"), darwin("25.1.0")],
    ["macos-arm64", macOS("macOS 26.0 or newer"), darwin("25.0.0")],
    // A candidate whose host review is open, another wording, and a host that does not tell its version.
    ["linux-x64-glibc", [], linux("2.17")],
    ["linux-x64-glibc", glibc("a recent glibc"), linux("2.17")],
    ["macos-arm64", macOS("a recent macOS"), darwin("20.0.0")],
    ["linux-x64-glibc", glibc("GLIBC_2.34 or newer"), { platform: "linux", arch: "x64" }],
    // musl has a tested baseline but no minimum, and Windows tells only when a program starts.
    [
      "linux-x64-musl",
      glibc("1.2.6 (tested baseline)", "musl"),
      { platform: "linux", arch: "x64", muslLoader: true },
    ],
    ["windows-x64", glibc("part of Windows", "kernel32.dll"), { platform: "win32", arch: "x64" }],
  ];
  for (const [target, libraries, facts] of cases) {
    assert.doesNotThrow(() => checkHost(target, libraries, facts), JSON.stringify([target, facts]));
  }
});

test("refuses a host below the minimum, and tells both versions", () => {
  const cases: Array<
    [Target, HostLibrary[], Parameters<typeof checkHost>[2], Record<string, string>]
  > = [
    ["linux-x64-glibc", glibc("GLIBC_2.34 or newer"), linux("2.33"), {
      name: "glibc",
      found: "2.33",
      required: "2.34",
    }],
    // Compared as numbers, and the library's name without letter case.
    ["linux-arm64-glibc", glibc("GLIBC_2.34 or newer", "GLIBC"), linux("2.4"), {
      name: "glibc",
      found: "2.4",
      required: "2.34",
    }],
    ["macos-arm64", macOS("macOS 15.0 or newer"), darwin("23.6.0"), {
      name: "macOS",
      found: "14",
      required: "15",
    }],
    ["macos-arm64", macOS("macOS 26.0 or newer"), darwin("24.6.0"), {
      name: "macOS",
      found: "15",
      required: "26",
    }],
  ];
  for (const [target, libraries, facts, requirement] of cases) {
    assert.throws(() => checkHost(target, libraries, facts), (error: unknown) => {
      assert.ok(error instanceof UnsupportedPlatformError);
      assert.deepEqual(error.requirement, requirement);
      assert.equal(error.platform, facts?.platform);
      assert.ok(error.message.includes(requirement["found"] ?? "-"), error.message);
      assert.ok(error.message.includes(requirement["required"] ?? "-"), error.message);
      return true;
    });
  }
});

test("explains the exit codes of a program that Windows could not load", () => {
  const libraries = [...glibc("part of Windows", "kernel32.dll"), ...glibc("", "ucrtbase.dll")];
  for (const [code, text] of [
    [0xC0_00_01_35, /did not find a DLL/],
    [0xC0_00_01_39, /a DLL without a function/],
  ] as const) {
    const problem = missingLibraryProblem(code, libraries) ?? "";
    assert.match(problem, text);
    // The code does not tell which DLL it was, so both causes are named.
    assert.match(problem, /the installation is damaged/);
    assert.match(problem, /this host lacks .*: kernel32\.dll, ucrtbase\.dll\.$/);
  }
  for (const code of [0, 1, 0xC0_00_00_05, null]) {
    assert.equal(missingLibraryProblem(code, libraries), undefined);
  }
});

const target = hostTarget();

test("a start refuses a host below the installation's minimum before it creates anything", {
  skip: target.endsWith("-musl") || target === "windows-x64"
    ? "this platform has no minimum"
    : process.getuid?.() === 0
      ? "a start as root is refused first"
      : false,
}, async () => {
  const fixture = await createFixture();
  const directory = await mkdtemp(join(tmpdir(), "portable-postgres-host-"));
  try {
    await fixture.writeManifest({
      ...fixture.manifest,
      hostRequirements: {
        status: "verified",
        libraries: target === "macos-arm64"
          ? macOS("macOS 99.0 or newer")
          : glibc("GLIBC_99.0 or newer"),
      },
    });
    for (const supervise of [false, true]) {
      await assert.rejects(
        startPostgres({ installation: fixture.root, directory, supervise }),
        UnsupportedPlatformError,
      );
    }
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await fixture.remove();
    await rm(directory, { recursive: true, force: true });
  }
});

const installation = process.env["PORTABLE_POSTGRES_TEST_INSTALLATION"];

test("understands the requirements of a real release", {
  skip: installation === undefined ? "PORTABLE_POSTGRES_TEST_INSTALLATION is not set" : false,
}, async () => {
  const { hostLibraries } = await openWithManifest(installation ?? "");
  assert.ok(hostLibraries.length > 0);
  // This host runs the release, and an older one must be refused: otherwise the wording was not understood.
  checkHost(target, hostLibraries);
  const facts = currentHostFacts();
  if (target.endsWith("-glibc")) {
    assert.throws(() => checkHost(target, hostLibraries, { ...facts, glibcVersion: "2.0" }),
      UnsupportedPlatformError);
  } else if (target === "macos-arm64") {
    assert.throws(() => checkHost(target, hostLibraries, { ...facts, darwinVersion: "20.0.0" }),
      UnsupportedPlatformError);
  }
});
