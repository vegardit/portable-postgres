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
import { checkName, installConfig, startConfig } from "../src/options.ts";
import { startPostgres } from "../src/start.ts";

test("applies the defaults", () => {
  const config = startConfig({ installation: "installation" });
  assert.equal(config.installation, "installation");
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, undefined);
  assert.equal(config.user, "postgres");
  assert.match(config.password, /^[\w-]{43}$/);
  assert.notEqual(startConfig({ installation: "installation" }).password, config.password);
  assert.equal(config.database, "postgres");
  assert.deepEqual(config.preload, []);
  assert.deepEqual(config.settings, []);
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
  assert.equal(startConfig({ installation: { root: "/opt/pg" } }).installation, "/opt/pg");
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

test("keeps the order of preload and settings, and the settings' names in lowercase", () => {
  const config = startConfig({
    installation: "i",
    preload: ["pg_cron", "timescaledb"],
    settings: {
      Work_Mem: "64MB",
      "Custom.Value": 'a\'b\\c %& "d" é',
      search_path: "",
      max_connections: 20,
      jit: false,
      "timescaledb.max_background_workers": 4,
      // The value that the restricted settings allow, in each spelling that the wrapper accepts.
      password_encryption: "SCRAM-SHA-256",
      log_destination: " stderr ,STDERR",
      log_error_verbosity: "Verbose",
      log_min_messages: "warning",
      // TLS needs no exception: the wrapper's own clients connect without it.
      ssl: true,
      ssl_cert_file: "/certificates/server.crt",
    },
  });
  assert.deepEqual(config.preload, ["pg_cron", "timescaledb"]);
  assert.deepEqual(config.settings, [
    ["work_mem", "64MB"],
    ["custom.value", 'a\'b\\c %& "d" é'],
    ["search_path", ""],
    ["max_connections", 20],
    ["jit", false],
    ["timescaledb.max_background_workers", 4],
    ["password_encryption", "SCRAM-SHA-256"],
    ["log_destination", " stderr ,STDERR"],
    ["log_error_verbosity", "Verbose"],
    ["log_min_messages", "warning"],
    ["ssl", true],
    ["ssl_cert_file", "/certificates/server.crt"],
  ]);
});

test("refuses the settings that the wrapper relies on or that an option sets, in any letter case", () => {
  const names = [
    "listen_addresses",
    "port",
    "unix_socket_directories",
    "unix_socket_permissions",
    "hba_file",
    "ident_file",
    "data_directory",
    "config_file",
    "external_pid_file",
    "shared_preload_libraries",
    "fsync",
    "timescaledb.telemetry_level",
    "logging_collector",
    "include",
    "include_dir",
    "include_if_exists",
  ];
  for (const name of names) {
    for (const spelling of [name, name.toUpperCase(), name[0]?.toUpperCase() + name.slice(1)]) {
      assert.throws(
        () => startConfig({ installation: "i", settings: { [spelling]: "off" } }),
        (error: unknown) => {
          assert.ok(error instanceof TypeError, spelling);
          assert.match(error.message, new RegExp(`^Setting "${spelling}" is refused: `), spelling);
          return true;
        },
      );
    }
  }
  const restricted: Array<[string, unknown, RegExp]> = [
    ["password_encryption", "md5", /must be scram-sha-256/],
    // PostgreSQL reads no spaces around an enum value.
    ["password_encryption", " scram-sha-256", /must be scram-sha-256/],
    ["password_encryption", true, /must be scram-sha-256/],
    ["Password_Encryption", "MD5", /must be scram-sha-256/],
    ["log_destination", "csvlog", /must be stderr/],
    ["log_destination", "stderr,jsonlog", /must be stderr/],
    ["LOG_DESTINATION", "STDERR,syslog", /must be stderr/],
    ["log_destination", "", /must be stderr/],
    // PostgreSQL would read a quoted list item, but the wrapper does not.
    ["log_destination", '"stderr"', /must be stderr/],
    ["log_destination", 1, /must be stderr/],
    ["log_error_verbosity", "terse", /must be default or verbose/],
    ["Log_Error_Verbosity", "TERSE", /must be default or verbose/],
    ["log_min_messages", "fatal", /must be log or a level below it/],
    ["log_min_messages", "PANIC", /must be log or a level below it/],
  ];
  for (const [name, value, message] of restricted) {
    const label = `${name} = ${JSON.stringify(value)}`;
    assert.throws(() => startConfig({ installation: "i", settings: { [name]: value } }),
      (error: unknown) => {
        assert.ok(error instanceof TypeError, label);
        assert.match(error.message, message, label);
        return true;
      });
  }
});

test("accepts text outside ASCII only where the server keeps UTF-8 as it is", () => {
  const given = { installation: "i", database: "café", settings: { "custom.value": "é" } };
  // PostgreSQL ignores letter case and punctuation in the names of encodings.
  for (const encoding of [undefined, "utf8", "Utf_8", "Unicode", "SQL_ASCII"]) {
    const config = startConfig({ ...given, locale: { encoding, provider: "libc" } });
    assert.equal(config.database, "café", encoding);
    assert.deepEqual(config.settings, [["custom.value", "é"]], encoding);
  }
  const locale = { encoding: "LATIN1", provider: "libc" };
  assert.equal(startConfig({ installation: "i", database: "app", locale }).database, "app");
  assert.throws(() => startConfig({ installation: "i", database: "café", locale }),
    /^TypeError: database must be ASCII with the encoding "LATIN1"/);
  assert.throws(() => startConfig({ ...given, database: "app", locale }),
    /^TypeError: Setting "custom\.value" must be ASCII with the encoding "LATIN1"/);
});

test("checks the names that createDatabase and dropDatabase quote like the start options", () => {
  assert.equal(checkName('da=ta "x" ü', "The database name"), 'da=ta "x" ü');
  assert.throws(() => checkName("x\uD800", "The database name"),
    /The database name must be valid Unicode/);
  assert.throws(() => checkName("x\n", "owner"), /owner must not contain control characters/);
});

test("refuses invalid options", () => {
  const sha256 = "0".repeat(64);
  const cases: Array<[string, unknown, RegExp]> = [
    [
      "an installation and how to install another one",
      { installation: "i", install: {} },
      /Pass either installation or install/,
    ],
    ["install that is no object", { install: "cache" }, /install must be an object/],
    ...([
      ["an unknown word", "npm", /source must be/],
      ["a path", "archive.tar.gz", /source must be/],
      ["no place", { sha256 }, /source must be/],
      ["two places", { archive: "a", url: "https://example.com/a", sha256 }, /option: archive\./],
      ["an unknown name", { archive: "a", sha256, sha512: "" }, /Unknown source option: sha512/],
      // Only a server can announce a size that is worth comparing early.
      ["a size of a file", { archive: "a", sha256, size: 1 }, /Unknown source option: size/],
      ["an empty path", { archive: "", sha256 }, /source\.archive must be a non-empty/],
      ["no digest", { archive: "a" }, /source\.sha256 must be/],
      ["a short digest", { archive: "a", sha256: "0".repeat(63) }, /source\.sha256 must be/],
      ["a prefix", { archive: "a", sha256: "sha256:" + sha256 }, /source\.sha256 must be/],
      [
        "no text as the URL",
        { url: new URL("https://example.com"), sha256 },
        /source\.url must be/,
      ],
      ...[
        "secret",
        "//secret",
        "file:///secret",
        "ftp://example.com/secret",
        "https://secret:99999",
        "https://secret@example.com",
        "https://:secret@example.com",
      ].map((url) =>
        ["the URL " + url, { url, sha256 }, /source\.url must be .* without a login/] as const
      ),
      ...[0, 1.5, -1, "1", 256 * 1024 * 1024 + 1].map((size) =>
        [
          `the size ${size}`,
          { url: "https://example.com", sha256, size },
          /at most 268435456/,
        ] as const
      ),
    ] as const).map(([label, source, message]): [string, unknown, RegExp] => [
      "a source with " + label,
      { install: { source } },
      message,
    ]),
    ["offline as text", { install: { offline: "yes" } }, /offline must be a boolean/],
    [
      "a signal of its own for the installation",
      { install: { signal: AbortSignal.timeout(1000) } },
      /Unknown install option: signal/,
    ],
    ["an empty cache directory", { install: { cacheDirectory: "" } }, /cacheDirectory must be/],
    ["a time limit of 0", { install: { timeout: 0 } }, /timeout must be a positive number/],
    ["preload as text", { installation: "i", preload: "pg_cron" }, /preload must be an array/],
    [
      "a library that needs no preload",
      { installation: "i", preload: ["vector"] },
      /preload must name only "timescaledb", "pg_textsearch", "pg_cron", "pg_stat_statements"/,
    ],
    [
      "a library in other letter case",
      { installation: "i", preload: ["PG_CRON"] },
      /preload must name only/,
    ],
    [
      "an undefined entry in preload",
      { installation: "i", preload: ["pg_cron", undefined] },
      /preload must name only/,
    ],
    [
      "a library named twice",
      { installation: "i", preload: ["pg_cron", "timescaledb", "pg_cron"] },
      /preload names "pg_cron" twice/,
    ],
    [
      "settings that are no object",
      { installation: "i", settings: [] },
      /settings must be an object/,
    ],
    [
      "two setting names that differ only in letter case",
      { installation: "i", settings: { work_mem: "1MB", WORK_MEM: "2MB" } },
      /Setting "WORK_MEM" and "work_mem" name the same setting/,
    ],
    ...[
      "",
      "1abc",
      "a-b",
      "a.b.c",
      "a b",
      "work_mem ",
      "äbc",
      "wor\u212A_mem",
      "a$b",
      ".a",
      "a.",
      "x = 'y'\nport",
    ]
      .map(
        (name): [string, unknown, RegExp] => [
          "the setting name " + JSON.stringify(name),
          { installation: "i", settings: { [name]: "1" } },
          /is no setting name/,
        ],
      ),
    ...["a\nb", "a\rb", "a\0b", "\u0085"].map((value): [string, unknown, RegExp] => [
      "a control character in a setting's value: " + JSON.stringify(value),
      { installation: "i", settings: { application_name: value } },
      /Setting "application_name" must not contain control characters/,
    ]),
    [
      "an unpaired surrogate in a setting's value",
      { installation: "i", settings: { application_name: "a\uD800" } },
      /Setting "application_name" must be valid Unicode/,
    ],
    ...[Number.NaN, Number.POSITIVE_INFINITY, null, undefined, 1n, ["a"], { a: 1 }].map(
      (value): [string, unknown, RegExp] => [
        "the setting value " + String(value),
        { installation: "i", settings: { work_mem: value } },
        /Setting "work_mem" must be a string, a finite number or a boolean/,
      ],
    ),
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
      // A URL can hold a password, which must not reach a log.
      assert.doesNotMatch(error.message, /secret/, label);
      return true;
    });
  }
});

test("takes the sources of an installation", () => {
  const source = (value: unknown): unknown => installConfig({ source: value }).source;
  assert.equal(source(undefined), "package");
  assert.equal(source("package"), "package");
  assert.equal(source("download"), "download");
  const upper = "AB".repeat(32);
  const sha256 = upper.toLowerCase();
  // Resolved now, because the caller can change its working directory before the archive is read.
  assert.deepEqual(source({ archive: "archive.zip", sha256: upper }), {
    from: resolve("archive.zip"),
    sha256,
    size: undefined,
  });
  for (const url of ["https://example.com/a?b=c", "http://localhost:8080/a"]) {
    assert.deepEqual(source({ url, sha256 }), { from: new URL(url), sha256, size: undefined });
  }
  const largest = 256 * 1024 * 1024;
  assert.deepEqual(source({ url: "https://example.com/a", sha256, size: largest }), {
    from: new URL("https://example.com/a"),
    sha256,
    size: largest,
  });
});

test("reads the install options from the getters of a class, for an installation and for a start", () => {
  const expected = {
    source: "download",
    offline: true,
    cacheDirectory: "cache",
    timeout: 1234,
  };
  class Configuration {
    get source(): string {
      return expected.source;
    }
    get offline(): boolean {
      return expected.offline;
    }
    get cacheDirectory(): string {
      return expected.cacheDirectory;
    }
    get timeout(): number {
      return expected.timeout;
    }
  }
  assert.deepEqual(installConfig(new Configuration()), { ...expected, signal: undefined });
  assert.deepEqual(startConfig({ install: new Configuration() }).installation, expected);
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
    // An abort while the installation fails to open still rejects with the abort's reason. For root the start ends
    // before it opens anything.
    if (process.getuid?.() !== 0) {
      const late = new AbortController();
      const starting = startPostgres({
        installation: "unused",
        directory: parent,
        signal: late.signal,
      });
      late.abort(new Error("stopped while opening"));
      await assert.rejects(starting, /stopped while opening/);
    }
    assert.deepEqual(await readdir(parent), []);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
