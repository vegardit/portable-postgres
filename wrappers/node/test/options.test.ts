/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks the start options: their defaults, and that every invalid option is refused before anything is created. */
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { checkName, startConfig } from "../src/options.ts";
import { startPostgres } from "../src/start.ts";

test("applies the defaults", () => {
  const config = startConfig({ installation: "installation" });
  assert.equal(config.installationRoot, "installation");
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, undefined);
  assert.equal(config.user, "postgres");
  assert.match(config.password, /^[\w-]{43}$/);
  assert.notEqual(startConfig({ installation: "installation" }).password, config.password);
  assert.equal(config.database, "postgres");
  assert.equal(config.durability, "disposable");
  assert.deepEqual(config.locale, {
    encoding: "utf8",
    locale: "C",
    provider: "builtin",
    builtinLocale: "C.UTF-8",
    icuLocale: undefined,
  });
  assert.equal(config.directory, resolve(tmpdir()));
  assert.equal(config.keepDirectory, false);
  assert.deepEqual(config.timeouts, {
    initdb: 60_000,
    startup: 30_000,
    bootstrap: 10_000,
    stop: 10_000,
  });
});

test("takes the root of an installation object, and the provider's own locale", () => {
  assert.equal(startConfig({ installation: { root: "/opt/pg" } }).installationRoot, "/opt/pg");
  assert.deepEqual(
    startConfig({ installation: "i", locale: { provider: "icu", icuLocale: "und" } }).locale,
    { encoding: "utf8", locale: "C", provider: "icu", builtinLocale: undefined, icuLocale: "und" },
  );
  assert.equal(
    startConfig({ installation: "i", locale: { provider: "libc" } }).locale.builtinLocale,
    undefined,
  );
});

test("accepts names of 63 bytes and refuses longer ones, which PostgreSQL would cut", () => {
  // The limit counts bytes in UTF-8, not characters.
  assert.equal(startConfig({ installation: "i", database: "é".repeat(31) + "x" }).database.length,
    32);
  if (process.platform === "win32") {
    // PostgreSQL's programs receive the user in the ANSI code page, and initdb fails with any byte outside ASCII.
    assert.throws(() => startConfig({ installation: "i", user: "é" }),
      /user must be ASCII on Windows/);
  } else {
    assert.equal(startConfig({ installation: "i", user: "é".repeat(31) + "x" }).user.length, 32);
  }
  // PostgreSQL reserves only the lowercase names "none" and "public", and initdb replaces only uppercase keywords.
  assert.equal(startConfig({ installation: "i", user: "None" }).user, "None");
  assert.equal(startConfig({ installation: "i", user: "encoding" }).user, "encoding");
  assert.throws(() => startConfig({ installation: "i", database: "é".repeat(32) }),
    /at most 63 bytes/);
});

test("checks the names that createDatabase and dropDatabase quote like the start options", () => {
  assert.equal(checkName('da=ta "x" ü', "The database name"), 'da=ta "x" ü');
  assert.throws(() => checkName("x\uD800", "The database name"),
    /The database name must be valid Unicode/);
  assert.throws(() => checkName("x\n", "owner"), /owner must not contain control characters/);
});

test("refuses invalid options", () => {
  const cases: Array<[string, unknown, RegExp]> = [
    ["no installation", {}, /Pass installation/],
    [
      "an option of a later version",
      { installation: "i", settings: {} },
      /Unknown start option: settings/,
    ],
    ["a misspelled option", { installation: "i", databse: "x" }, /Unknown start option: databse/],
    ["options that are no object", "postgres", /must be an object/],
    [
      "a line break in the password",
      { installation: "i", password: "a\nb" },
      /password must not contain/,
    ],
    [
      "a control character in the user",
      { installation: "i", user: "a\u0007" },
      /user must not contain/,
    ],
    ...['a"b', "a$b", "a'b", "a\\b"].map((user): [string, unknown, RegExp] => [
      "a user name that initdb cannot create: " + user,
      { installation: "i", user },
      /user must not contain ", \$, ' or \\/,
    ]),
    ...["none", "public"].map((user): [string, unknown, RegExp] => [
      "a user name that PostgreSQL reserves: " + user,
      { installation: "i", user },
      /user must not be "none" or "public"/,
    ]),
    ...[["ENCODING", "ENCODING"], ["xDATLOCALEx", "DATLOCALE"], ["my_LC_CTYPE", "LC_CTYPE"]].map(
      ([user = "", keyword = ""]): [string, unknown, RegExp] => [
        "a user name with a keyword that initdb replaces: " + user,
        { installation: "i", user },
        new RegExp(`user must not contain ${keyword}: initdb replaces it`),
      ],
    ),
    // PostgreSQL stores a password of these forms as a hash, so nobody could log in with it.
    ...["md5" + "0123456789abcdef".repeat(2), "SCRAM-SHA-256$4096:c2FsdA==$a:b"].map(
      (password): [string, unknown, RegExp] => [
        "a password that PostgreSQL reads as a stored hash: " + password,
        { installation: "i", password },
        /password must not look like a hash/,
      ],
    ),
    ["a NUL in the database", { installation: "i", database: "a\0" }, /database must not contain/],
    // UTF-8 encoding turns an unpaired surrogate into U+FFFD, which would name another database.
    ...([
      ["user", { user: "a\uD800" }],
      ["password", { password: "p\uDC00" }],
      ["database", { database: "d\uD800x" }],
    ] as const).map(([label, option]): [string, unknown, RegExp] => [
      "an unpaired surrogate in the " + label,
      { installation: "i", ...option },
      new RegExp(`${label} must be valid Unicode`),
    ]),
    [
      "a control character in the directory",
      { installation: "i", directory: "/tmp/\u001B" },
      /directory/,
    ],
    ["an empty user", { installation: "i", user: "" }, /user must be a non-empty string/],
    ["another host", { installation: "i", host: "0.0.0.0" }, /host must be one of/],
    ["port 0", { installation: "i", port: 0 }, /port must be an integer/],
    ["a port above 65535", { installation: "i", port: 65_536 }, /port must be an integer/],
    ["a port as text", { installation: "i", port: "5432" }, /port must be an integer/],
    ["another durability", { installation: "i", durability: "safe" }, /durability must be one of/],
    [
      "the ICU provider without a locale",
      { installation: "i", locale: { provider: "icu" } },
      /needs locale\.icuLocale/,
    ],
    [
      "an ICU locale for the builtin provider",
      { installation: "i", locale: { icuLocale: "und" } },
      /icuLocale needs/,
    ],
    ["a builtin locale for libc", {
      installation: "i",
      locale: { provider: "libc", builtinLocale: "C.UTF-8" },
    }, /builtinLocale needs/],
    [
      "an unknown locale option",
      { installation: "i", locale: { collation: "C" } },
      /Unknown locale option/,
    ],
    [
      "a control character in the encoding",
      { installation: "i", locale: { encoding: "utf8\n" } },
      /encoding/,
    ],
    [
      "a zero timeout",
      { installation: "i", timeouts: { startup: 0 } },
      /timeouts\.startup must be a positive number/,
    ],
    [
      "a timeout beyond the longest timer of Node.js, which would fire after 1 ms",
      { installation: "i", timeouts: { stop: 2 ** 31 } },
      /timeouts\.stop must be a positive number of milliseconds, at most 2147483647/,
    ],
    [
      "a timeout that is no number",
      { installation: "i", timeouts: { stop: "1" } },
      /timeouts\.stop/,
    ],
    [
      "an unknown timeout",
      { installation: "i", timeouts: { shutdown: 1 } },
      /Unknown timeout: shutdown/,
    ],
    [
      "a signal that is no AbortSignal",
      { installation: "i", signal: {} },
      /signal must be an AbortSignal/,
    ],
    [
      "onLog that is no function",
      { installation: "i", onLog: "console" },
      /onLog must be a function/,
    ],
    [
      "keepDirectory as text",
      { installation: "i", keepDirectory: "yes" },
      /keepDirectory must be a boolean/,
    ],
  ];
  for (const [label, options, message] of cases) {
    assert.throws(() => startConfig(options), (error: unknown) => {
      assert.ok(error instanceof TypeError, label);
      assert.match(error.message, message, label);
      return true;
    });
  }
});

test("ignores the errors of onLog, also those of an async callback", async () => {
  const unhandled: unknown[] = [];
  const record = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", record);
  try {
    startConfig({ installation: "i", onLog: () => Promise.reject(new Error("async")) })
      .onLog?.("line", "server");
    // A promise of another JavaScript context, such as a test runner's vm context, is no instance of this
    // context's Promise.
    startConfig({
      installation: "i",
      onLog: () => runInNewContext("Promise.reject(new Error('other context'))") as unknown,
    }).onLog?.("line", "server");
    startConfig({
      installation: "i",
      onLog: () => {
        throw new Error("sync");
      },
    }).onLog?.("line", "initdb");
    // Node.js reports an unhandled rejection before it runs the next immediate callback.
    await nextImmediate();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", record);
  }
});

test("startPostgres refuses invalid options before it creates anything", async () => {
  const parent = await mkdtemp(join(tmpdir(), "portable-postgres-options-"));
  try {
    await assert.rejects(
      startPostgres({ installation: "unused", directory: parent, password: "line\nbreak" }),
      TypeError,
    );
    const controller = new AbortController();
    controller.abort(new Error("stopped early"));
    await assert.rejects(
      startPostgres({ installation: "unused", directory: parent, signal: controller.signal }),
      /stopped early/,
    );
    // An abort while the installation fails to open still rejects with the abort's reason.
    const late = new AbortController();
    const starting = startPostgres({
      installation: "unused",
      directory: parent,
      signal: late.signal,
    });
    late.abort(new Error("stopped while opening"));
    await assert.rejects(starting, /stopped while opening/);
    assert.deepEqual(await readdir(parent), []);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
