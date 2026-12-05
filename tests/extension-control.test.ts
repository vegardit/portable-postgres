/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks how the release validation reads control files and finds the scripts that install a version. */
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { hasInstallPath, readControlDefault } from "../binaries/artifact/extension-control.ts";

it("reads a chunked control file without retaining a long line", async () => {
  const block = Buffer.alloc(64 * 1024, 97);
  function* chunks(): Generator<Buffer> {
    // Both an oversized assignment and a long comment may precede the effective value.
    for (const prefix of ["default_version = '", "#"]) {
      yield Buffer.from(prefix);
      for (let index = 0; index < 32; index++) yield block;
      yield Buffer.from(prefix === "#" ? "\n" : "'\r\n");
    }
    // An octal escape, doubled quote and quoted comment marker across single-byte chunks, with no final LF.
    for (const byte of Buffer.from("Include_Dir 'settings'\ndefault_version = 'a''#\\061' # EOF")) {
      yield Buffer.from([byte]);
    }
  }
  await expect(readControlDefault(Readable.from(chunks()), 4)).resolves.toEqual({
    version: "a'#1",
  });
  const signedNumber = Readable.from([Buffer.from("default_version = '1.0'\ndefault_version+1.6")]);
  await expect(readControlDefault(signedNumber, 4)).resolves.toEqual({ version: "+1.6" });
});

it("finds a version installed through upgrade scripts, as pg_cron's is", () => {
  const prefix = "share/extension/pgmq--";
  const installs = (scripts: string[], version = "1.0") =>
    hasInstallPath(scripts.map(script => `${prefix}${script}.sql`), prefix, version);
  expect(installs(["0.8", "0.8--0.9", "0.9--1.0"])).toBe(true);
  expect(installs(["0.9--1.0", "0.8--0.9", "0.8"])).toBe(true);
  expect(installs(["0.8", "0.9--1.0"])).toBe(false);
  expect(installs(["0.9--1.0"])).toBe(false);
  expect(installs(["0.9--1.0"], "0.9--1.0")).toBe(false);
});

it.each(["", "1-", "-1", "1/0", "1\\0"])(
  "has no install path for %j, a version name that PostgreSQL refuses",
  version => {
    // PostgreSQL refuses these names before it looks for a script, even when the script exists.
    expect(
      hasInstallPath([`share/extension/pgmq--${version}.sql`], "share/extension/pgmq--", version),
    )
      .toBe(false);
  },
);
