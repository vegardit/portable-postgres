/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Checks `openInstallation` and the manifest rules on synthetic installations, and on a real extracted release
 * archive when `PORTABLE_POSTGRES_TEST_INSTALLATION` names one.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFile,
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { requiredExtensions } from "../src/compatibility.ts";
import { InstallError } from "../src/errors.ts";
// The tests run the source. import.test.ts loads the built package by its name, and the source reads no file
// relative to itself at run time, so the shipped code behaves the same.
import {
  checkManifest,
  openInstallation,
  type OpenInstallationOptions,
} from "../src/installation.ts";
import { createFixture, type Fixture } from "./fixtures.ts";
import pinnedRelease from "./native-release.json" with { type: "json" };

/** A file entry for a manifest; the hash only has to be well-formed for checks that read no file. */
const fileEntry = (path: string, content = ""): Record<string, unknown> => ({
  path,
  kind: "file",
  sha256: createHash("sha256").update(content).digest("hex"),
  executable: false,
});

/** Returns a copy of the manifest with more `files` entries, in the required order. */
function withFiles(
  manifest: Fixture["manifest"],
  entries: Array<Record<string, unknown>>,
): Fixture["manifest"] {
  const copy = structuredClone(manifest);
  copy.files.push(...entries);
  copy.files.sort((left, right) => String(left["path"]) < String(right["path"]) ? -1 : 1);
  return copy;
}

const posix = process.platform !== "win32";
// The owner of a file with mode 000 cannot read it, but root can.
const unprivileged = posix && process.getuid?.() !== 0;

/** Expects `openInstallation` to reject with an `InstallError` listing a problem that matches `pattern`. */
async function expectProblem(
  root: string,
  pattern: RegExp,
  verify?: "manifest" | "files",
): Promise<void> {
  await assert.rejects(openInstallation(root, { verify }), (error: unknown) => {
    assert.ok(error instanceof InstallError, String(error));
    assert.ok(
      error.problems.some(problem => pattern.test(problem)),
      `no problem matches ${String(pattern)}: ${JSON.stringify(error.problems)}`,
    );
    return true;
  });
}

describe("a valid installation", () => {
  let fixture: Fixture;
  before(async () => {
    fixture = await createFixture();
  });
  after(async () => {
    await fixture.remove();
  });

  test("opens with both verify modes", async () => {
    for (const verify of ["manifest", "files"] as const) {
      const installation = await openInstallation(fixture.root, { verify });
      assert.equal(installation.target, fixture.target);
      assert.equal(installation.postgresqlVersion, "18.7");
      assert.equal(installation.packagingRevision, 1);
      assert.equal(installation.nativeVersion, "18.7-r1");
      assert.deepEqual(installation.extensions.map(extension => extension.name),
        requiredExtensions);
      const suffix = fixture.target === "windows-x64" ? ".exe" : "";
      assert.equal(installation.executables.psql, join(installation.root, "bin", "psql" + suffix));
      assert.ok(Object.isFrozen(installation) && Object.isFrozen(installation.executables));
    }
  });

  test("accepts a newer packaging revision and an additional extension", async () => {
    const control = "share/extension/postgis.control";
    const sql = "share/extension/postgis--3.6.sql";
    const controlText = "default_version = '3.6'\n";
    const manifest = withFiles(fixture.manifest, [
      fileEntry(control, controlText),
      fileEntry(sql, "s"),
    ]);
    manifest["packagingRevision"] = 7;
    (manifest["extensions"] as unknown[]).push({
      name: "postgis",
      version: "3.6",
      control,
      sql: [sql],
      libraries: [],
    });
    await writeFile(join(fixture.root, control), controlText);
    await writeFile(join(fixture.root, sql), "s");
    await fixture.writeManifest(manifest);
    try {
      const installation = await openInstallation(fixture.root, { verify: "files" });
      assert.equal(installation.nativeVersion, "18.7-r7");
      assert.equal(installation.extensions.find(extension => extension.name === "postgis")?.version,
        "3.6");
    } finally {
      await fixture.writeManifest(fixture.manifest);
      await rm(join(fixture.root, control));
      await rm(join(fixture.root, sql));
    }
  });

  test("refuses invalid arguments before reading anything", async () => {
    await assert.rejects(openInstallation(""), TypeError);
    await assert.rejects(openInstallation(fixture.root, { verify: "all" as "files" }), TypeError);
    const invalidOptions: unknown[] = ["files", [], { verify: null }];
    for (const invalid of invalidOptions) {
      await assert.rejects(openInstallation("missing", invalid as OpenInstallationOptions),
        TypeError);
    }
  });
});

describe("a damaged or incompatible installation", () => {
  let fixture: Fixture;
  before(async () => {
    fixture = await createFixture();
  });
  after(async () => {
    await fixture.remove();
  });

  /** Writes a changed manifest, runs `check`, and restores the original manifest. */
  async function withManifest(
    change: (manifest: Fixture["manifest"]) => void,
    check: () => Promise<void>,
  ): Promise<void> {
    const manifest = structuredClone(fixture.manifest);
    change(manifest);
    await fixture.writeManifest(manifest);
    try {
      await check();
    } finally {
      await fixture.writeManifest(fixture.manifest);
    }
  }

  test("a missing directory or manifest", async () => {
    await expectProblem(join(fixture.root, "missing"), /cannot read native-artifact\.json/);
    await expectProblem(join(fixture.root, "bin"), /cannot read native-artifact\.json/);
  });

  test("a manifest that is too large or no regular file", async () => {
    const manifest = join(fixture.root, "native-artifact.json");
    await truncate(manifest, 16 * 1024 * 1024 + 1);
    try {
      await expectProblem(fixture.root,
        /cannot read native-artifact\.json: the file is larger than 16 MiB/);
    } finally {
      await fixture.writeManifest(fixture.manifest);
    }
    await rm(manifest);
    await mkdir(manifest);
    try {
      await expectProblem(fixture.root, /cannot read native-artifact\.json: not a regular file/);
    } finally {
      await rm(manifest, { recursive: true });
      await fixture.writeManifest(fixture.manifest);
    }
  });

  test("a linked manifest", { skip: !posix }, async () => {
    const manifest = join(fixture.root, "native-artifact.json");
    const elsewhere = fixture.root + "-manifest";
    await rename(manifest, elsewhere);
    await symlink(elsewhere, manifest);
    try {
      await expectProblem(fixture.root, /cannot read native-artifact\.json: not a regular file/);
    } finally {
      await rm(manifest);
      await rename(elsewhere, manifest);
    }
  });

  test("a manifest that is not JSON", async () => {
    await writeFile(join(fixture.root, "native-artifact.json"), "{");
    try {
      await expectProblem(fixture.root, /not valid JSON/);
    } finally {
      await fixture.writeManifest(fixture.manifest);
    }
  });

  test("another format, format version, target or PostgreSQL major", async () => {
    await withManifest(manifest => {
      manifest["format"] = "something-else";
    }, () => expectProblem(fixture.root, /^format is "something-else"/));
    await withManifest(manifest => {
      manifest["formatVersion"] = 2;
    }, () => expectProblem(fixture.root, /format version 2 is not supported/));
    const otherTarget = fixture.target === "windows-x64" ? "linux-x64-glibc" : "windows-x64";
    await withManifest(manifest => {
      manifest["target"] = otherTarget;
    },
      () =>
        expectProblem(fixture.root,
          new RegExp(`for ${otherTarget}, but this host needs ${fixture.target}`)));
    await withManifest(manifest => {
      manifest["postgresqlVersion"] = "19.1";
    }, () => expectProblem(fixture.root, /PostgreSQL 19\.1 is not supported/));
    await withManifest(manifest => {
      manifest["packagingRevision"] = 0;
    }, () => expectProblem(fixture.root, /invalid packaging revision/));
  });

  test("a manifest field of another type", () => {
    const entry =
      (fields: Record<string, unknown>) => (manifest: Record<string, unknown>): void => {
        (manifest["files"] as unknown[]).push({ path: "share/z", ...fields });
      };
    const cases: Array<[change: (manifest: Record<string, unknown>) => void, problem: string]> = [
      [manifest => (manifest["packagingRevision"] = "1"), `invalid packaging revision "1"`],
      [manifest => (manifest["target"] = 42), "unknown target 42"],
      [manifest => (manifest["target"] = "solaris"), `unknown target "solaris"`],
      [manifest => (manifest["postgresqlVersion"] = 18), "invalid PostgreSQL version 18"],
      [manifest => (manifest["files"] = {}), "files is not a list"],
      [
        manifest => (manifest["files"] as unknown[]).push({ kind: "file" }),
        "a files entry has no path",
      ],
      [entry({ kind: "file", sha256: "x", executable: false }), "invalid SHA-256 for share/z"],
      [
        entry({ kind: "file", sha256: "0".repeat(64), executable: "no" }),
        "invalid executable flag for share/z",
      ],
      [entry({ kind: "symlink" }), "invalid link target for share/z"],
      [entry({ kind: "hardlink" }), `unsupported kind "hardlink" for share/z`],
      [manifest => (manifest["executables"] = []), "executables is not an object"],
      [manifest => (manifest["extensions"] = {}), "extensions is not a list"],
      [
        manifest => (manifest["extensions"] as unknown[]).push({ name: "x" }),
        "an extensions entry has no name or version",
      ],
    ];
    for (const [change, problem] of cases) {
      const manifest: Record<string, unknown> = structuredClone(fixture.manifest);
      change(manifest);
      assert.deepEqual(checkManifest(manifest, fixture.target).problems, [problem]);
    }
    assert.deepEqual(checkManifest([], fixture.target).problems, [
      "the manifest is not a JSON object",
    ]);
  });

  test("a missing extension or program entry", async () => {
    await withManifest(manifest => {
      manifest["extensions"] = (manifest["extensions"] as Array<{ name: string }>).filter(
        extension => extension.name !== "pgmq",
      );
    }, () => expectProblem(fixture.root, /required extensions are missing: pgmq/));
    await withManifest(manifest => {
      (manifest["extensions"] as unknown[]).push({ name: "pgmq", version: "1.0" });
    }, () => expectProblem(fixture.root, /^extension pgmq is listed twice$/));
    await withManifest(manifest => {
      (manifest["executables"] as Record<string, string>)["psql"] = "bin/../bin/psql";
    }, () => expectProblem(fixture.root, /executable psql is/));
    await withManifest(manifest => {
      manifest.files = manifest.files.filter(entry =>
        !(entry["path"] as string).startsWith("bin/initdb")
      );
    }, () => expectProblem(fixture.root, /executable bin\/initdb(\.exe)? is not listed as a file/));
  });

  test("a program that is not listed as executable", { skip: !posix }, async () => {
    await withManifest(manifest => {
      for (const entry of manifest.files) {
        if (entry["path"] === "bin/psql") entry["executable"] = false;
      }
    }, async () => {
      // Both modes refuse it; the full check alone would otherwise skip the permission of this file.
      await expectProblem(fixture.root, /executable bin\/psql is not listed as executable/);
      await expectProblem(fixture.root, /executable bin\/psql is not listed as executable/,
        "files");
    });
  });

  test("unsafe, unsorted or colliding paths and links in the manifest", async () => {
    await withManifest(manifest => {
      manifest.files.push({
        path: "../outside",
        kind: "file",
        sha256: "0".repeat(64),
        executable: false,
      });
    }, () => expectProblem(fixture.root, /unsafe segment in path: \.\.\/outside/));
    await withManifest(manifest => {
      manifest.files.reverse();
    }, () => expectProblem(fixture.root, /files is not sorted/));
    await withManifest(manifest => {
      const psql = fixture.target === "windows-x64" ? "bin/PSQL.EXE" : "bin/PSQL";
      manifest.files.unshift({
        path: psql,
        kind: "file",
        sha256: "0".repeat(64),
        executable: false,
      });
    }, () => expectProblem(fixture.root, /paths collide when case is ignored/));
  });

  test("directory names that collide when case is ignored", () => {
    const problems = (paths: string[]): string =>
      checkManifest(withFiles(fixture.manifest, paths.map(path => fileEntry(path))), fixture.target)
        .problems.join("\n");
    assert.equal(problems(["share/a/one", "share/a/two"]), "");
    assert.match(problems(["share/A/one", "share/a/two"]),
      /paths collide when case is ignored: share\/a\/two/);
    // A file and a directory cannot share a name either.
    assert.match(problems(["share/Dir", "share/dir/file"]),
      /paths collide when case is ignored: share\/dir\/file/);
    assert.match(problems(["share/dir/file", "share/dir/file/below"]),
      /paths collide when case is ignored/);
  });

  test("links that leave the tree, chain, or appear on Windows", () => {
    const base = fixture.manifest;
    const linkCheck = (
      target: string,
      extra: Array<Record<string, unknown>> = [],
    ): readonly string[] => {
      const manifest = structuredClone(base);
      manifest["target"] = "linux-x64-glibc";
      manifest["executables"] = {
        postgres: "bin/postgres",
        initdb: "bin/initdb",
        pg_ctl: "bin/pg_ctl",
        psql: "bin/psql",
      };
      manifest.files = [
        ...["initdb", "pg_ctl", "postgres", "psql"].map(name => ({
          path: `bin/${name}`,
          kind: "file",
          sha256: "0".repeat(64),
          executable: true,
        })),
        ...extra,
        { path: "lib/link", kind: "symlink", target },
        { path: "lib/real.so", kind: "file", sha256: "0".repeat(64), executable: false },
      ].sort((left, right) => String(left["path"]) < String(right["path"]) ? -1 : 1);
      return checkManifest(manifest, "linux-x64-glibc").problems;
    };
    assert.deepEqual(linkCheck("real.so"), []);
    for (const target of ["/etc/passwd", "../../etc/passwd", "../bin", "missing.so", "..\\x"]) {
      assert.match(linkCheck(target).join("\n"), /does not point to a file of the installation/,
        target);
    }
    assert.match(
      linkCheck("other", [{ path: "lib/other", kind: "symlink", target: "real.so" }]).join("\n"),
      /link lib\/link does not point to a file/,
    );
    const windows = structuredClone(base);
    windows["target"] = "windows-x64";
    windows.files.push({ path: "share/zlink", kind: "symlink", target: "x" });
    assert.match(checkManifest(windows, "windows-x64").problems.join("\n"),
      /symbolic link in a Windows installation/);
  });

  test("a missing or non-executable program", async () => {
    const suffix = fixture.target === "windows-x64" ? ".exe" : "";
    const psql = join(fixture.root, "bin", "psql" + suffix);
    const content = await readFile(psql);
    await rm(psql);
    try {
      await expectProblem(fixture.root, /bin\/psql(\.exe)?: ENOENT/);
      await mkdir(psql);
      await expectProblem(fixture.root, /^bin\/psql(\.exe)? is not a regular file$/);
      await rm(psql, { recursive: true });
    } finally {
      await writeFile(psql, content, { mode: 0o755 });
    }
    const bin = join(fixture.root, "bin");
    const elsewhere = fixture.root + "-bin";
    await rename(bin, elsewhere);
    try {
      await expectProblem(fixture.root, /^bin: ENOENT/);
    } finally {
      await rename(elsewhere, bin);
    }
    if (fixture.target !== "windows-x64") {
      await chmod(psql, 0o644);
      try {
        await assert.rejects(openInstallation(fixture.root), (error: unknown) => {
          assert.ok(error instanceof InstallError, String(error));
          assert.deepEqual(error.problems, ["bin/psql cannot be run by this process"]);
          assert.equal((error.cause as { code?: string }).code, "EACCES");
          return true;
        });
      } finally {
        await chmod(psql, 0o755);
      }
    }
  });

  test("a linked program directory", async () => {
    // A junction needs no privilege on Windows; elsewhere the type is ignored.
    const bin = join(fixture.root, "bin");
    const elsewhere = fixture.root + "-bin";
    await rename(bin, elsewhere);
    await symlink(elsewhere, bin, "junction");
    try {
      await expectProblem(fixture.root, /^bin is not a real directory$/);
      await expectProblem(fixture.root, /unexpected file bin/, "files");
    } finally {
      await rm(bin);
      await rename(elsewhere, bin);
    }
  });

  test("files that differ from the manifest", async () => {
    const library = join(fixture.root, "lib", "libpq.so.5.18");
    await appendFile(library, "changed");
    try {
      // The default check reads only the programs; the full check hashes every file.
      await openInstallation(fixture.root);
      await expectProblem(fixture.root, /lib\/libpq\.so\.5\.18 has another SHA-256 than listed/,
        "files");
    } finally {
      await writeFile(library, "library\n");
    }

    const extra = join(fixture.root, "bin", "planted.dll");
    await writeFile(extra, "planted");
    try {
      await expectProblem(fixture.root, /unexpected file bin\/planted\.dll/, "files");
    } finally {
      await rm(extra);
    }

    const directory = join(fixture.root, "share", "planted");
    await mkdir(directory);
    try {
      await expectProblem(fixture.root, /unexpected directory share\/planted/, "files");
    } finally {
      await rm(directory, { recursive: true });
    }

    const control = join(fixture.root, "share", "extension", "vector.control");
    const controlContent = await readFile(control);
    await rm(control);
    try {
      await expectProblem(fixture.root, /share\/extension\/vector\.control is missing/, "files");
    } finally {
      await writeFile(control, controlContent);
    }
  });

  test("a link with another target, or a link where a file belongs", {
    skip: process.platform === "win32",
  }, async () => {
    const link = join(fixture.root, "lib", "libpq.so.5");
    await rm(link);
    await symlink("../bin/psql", link);
    try {
      await expectProblem(fixture.root, /lib\/libpq\.so\.5 points elsewhere than listed/, "files");
    } finally {
      await rm(link);
      await symlink("libpq.so.5.18", link);
    }
    const library = join(fixture.root, "lib", "libpq.so.5.18");
    await rm(library);
    await symlink("../share/extension/vector.control", library);
    try {
      await expectProblem(fixture.root, /lib\/libpq\.so\.5\.18 is not a regular file/, "files");
    } finally {
      await rm(library);
      await writeFile(library, "library\n", { mode: 0o644 });
    }
  });

  test("a link that resolves nowhere although its target text names a listed file", {
    skip: !posix,
  }, async () => {
    // As text, `missing/../libpq.so.5.18` is the library; on disk, `lib/missing` does not exist.
    const target = "missing/../libpq.so.5.18";
    const link = join(fixture.root, "lib", "libpq.so.5");
    await rm(link);
    await symlink(target, link);
    try {
      await withManifest(manifest => {
        for (const entry of manifest.files) {
          if (entry["path"] === "lib/libpq.so.5") entry["target"] = target;
        }
      },
        () =>
          expectProblem(fixture.root, /lib\/libpq\.so\.5 does not resolve to lib\/libpq\.so\.5\.18/,
            "files"));
    } finally {
      await rm(link);
      await symlink("libpq.so.5.18", link);
    }
  });

  test("an executable permission that differs from the manifest", { skip: !posix }, async () => {
    const library = join(fixture.root, "lib", "libpq.so.5.18");
    // As in the manifest, any one execute bit makes a file executable.
    for (const mode of [0o755, 0o744, 0o654, 0o645]) {
      await chmod(library, mode);
      try {
        await expectProblem(fixture.root,
          /^lib\/libpq\.so\.5\.18 has another executable permission than listed$/, "files");
      } finally {
        await chmod(library, 0o644);
      }
    }
    // Executable for others, as listed, but not for its owner, who runs it.
    const psql = join(fixture.root, "bin", "psql");
    await chmod(psql, 0o655);
    try {
      await expectProblem(fixture.root, /^bin\/psql is not executable by its owner$/, "files");
    } finally {
      await chmod(psql, 0o755);
    }
    // Release validation asks for the owner's execute bit only under bin/, where the programs are.
    await chmod(library, 0o655);
    try {
      await withManifest(manifest => {
        for (const entry of manifest.files) {
          if (entry["path"] === "lib/libpq.so.5.18") entry["executable"] = true;
        }
      }, async () => {
        await openInstallation(fixture.root, { verify: "files" });
      });
    } finally {
      await chmod(library, 0o644);
    }
  });

  test("an unreadable file or directory", { skip: !unprivileged }, async () => {
    // Only the full check reads every file and directory.
    const cases: Array<
      [path: string, mode: number, problem: RegExp, verify: "manifest" | "files"]
    > = [
      [
        join(fixture.root, "lib", "libpq.so.5.18"),
        0o644,
        /^lib\/libpq\.so\.5\.18: EACCES/,
        "files",
      ],
      [join(fixture.root, "share", "extension"), 0o755, /^share\/extension: EACCES/, "files"],
    ];
    for (const [path, mode, problem, verify] of cases) {
      await chmod(path, 0o000);
      try {
        await assert.rejects(openInstallation(fixture.root, { verify }), (error: unknown) => {
          // The file system error stays available, but callers get the documented error class.
          assert.ok(error instanceof InstallError, String(error));
          assert.ok(error.problems.some(text => problem.test(text)),
            JSON.stringify(error.problems));
          assert.equal((error.cause as { code?: string }).code, "EACCES");
          return true;
        });
      } finally {
        await chmod(path, mode);
      }
    }
  });
});

const realInstallation = process.env["PORTABLE_POSTGRES_TEST_INSTALLATION"];

describe("a real extracted release archive", { skip: realInstallation === undefined }, () => {
  test("passes the full check", async () => {
    const installation = await openInstallation(realInstallation ?? "", { verify: "files" });
    assert.equal(installation.postgresqlVersion.split(".")[0], "18");
    for (const name of requiredExtensions) {
      assert.ok(installation.extensions.some(extension => extension.name === name), name);
    }
    // The pinned release has exactly the required extensions. A name missing from the list would weaken the
    // check above without failing it.
    if (installation.nativeVersion === pinnedRelease.version) {
      assert.deepEqual(installation.extensions.map(extension => extension.name).sort(),
        [...requiredExtensions].sort());
    }
  });
});
