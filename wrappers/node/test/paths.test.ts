/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks the artifact contract's payload path rules. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadPathProblem } from "../src/paths.ts";

test("accepts payload paths", () => {
  for (const path of [
    "bin/postgres",
    "bin/psql.exe",
    "lib/libpq.so.5",
    "share/extension/vector.control",
    "notices/icu.txt",
  ]) {
    assert.equal(payloadPathProblem(path), undefined, path);
  }
});

test("refuses unsafe paths", () => {
  for (const path of [
    "",
    "/bin/postgres",
    "C:/bin/postgres",
    "bin\\postgres",
    "bin//postgres",
    "bin/./postgres",
    "bin/../../etc/passwd",
    "bin/postgres.",
    "bin/postgres ",
    "bin/postgres:stream",
    "bin/CON",
    "bin/nul.txt",
    "bin/com1",
    "bin/LPT9.dll",
    "bin/CoM¹.txt",
    "lib/LPT²",
    "share/lpt³.rules",
    "bin/post\u0000gres",
    "bin/post\ngres",
    "bin/post\u0085gres",
    "bin/a?b",
    "native-artifact.json",
    "etc/passwd",
    "bin",
    "share/" + "a".repeat(250),
    "share/" + "a/".repeat(15) + "b",
  ]) {
    assert.notEqual(payloadPathProblem(path), undefined, JSON.stringify(path));
  }
});

test("allows paths up to the length and depth limits", () => {
  for (const path of ["share/" + "a".repeat(249), "share/" + "a/".repeat(14) + "b"]) {
    assert.equal(payloadPathProblem(path), undefined, path);
  }
});

test("allows names that only resemble reserved ones", () => {
  for (const path of ["bin/console.dll", "lib/auxiliary.so", "share/com10", "share/nullable.sql"]) {
    assert.equal(payloadPathProblem(path), undefined, path);
  }
});
