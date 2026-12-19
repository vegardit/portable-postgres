/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Guards the promise that a release never takes anything away from users of the same PostgreSQL major version. */
import { expect, it } from "vitest";
import {
  hostMeasurementEvidence,
  macOSMinimumEvidence,
  measuredHostRequirements,
} from "../binaries/artifact/artifact.ts";
import { artifactTargets, type ArtifactTarget } from "../binaries/artifact/runtime-layout.ts";
import {
  compatibilityBreaks,
  newerReleaseTag,
  previousReleaseTag,
  type PublishedManifest,
} from "../binaries/compatibility.ts";
import { hostRequirementsFixture } from "./candidate.ts";

type Archive = Parameters<typeof compatibilityBreaks>[1][number];
type Library = { name: string; requirement: string };

/** The same content as an archive to check and as a published manifest, with other libraries where a case needs them. */
function manifest(
  target: ArtifactTarget,
  options: { extensions?: string[]; libraries?: Library[] } = {},
): Archive & PublishedManifest {
  const { extensions = ["vector", "pg_cron"], libraries } = options;
  const reviewed = hostRequirementsFixture(target);
  return {
    target,
    extensions: extensions.map(name => ({ name })) as Archive["extensions"],
    hostEvidence: [],
    hostRequirements: {
      ...reviewed,
      libraries: libraries?.map(library => ({ ...reviewed.libraries[0]!, ...library }))
        ?? reviewed.libraries,
    },
  };
}

it("compares with the newest release of the same major version that is not newer", () => {
  const tags = [
    "native-v18.7-r1",
    "native-v18.10-r1",
    "native-v18.7-r10",
    "native-v18.7-r9",
    "native-v19.0-r1",
    "node-v1.0.0",
    "",
  ];
  expect(previousReleaseTag(tags, "18.7-r11")).toBe("native-v18.7-r10");
  expect(previousReleaseTag(tags, "18.11-r1")).toBe("native-v18.10-r1");
  // A revision that is released already: what follows it must stay compatible with it, too.
  expect(previousReleaseTag(tags, "18.10-r1")).toBe("native-v18.10-r1");
  expect(previousReleaseTag(tags, "18.6-r1")).toBeUndefined();
  expect(previousReleaseTag(tags, "20.1-r1")).toBeUndefined();
  expect(() => previousReleaseTag(tags, "18.7")).toThrow("Not a native version");
});

it("finds a newer release of the same major version, after which an older one must not be published", () => {
  // Its publication failed before, and somebody starts it again after the next release.
  expect(newerReleaseTag(["native-v18.7-r1", "native-v18.8-r1", "native-v18.10-r1"], "18.7-r2"))
    .toBe("native-v18.10-r1");
  // The usual orders: a further revision, also from 9 to 10, and a minor version after a first later major version.
  expect(newerReleaseTag(["native-v18.7-r1"], "18.7-r2")).toBeUndefined();
  expect(newerReleaseTag(["native-v18.7-r9"], "18.7-r10")).toBeUndefined();
  expect(newerReleaseTag(["native-v18.7-r1", "native-v19.0-r1"], "18.8-r1")).toBeUndefined();
  expect(newerReleaseTag(["native-v18.7-r1"], "19.0-r1")).toBeUndefined();
  expect(newerReleaseTag(["native-v18.7-r1", "node-v20.0.0"], "18.7-r2")).toBeUndefined();
});

it("accepts a release that needs no more and ships no less", () => {
  const published = artifactTargets.map(target => manifest(target));
  expect(compatibilityBreaks(published, published)).toEqual([]);
  const improved = artifactTargets.map(target =>
    manifest(target, { extensions: ["pg_cron", "vector", "postgis"] })
  );
  expect(compatibilityBreaks(published, improved)).toEqual([]);
  // A target that is new in this release has nothing to stay compatible with.
  expect(compatibilityBreaks(published.slice(1), published)).toEqual([]);
});

it.each([
  [
    "linux-x64-glibc",
    "glibc",
    "GLIBC_2.34 or newer",
    "GLIBC_2.9 or newer",
    "glibc rose from 2.9 to 2.34",
  ],
  [
    "linux-x64-musl",
    "musl",
    "1.2.10 (tested baseline)",
    "1.2.6 (tested baseline)",
    "the tested musl baseline rose from 1.2.6 to 1.2.10",
  ],
  [
    "macos-arm64",
    "/usr/lib/libSystem.B.dylib",
    "macOS 26.0 or newer",
    "macOS 15.0 or newer",
    "macOS rose from 15.0 to 26.0",
  ],
] as const)("refuses a raised host minimum on %s", (target, name, higher, lower, message) => {
  const needs = (requirement: string, library: string = name): [ReturnType<typeof manifest>] => [
    manifest(target, { libraries: [{ name: library, requirement }] }),
  ];
  const high = needs(higher);
  const low = needs(lower);
  expect(compatibilityBreaks(low, high)).toEqual([`${target}: ${message}`]);
  expect(compatibilityBreaks(high, low)).toEqual([]);
  // A review may write a library's name in any case.
  expect(compatibilityBreaks(low, needs(higher, name.toUpperCase()))).toHaveLength(1);
  expect(compatibilityBreaks(needs(lower, name.toUpperCase()), high)).toHaveLength(1);
  // Without its requirement, nothing could be compared.
  expect(() => compatibilityBreaks(low, needs(higher, "another library"))).toThrow(
    `no requirement for ${name}`,
  );
  expect(() => compatibilityBreaks(low, needs("something new"))).toThrow(
    "unknown form: something new",
  );
});

it("refuses a further Windows system DLL, whatever the case of its name", () => {
  const dlls = (...names: string[]) => [
    manifest("windows-x64", { libraries: names.map(name => ({ name, requirement: "Windows" })) }),
  ];
  const published = dlls("KERNEL32.dll", "ws2_32.dll");
  expect(compatibilityBreaks(published, dlls("kernel32.dll"))).toEqual([]);
  expect(compatibilityBreaks(published, dlls("kernel32.dll", "WS2_32.dll", "bcrypt.dll"))).toEqual([
    "windows-x64: needs the further system DLL bcrypt.dll",
  ]);
});

it("refuses a missing extension or target", () => {
  const published = [manifest("windows-x64"), manifest("macos-arm64")];
  expect(compatibilityBreaks(published, [manifest("windows-x64", { extensions: ["vector"] })]))
    .toEqual([
      "windows-x64: the extension pg_cron is missing",
      "macos-arm64: no archive for this target any more",
    ]);
});

it("takes the build's own measurements while the host review is pending", () => {
  const measured = (target: ArtifactTarget, component: string, version: string): Archive => ({
    ...manifest(target),
    hostRequirements: null,
    hostEvidence: [{ component, version, evidence: "fixture" }],
  });
  for (
    const [target, component, version, message] of [
      [
        "linux-x64-glibc",
        hostMeasurementEvidence["linux-x64-glibc"],
        "GLIBC_2.39",
        "glibc rose from 2.35 to 2.39",
      ],
      [
        "linux-arm64-musl",
        hostMeasurementEvidence["linux-arm64-musl"],
        "1.2.7",
        "the tested musl baseline rose from 1.2.6 to 1.2.7",
      ],
      ["macos-arm64", macOSMinimumEvidence, "16.0", "macOS rose from 15.0 to 16.0"],
      [
        "windows-x64",
        hostMeasurementEvidence["windows-x64"],
        "ucrtbase.dll, bcrypt.dll",
        "needs the further system DLL bcrypt.dll",
      ],
    ] as const
  ) {
    const archive = measured(target, component, version);
    // Guards the fixture: without a measurement, the check would have nothing to find.
    expect(measuredHostRequirements(archive).length).toBeGreaterThan(0);
    expect(compatibilityBreaks([manifest(target)], [archive])).toContain(`${target}: ${message}`);
  }
});
