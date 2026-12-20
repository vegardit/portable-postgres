/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The options of `startPostgres` and `installPostgres`, and their checks and defaults. Every check runs before anything
 * is created.
 */
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { maxArchiveSize } from "./archive.ts";
import { httpUrl } from "./download.ts";
import type { Installation } from "./installation.ts";
import { hasControlCharacter, isRecord } from "./util.ts";

/** The loopback addresses that the server may listen on. */
export type LoopbackHost = "127.0.0.1" | "::1";

/** The bundled libraries that work only when the server loads them at its start. */
export type PreloadLibrary = "timescaledb" | "pg_textsearch" | "pg_cron" | "pg_stat_statements";

/** A value of `settings`. The wrapper writes every value in single quotes, and booleans as `on` or `off`. */
export type SettingValue = string | number | boolean;

/**
 * Where an installation's archive comes from:
 *
 * - `"package"`: the platform package that the package manager installed with `@vegardit/portable-postgres-binaries`.
 * - `"download"`: the same archive, downloaded from the address that the binaries package names.
 * - `archive`: the path of a release archive. A relative path counts from the working directory at the time of the call.
 * - `url`: the `http:` or `https:` address of a release archive, without a login in it. `size`, its number of bytes, is
 *   optional: a file of another size is refused, before the download when the server announces its size.
 *
 * `sha256` is the SHA-256 of the whole archive, as 64 hex digits. It is the only proof that the archive is the one that you
 * want, so take it from a place that you trust: a digest from the same place as the archive proves nothing. Plain HTTP
 * is then safe too, but everyone on the way can read the address. An archive may have at most 256 MiB.
 */
export type InstallSource =
  | "package"
  | "download"
  | { readonly archive: string; readonly sha256: string }
  | { readonly url: string; readonly sha256: string; readonly size?: number | undefined };

export interface InstallOptions {
  /**
   * Where the archive comes from when the cache does not have its installation yet. Default `"package"`. Nothing is
   * downloaded unless this option asks for it, also when the platform package is missing.
   *
   * A download uses Node's own network settings, which Node reads at its start: for a proxy, set
   * `NODE_USE_ENV_PROXY=1` beside `HTTPS_PROXY`, and for a company's own certificates `NODE_EXTRA_CA_CERTS`. It is tried
   * up to three times. When it is aborted or fails while a server or proxy does not answer at all, the call still
   * rejects at once, but the open connection can keep the process alive, behind a proxy without a limit.
   */
  readonly source?: InstallSource | undefined;
  /**
   * Forbids every download: a call that would need one rejects. What is in the cache, an npm package or a file works as
   * usual. Default: the environment variable `PORTABLE_POSTGRES_OFFLINE`, which is off when it is missing, empty, `0` or
   * `false` in any letter case, and on with any other value.
   */
  readonly offline?: boolean | undefined;
  /**
   * Where extracted installations are kept for later starts, about 120 MB for each release. Default: the environment
   * variable `PORTABLE_POSTGRES_CACHE`, else `$XDG_CACHE_HOME/portable-postgres` or `~/.cache/portable-postgres` on
   * Linux, `~/Library/Caches/portable-postgres` on macOS, and `%LOCALAPPDATA%\portable-postgres\cache` on Windows.
   *
   * PostgreSQL runs from this directory with your rights, so everyone who can write to it must be trusted. On Linux and
   * macOS it must belong to you or to root and must not be writable for everybody; the members of its group are trusted.
   * On Windows the wrapper does not check who can write to it. Share a cache between accounts only when root has filled
   * it and the others can only read it. Its path has the restrictions of `StartOptions.installation`, and on Windows
   * at most 115 characters, because PostgreSQL cannot open paths of 260 characters or more.
   *
   * Nothing deletes old releases. Each directory in `installations` can be deleted when no server runs from it, and
   * `staging`, where a killed installation leaves its files, when nothing is being installed.
   */
  readonly cacheDirectory?: string | undefined;
  /**
   * Deadline in milliseconds for waiting for another process that installs the same release, downloading the archive,
   * checking and extracting it, at most 2147483647. Default 300000, which is enough for a download from about
   * 1.5 Mbit/s on. Keep it well above 30 seconds: a lock that a killed installer left, for example in another container,
   * can take that long to count as abandoned, and with a shorter deadline every call would then fail.
   */
  readonly timeout?: number | undefined;
  /**
   * Aborting stops the installation and rejects with `signal.reason`. The unfinished files are deleted, as far as that
   * is possible. An installation that was complete by then stays in the cache, for the next call. An abort that comes
   * after a step has already failed does not replace that failure.
   */
  readonly signal?: AbortSignal | undefined;
}

export interface StartOptions {
  /**
   * The extracted installation to run: its root directory, or the result of `openInstallation`. Either way the start
   * opens it again from its root and checks its manifest. The wrapper never writes to it. On Windows its path must
   * not contain `%`, `!` or `;` and must consist of characters of the system's ANSI code page; on Linux and macOS it must
   * not contain `"`, `$`, `` ` ``, `\` or `:`. Default: the release of the installed package
   * `@vegardit/portable-postgres-binaries`, which the first start extracts into a cache, as `installPostgres` does.
   */
  readonly installation?: Installation | string | undefined;
  /** How to install PostgreSQL when the option `installation` is not given, with which it cannot be combined. */
  readonly install?: Omit<InstallOptions, "signal"> | undefined;
  /** Loopback address that the server listens on and every client uses. Default `"127.0.0.1"`. */
  readonly host?: LoopbackHost | undefined;
  /** Default: a random port from 16384 to 49151, and another one when it is taken (up to four tries). */
  readonly port?: number | undefined;
  /**
   * Bootstrap superuser. Default `"postgres"`. At most 63 bytes in UTF-8, no control characters, none of `"`,
   * `$`, `'` and `\`, which PostgreSQL refuses in the name of the bootstrap superuser, neither `"none"` nor
   * `"public"`, which PostgreSQL reserves, and none of `ENCODING`, `LC_COLLATE`, `LC_CTYPE`, `DATLOCALE`, `ICU_RULES`
   * and `LOCALE_PROVIDER`, which initdb replaces in it. ASCII only on Windows.
   */
  readonly user?: string | undefined;
  /**
   * Default: 32 random bytes, base64url-encoded. No control characters, and not a text that PostgreSQL stores as a
   * ready-made hash: `md5` followed by 32 lowercase hex digits, or anything that starts with `SCRAM-SHA-256$`.
   */
  readonly password?: string | undefined;
  /**
   * Created after the start unless it is `"postgres"`. Default `"postgres"`. At most 63 bytes, no control characters,
   * and only ASCII with a `locale.encoding` other than UTF-8 and SQL_ASCII.
   */
  readonly database?: string | undefined;
  /**
   * Libraries that the server loads at its start (`shared_preload_libraries`), in this order. Run `CREATE EXTENSION`
   * yourself in each database that uses one. The other bundled extensions need no preload. The default is none.
   *
   * With `"timescaledb"`, telemetry stays off. The wrapper defaults `timescaledb.max_background_workers` to 0 for
   * all databases to prevent the Apache-only build's job history cleanup from failing.
   *
   * With `"pg_cron"`, jobs run in background workers and belong to the database named by `database`. The wrapper
   * creates it after the server starts, so pg_cron's launcher may log once that it does not exist before connecting.
   *
   * With either library, `max_worker_processes` defaults to 16 to leave room for parallel queries. You can override
   * this limit, `timescaledb.max_background_workers`, `cron.database_name` and `cron.use_background_workers` in `settings`.
   */
  readonly preload?: readonly PreloadLibrary[] | undefined;
  /**
   * Further server settings, which the wrapper writes to the instance's own configuration file after its defaults, so
   * that they override them. Settings are trusted like the SQL that you run as superuser: never pass input that you
   * do not trust. A name consists of ASCII letters, digits and `_`, does not start with a digit, and may have a second
   * such part after a `.`; letter case does not matter, as in PostgreSQL, so two names that differ only in it are
   * refused. A value is a string without control characters, a finite number, or a boolean. Refused, because the
   * wrapper relies on them or an option sets them: `listen_addresses`, `port`, `unix_socket_directories`,
   * `unix_socket_permissions`, `hba_file`, `ident_file`, `data_directory`, `config_file`, `external_pid_file`,
   * `password_encryption` other than `scram-sha-256`, `shared_preload_libraries` (use `preload`), `fsync` (use
   * `durability`), `timescaledb.telemetry_level`, `logging_collector`, `log_destination` other than `stderr`,
   * `log_error_verbosity = terse`, `log_min_messages` set to `fatal` or `panic`, and the directives `include`,
   * `include_dir` and `include_if_exists`. For TLS, set `ssl` to `true` and `ssl_cert_file` and `ssl_key_file` to
   * absolute paths of your certificate and key; on Linux and macOS the key needs mode `0600`. The server then accepts
   * connections with and without TLS, and the wrapper's own clients connect without it. On Windows, keep file paths in
   * settings ASCII: PostgreSQL itself opens some of them, such as the key's, in the system's ANSI code page, and the
   * start then fails. The wrapper's own connections set back session settings that could break them, such as
   * `statement_timeout`, `session_preload_libraries` and `search_path`; your connections keep them.
   */
  readonly settings?: Readonly<Record<string, SettingValue>> | undefined;
  /**
   * Default `"disposable"`: PostgreSQL does not wait until its files have reached the disk, neither when it creates
   * the cluster nor while the server runs (`initdb --no-sync`, `fsync = off`). A crash of the host can therefore lose
   * data or damage the whole cluster. `"durable"` keeps PostgreSQL's defaults.
   */
  readonly durability?: "disposable" | "durable" | undefined;
  /** How initdb creates the cluster. Default: UTF-8, locale C, the builtin provider with its locale C.UTF-8. */
  readonly locale?: LocaleOptions | undefined;
  /**
   * Parent of the instance directory, which the start creates and owns. Default `os.tmpdir()`. Use a directory that
   * only you can write to, or one with the sticky bit such as `/tmp`: whoever can rename entries in it can make the
   * wrapper delete one of your directories. On Windows the same path rules apply as for `installation`, except that `;`
   * is allowed, the directory must give no other user rights to what is created in it, and the instance directory gets an
   * access list that grants only the current user.
   */
  readonly directory?: string | undefined;
  /**
   * Keep the instance directory for diagnosis, not persistence: after `stop()`, and after a failed or aborted start.
   * A failed start names it in `StartError.directory`. The directory holds the password in its private `pgpass`
   * file. Default `false`.
   */
  readonly keepDirectory?: boolean | undefined;
  /** Deadlines in milliseconds, each at most 2147483647 (about 24.8 days), the longest timer of Node.js. */
  readonly timeouts?: StartTimeouts | undefined;
  /**
   * Aborting during the start stops what was started, deletes the instance directory unless `keepDirectory` is set,
   * and rejects with `signal.reason`. If the cleanup fails, for example because the server does not stop, or keeps the
   * directory of a server that ended on its own, it rejects with an `AggregateError` of the reason and an error that
   * names the directory or a path in it. An abort that comes after a step has already failed does not replace that
   * failure.
   */
  readonly signal?: AbortSignal | undefined;
  /**
   * Receives each line of initdb's and the server's output; a line longer than 16 KiB is cut and marked ` [cut]`. The
   * server's output is also written whole to the instance's `server.log`; on Windows the server's lines also include
   * those of `pg_ctl`, which starts it, and `server.log` does not hold these. A failed start's error carries the last
   * 16 KiB of the failed program's output. Where initdb prints the statement that sets the password, the rest of the
   * line is replaced with `[hidden]`, so no line contains the password. Errors thrown by the callback are ignored.
   */
  readonly onLog?: ((line: string, source: "initdb" | "server") => void) | undefined;
  /**
   * Runs the server under a supervisor: a Node process of its own that starts the server, and stops it and deletes the
   * instance directory once this process ends without `stop()`, also when it is killed or ended by Ctrl+C, which never
   * reaches the server. The supervisor never keeps this process alive, and only the start and `stop()` do, so a script
   * that waits for Ctrl+C must keep its process alive itself, for example with a timer: a signal listener does not. The
   * output lines reach `onLog` from the supervisor. On Windows it also goes on trying to stop a server that a failed
   * start's cleanup had to leave running, and deletes its directory once it has stopped it. If it cannot stop the
   * server or delete its directory after a few attempts, for example on Windows while other programs hold every
   * connection, it leaves them behind. Should the supervisor itself be killed, `stop()` still works on Windows, and
   * everywhere for a server whose end the supervisor reported first. On Linux and macOS a server that may still run
   * makes it reject with a `StopError` that names the server's process ID, because the wrapper never signals a process
   * ID that it read from a file, and `exited` then settles no more. On Windows a postmaster that was killed or crashed
   * as well leaves its `postmaster.pid` behind, so `stop()` rejects and `exited` settles no more. Once the supervisor
   * has ended, `onLog` gets no further lines. Killing this process and the supervisor together leaves the server and
   * its directory behind. Default `false`.
   */
  readonly supervise?: boolean | undefined;
}

export interface LocaleOptions {
  /**
   * A PostgreSQL encoding name, which PostgreSQL reads in any letter case. Default `"utf8"`. With any other encoding
   * but `"SQL_ASCII"`, the option `database` and the values of `settings` must be ASCII.
   */
  readonly encoding?: string | undefined;
  /** initdb's `--locale`, the operating system locale of the cluster. Default `"C"`. */
  readonly locale?: string | undefined;
  /** Default `"builtin"`. `"icu"` needs `icuLocale`. */
  readonly provider?: "builtin" | "libc" | "icu" | undefined;
  /** The locale of the builtin provider, for example `"PG_UNICODE_FAST"`. Default `"C.UTF-8"`. */
  readonly builtinLocale?: string | undefined;
  /** The ICU locale, for example `"und"` or `"de-DE"`. Only with the provider `"icu"`, which requires it. */
  readonly icuLocale?: string | undefined;
}

export interface StartTimeouts {
  /** initdb. Default 60000. */
  readonly initdb?: number | undefined;
  /**
   * Starting the server until it answers, for every port it tries together. Default 30000. On Windows the cleanup of a
   * failed start waits as long again, and at least one stop step, for a server that is not ready yet: only a ready
   * server can confirm its identity, which the stop needs. A server that is not ready then, or whose identity the
   * cleanup cannot confirm, is left running, and the error names it; with `supervise`, the supervisor goes on trying to
   * stop it.
   */
  readonly startup?: number | undefined;
  /** Each SQL statement that the wrapper runs, such as creating the database. Default 10000. */
  readonly bootstrap?: number | undefined;
  /**
   * Each step of a stop: the fast shutdown, then the immediate one. On Windows also the check, before the first step,
   * that the server on the port is the instance's own. Default 10000.
   */
  readonly stop?: number | undefined;
}

/** The checked source of an installation. */
export type SourceConfig = "package" | "download" | {
  /** The absolute path or the address of the archive. */
  readonly from: string | URL;
  /** 64 lowercase hex digits. */
  readonly sha256: string;
  readonly size: number | undefined;
};

/** The checked options of an installation. */
export interface InstallConfig {
  readonly source: SourceConfig;
  /** What the caller chose; the default depends on the environment at the time of the call. */
  readonly offline: boolean | undefined;
  /** The directory that the caller chose; the default depends on the environment at the time of the call. */
  readonly cacheDirectory: string | undefined;
  readonly timeout: number;
}

/** The checked options, with every default applied. */
export interface StartConfig {
  /** The root of the caller's installation, or how to install one. */
  readonly installation: string | InstallConfig;
  readonly host: LoopbackHost;
  readonly port: number | undefined;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  readonly preload: readonly PreloadLibrary[];
  /** The caller's settings in their order, with names in lowercase. */
  readonly settings: ReadonlyArray<readonly [name: string, value: SettingValue]>;
  readonly durability: "disposable" | "durable";
  readonly locale: {
    readonly encoding: string;
    readonly locale: string;
    readonly provider: "builtin" | "libc" | "icu";
    readonly builtinLocale: string | undefined;
    readonly icuLocale: string | undefined;
  };
  readonly directory: string;
  readonly keepDirectory: boolean;
  readonly timeouts: {
    readonly initdb: number;
    readonly startup: number;
    readonly bootstrap: number;
    readonly stop: number;
  };
  readonly signal: AbortSignal | undefined;
  readonly onLog: ((line: string, source: "initdb" | "server") => void) | undefined;
  readonly supervise: boolean;
}

const optionNames: ReadonlySet<string> = new Set([
  "installation",
  "install",
  "host",
  "port",
  "user",
  "password",
  "database",
  "preload",
  "settings",
  "durability",
  "locale",
  "directory",
  "keepDirectory",
  "timeouts",
  "signal",
  "onLog",
  "supervise",
]);
const localeNames: ReadonlySet<string> = new Set([
  "encoding",
  "locale",
  "provider",
  "builtinLocale",
  "icuLocale",
]);
const installNames: ReadonlySet<string> = new Set([
  "source",
  "offline",
  "cacheDirectory",
  "timeout",
]);
const urlSourceNames: ReadonlySet<string> = new Set(["url", "sha256", "size"]);
const fileSourceNames: ReadonlySet<string> = new Set(["archive", "sha256"]);
/** Those of `installPostgres`; a start has a signal of its own. */
const standaloneInstallNames: ReadonlySet<string> = new Set([...installNames, "signal"]);
const timeoutNames: ReadonlySet<string> = new Set(["initdb", "startup", "bootstrap", "stop"]);

/** PostgreSQL truncates longer names without an error (NAMEDATALEN 64, including the terminator). */
const maxNameBytes = 63;

/** The longest timer of Node.js; a longer one fires after 1 ms. */
const maxTimeout = 2_147_483_647;

/** Checks the options and applies the defaults; throws `TypeError` for the first invalid option. */
export function startConfig(given: unknown): StartConfig {
  const options = given ?? {};
  if (!isRecord(options)) throw new TypeError("The start options must be an object.");
  refuseUnknown(options, optionNames, "start option");
  const installation = installationOption(options["installation"], options["install"]);
  const locale = localeOption(options["locale"]);
  const timeouts = timeoutsOption(options["timeouts"]);
  const signal = signalOption(options["signal"]);
  const onLog = options["onLog"];
  if (onLog !== undefined && typeof onLog !== "function") {
    throw new TypeError("onLog must be a function.");
  }
  const callback = onLog as StartConfig["onLog"];
  const database = nameOption(options["database"], "database") ?? "postgres";
  const settings = settingsOption(options["settings"]);
  if (!keepsUtf8(locale.encoding)) {
    // The server takes the bytes of its configuration file, and of the database name in a connection request, as text
    // in its own encoding. Both are UTF-8, so a setting would arrive garbled, and clients could not reach the database.
    const texts = settings.flatMap(([name, value]): Array<[string, string]> =>
      typeof value === "string" ? [[`Setting ${JSON.stringify(name)}`, value]] : []
    );
    for (const [label, text] of [["database", database] as const, ...texts]) {
      if (nonAscii.test(text)) {
        throw new TypeError(
          `${label} must be ASCII with the encoding ${JSON.stringify(locale.encoding)}.`,
        );
      }
    }
  }
  return {
    installation,
    host: oneOf(options["host"], ["127.0.0.1", "::1"], "host") ?? "127.0.0.1",
    port: portOption(options["port"]),
    user: userOption(options["user"]) ?? "postgres",
    password: passwordOption(options["password"]) ?? randomBytes(32).toString("base64url"),
    database,
    preload: preloadOption(options["preload"]),
    settings,
    durability: oneOf(options["durability"], ["disposable", "durable"], "durability")
      ?? "disposable",
    locale,
    directory: resolve(textOption(options["directory"], "directory") ?? tmpdir()),
    keepDirectory: booleanOption(options["keepDirectory"], "keepDirectory") ?? false,
    supervise: booleanOption(options["supervise"], "supervise") ?? false,
    timeouts,
    signal,
    // An error thrown by the caller's callback must break neither the start nor the server's log.
    onLog: callback === undefined ? undefined : (line, source) => {
      try {
        // The type allows an async callback, which reports its errors through the promise it returns.
        const result: unknown = callback(line, source);
        // A promise of another JavaScript context or of a promise library is no instance of this context's Promise;
        // its then method is what makes it one.
        if (typeof result === "object" && result !== null && "then" in result
          && typeof result.then === "function")
        {
          Promise.resolve(result).catch(() => {});
        }
      } catch {
        // Ignored, as the option's documentation says.
      }
    },
  };
}

/** Checks a database or role name that SQL statements of the wrapper quote. */
export function checkName(value: unknown, label: string): string {
  const name = nameOption(value, label);
  if (name === undefined) throw new TypeError(`${label} must be a non-empty string.`);
  return name;
}

/** Checks the options of `installPostgres`; throws `TypeError` for the first invalid one. */
export function installConfig(
  given: unknown,
): InstallConfig & { readonly signal: AbortSignal | undefined } {
  if (given !== undefined && !isRecord(given)) {
    throw new TypeError("The install options must be an object.");
  }
  // Read one by one: a copy of the object would lack the options that come from the getters of a class.
  const options = given ?? {};
  return {
    ...installOption(options, standaloneInstallNames),
    signal: signalOption(options["signal"]),
  };
}

function installOption(value: unknown, names = installNames): InstallConfig {
  if (value !== undefined && !isRecord(value)) throw new TypeError("install must be an object.");
  const options = value ?? {};
  refuseUnknown(options, names, "install option");
  return {
    source: sourceOption(options["source"]),
    offline: booleanOption(options["offline"], "offline"),
    cacheDirectory: textOption(options["cacheDirectory"], "cacheDirectory"),
    timeout: millisecondsOption(options["timeout"], "timeout") ?? defaultInstallTimeout,
  };
}

function sourceOption(value: unknown): SourceConfig {
  if (value === undefined || value === "package") return "package";
  if (value === "download") return "download";
  if (!isRecord(value) || (value["url"] === undefined && value["archive"] === undefined)) {
    throw new TypeError(
      'source must be "package", "download", or an object with sha256 and either archive or url.',
    );
  }
  const remote = value["url"] !== undefined;
  refuseUnknown(value, remote ? urlSourceNames : fileSourceNames, "source option");
  const sha256 = value["sha256"];
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256)) {
    throw new TypeError("source.sha256 must be the SHA-256 of the archive, as 64 hex digits.");
  }
  return {
    from: remote
      ? urlOption(value["url"], "source.url")
      : resolve(textOption(value["archive"], "source.archive") ?? ""),
    sha256: sha256.toLowerCase(),
    size: sizeOption(value["size"], "source.size"),
  };
}

function urlOption(value: unknown, label: string): URL {
  const url = httpUrl(value);
  // Without the address, in which a password may stand.
  if (url === undefined) {
    throw new TypeError(`${label} must be an http: or https: address without a login.`);
  }
  return url;
}

function sizeOption(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1
    || value > maxArchiveSize)
  {
    throw new TypeError(
      `${label} must be the archive's number of bytes, at most ${maxArchiveSize}.`,
    );
  }
  return value;
}

function signalOption(value: unknown): AbortSignal | undefined {
  if (value !== undefined && !(value instanceof AbortSignal)) {
    throw new TypeError("signal must be an AbortSignal.");
  }
  return value;
}

function installationOption(value: unknown, install: unknown): string | InstallConfig {
  if (value === undefined) return installOption(install);
  if (install !== undefined) {
    throw new TypeError(
      "Pass either installation or install: install is for the default installation.",
    );
  }
  const root = isRecord(value) ? value["root"] : value;
  const text = textOption(root, "installation");
  if (text === undefined) throw new TypeError("installation must name a directory.");
  return text;
}

function localeOption(value: unknown): StartConfig["locale"] {
  if (value !== undefined && !isRecord(value)) throw new TypeError("locale must be an object.");
  const locale = value ?? {};
  refuseUnknown(locale, localeNames, "locale option");
  const provider = oneOf(locale["provider"], ["builtin", "libc", "icu"], "locale.provider")
    ?? "builtin";
  const builtinLocale = textOption(locale["builtinLocale"], "locale.builtinLocale");
  const icuLocale = textOption(locale["icuLocale"], "locale.icuLocale");
  if (builtinLocale !== undefined && provider !== "builtin") {
    throw new TypeError('locale.builtinLocale needs the provider "builtin".');
  }
  if (icuLocale !== undefined && provider !== "icu") {
    throw new TypeError('locale.icuLocale needs the provider "icu".');
  }
  if (provider === "icu" && icuLocale === undefined) {
    throw new TypeError('The provider "icu" needs locale.icuLocale, for example "und".');
  }
  return {
    encoding: textOption(locale["encoding"], "locale.encoding") ?? "utf8",
    locale: textOption(locale["locale"], "locale.locale") ?? "C",
    provider,
    builtinLocale: provider === "builtin" ? builtinLocale ?? "C.UTF-8" : undefined,
    icuLocale,
  };
}

const nonAscii = /[\u0080-\u{10FFFF}]/u;

/**
 * Whether a server with this encoding keeps UTF-8 text as it is: with UTF-8, also under PostgreSQL's other name for it,
 * and with SQL_ASCII, which converts nothing. PostgreSQL compares the names without letter case and punctuation.
 */
function keepsUtf8(encoding: string): boolean {
  return ["utf8", "unicode", "sqlascii"].includes(
    encoding.replaceAll(/[^A-Za-z0-9]/g, "").toLowerCase(),
  );
}

const preloadLibraries: readonly PreloadLibrary[] = [
  "timescaledb",
  "pg_textsearch",
  "pg_cron",
  "pg_stat_statements",
];

function preloadOption(value: unknown): readonly PreloadLibrary[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError("preload must be an array of library names.");
  const libraries: PreloadLibrary[] = [];
  for (const item of value as unknown[]) {
    const library = preloadLibraries.find(name => name === item);
    if (library === undefined) {
      throw new TypeError(
        `preload must name only ${preloadLibraries.map(name => JSON.stringify(name)).join(", ")}.`,
      );
    }
    if (libraries.includes(library)) throw new TypeError(`preload names "${library}" twice.`);
    libraries.push(library);
  }
  return libraries;
}

/**
 * The names of PostgreSQL's configuration files, without the non-ASCII letters and the `$` that PostgreSQL also
 * accepts after the first character.
 */
const settingName = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/;

/** The settings that the caller may not set, by their lowercase names, with the reason that the error gives. */
const refusedSettings: ReadonlyMap<string, string> = new Map([
  ["listen_addresses", "use the option host"],
  ["port", "use the option port"],
  ["unix_socket_directories", "clients connect only over TCP"],
  ["unix_socket_permissions", "clients connect only over TCP"],
  ["hba_file", "the wrapper's pg_hba.conf admits only password logins from the loopback address"],
  ["ident_file", "the wrapper's pg_hba.conf admits only password logins from the loopback address"],
  ["data_directory", "the wrapper owns the instance directory"],
  ["config_file", "the wrapper owns the instance directory"],
  ["external_pid_file", "the wrapper owns the instance directory"],
  ["shared_preload_libraries", "use the option preload"],
  ["fsync", "use the option durability"],
  ["timescaledb.telemetry_level", "the wrapper keeps TimescaleDB's telemetry off"],
  ["logging_collector", "the server's output must reach server.log and onLog"],
  ["include", "it is a directive that reads another file"],
  ["include_dir", "it is a directive that reads other files"],
  ["include_if_exists", "it is a directive that reads another file"],
]);

/**
 * The settings that the caller may set only to some values, with a pattern that matches every spelling of them that the
 * wrapper accepts. A spelling outside the pattern is refused even if PostgreSQL would read it as an accepted value.
 */
const restrictedSettings: ReadonlyMap<string, { pattern: RegExp; reason: string }> = new Map([
  // PostgreSQL ignores the letter case of the value, but does not trim it.
  ["password_encryption", {
    pattern: /^scram-sha-256$/i,
    reason: "must be scram-sha-256, the only method that pg_hba.conf and the clients accept",
  }],
  // A list that PostgreSQL splits at commas, trimming spaces and ignoring letter case. Tabs are control characters,
  // which every value refuses.
  ["log_destination", {
    pattern: /^ *stderr *(?:, *stderr *)*$/i,
    reason: "must be stderr, the output that reaches server.log and onLog",
  }],
  // The wrapper finds a taken port by a hint, which terse messages leave out, of a message of the level LOG. On Windows
  // it finds an abnormal shutdown by another message of that level.
  ["log_error_verbosity", {
    pattern: /^(?:default|verbose)$/i,
    reason: "must be default or verbose, because the wrapper reads the hints in the server's log",
  }],
  ["log_min_messages", {
    pattern: /^(?:debug[1-5]?|info|notice|warning|error|log)$/i,
    reason: "must be log or a level below it, because the wrapper reads the server's log",
  }],
]);

function settingsOption(value: unknown): StartConfig["settings"] {
  if (value === undefined) return [];
  if (!isRecord(value)) throw new TypeError("settings must be an object.");
  const settings: Array<readonly [string, SettingValue]> = [];
  // The caller's spelling of each lowercase name, for the error about a name given twice.
  const given = new Map<string, string>();
  for (const [key, setting] of Object.entries(value)) {
    const label = "Setting " + JSON.stringify(key);
    // Checked before the conversion to lowercase, which turns the Kelvin sign into an ASCII k.
    if (!settingName.test(key)) {
      throw new TypeError(
        `${label} is no setting name: ASCII letters, digits and _, not starting with a digit, and at most one dot.`,
      );
    }
    // PostgreSQL ignores the letter case of names, so the other checks compare them in lowercase.
    const name = key.toLowerCase();
    const earlier = given.get(name);
    if (earlier !== undefined) {
      const other = JSON.stringify(earlier);
      throw new TypeError(
        `${label} and ${other} name the same setting; PostgreSQL ignores letter case.`,
      );
    }
    given.set(name, key);
    const refused = refusedSettings.get(name);
    if (refused !== undefined) throw new TypeError(`${label} is refused: ${refused}.`);
    const checked = settingValue(setting, label);
    const restricted = restrictedSettings.get(name);
    if (restricted !== undefined
      && (typeof checked !== "string" || !restricted.pattern.test(checked)))
    {
      throw new TypeError(`${label} ${restricted.reason}.`);
    }
    settings.push([name, checked]);
  }
  return settings;
}

function settingValue(value: unknown, label: string): SettingValue {
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  // An empty text is a value of its own, for example an empty search_path.
  if (typeof value === "string") return checkedText(value, label);
  throw new TypeError(`${label} must be a string, a finite number or a boolean.`);
}

/** The deadlines that apply where the caller gives none. */
export const defaultTimeouts = {
  initdb: 60_000,
  startup: 30_000,
  bootstrap: 10_000,
  stop: 10_000,
} as const;

/** Five minutes: a slow disk needs seconds, but many processes can wait for one that installs. */
const defaultInstallTimeout = 300_000;

function timeoutsOption(value: unknown): StartConfig["timeouts"] {
  if (value !== undefined && !isRecord(value)) throw new TypeError("timeouts must be an object.");
  const timeouts = value ?? {};
  refuseUnknown(timeouts, timeoutNames, "timeout");
  const milliseconds = (name: string, fallback: number): number =>
    millisecondsOption(timeouts[name], "timeouts." + name) ?? fallback;
  return {
    initdb: milliseconds("initdb", defaultTimeouts.initdb),
    startup: milliseconds("startup", defaultTimeouts.startup),
    bootstrap: milliseconds("bootstrap", defaultTimeouts.bootstrap),
    stop: milliseconds("stop", defaultTimeouts.stop),
  };
}

function millisecondsOption(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > maxTimeout) {
    throw new TypeError(
      `${label} must be a positive number of milliseconds, at most ${maxTimeout}.`,
    );
  }
  return value;
}

function portOption(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new TypeError("port must be an integer from 1 to 65535.");
  }
  return value;
}

/**
 * The template keywords that PostgreSQL 18's initdb replaces by substring search after it has written the bootstrap
 * superuser's name into the template (`bootstrap_template1` in `initdb.c`). Check them with each major version.
 */
const initdbKeywords = [
  "ENCODING",
  "LC_COLLATE",
  "LC_CTYPE",
  "DATLOCALE",
  "ICU_RULES",
  "LOCALE_PROVIDER",
];

function userOption(value: unknown): string | undefined {
  const user = nameOption(value, "user");
  // The bootstrap superuser owns the extensions that initdb installs, and PostgreSQL refuses these characters
  // in an extension owner's name, which it pastes into extension scripts.
  if (user !== undefined && /["$'\\]/.test(user)) {
    throw new TypeError(
      "user must not contain \", $, ' or \\; PostgreSQL refuses them in the bootstrap superuser.",
    );
  }
  // On Windows the name reaches initdb and psql as a program argument, which Windows converts to the ANSI code
  // page; only ASCII survives that in every code page.
  if (user !== undefined && process.platform === "win32"
    && nonAscii.test(user))
  {
    throw new TypeError(
      "user must be ASCII on Windows, where PostgreSQL's programs receive it in the ANSI code page.",
    );
  }
  // initdb sets the password with ALTER USER, which PostgreSQL refuses for these names.
  if (user === "none" || user === "public") {
    throw new TypeError('user must not be "none" or "public", which PostgreSQL reserves.');
  }
  // initdb would create the role under another name, and its ALTER USER would then name a role that does not exist.
  const keyword = user === undefined ? undefined : initdbKeywords.find(word => user.includes(word));
  if (keyword !== undefined) {
    throw new TypeError(
      `user must not contain ${keyword}: initdb replaces it in the bootstrap superuser's name.`,
    );
  }
  return user;
}

function passwordOption(value: unknown): string | undefined {
  const password = textOption(value, "password");
  // PostgreSQL takes a password of these forms for a hash that it stores as it is, so nobody could log in with it.
  if (password !== undefined
    && (/^md5[0-9a-f]{32}$/.test(password) || password.startsWith("SCRAM-SHA-256$")))
  {
    throw new TypeError(
      "password must not look like a hash that PostgreSQL stores: md5 and 32 hex digits, or SCRAM-SHA-256$.",
    );
  }
  return password;
}

function nameOption(value: unknown, label: string): string | undefined {
  const name = textOption(value, label);
  if (name !== undefined && Buffer.byteLength(name) > maxNameBytes) {
    throw new TypeError(
      `${label} must have at most ${maxNameBytes} bytes in UTF-8; PostgreSQL would cut it.`,
    );
  }
  return name;
}

function textOption(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "") {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  return checkedText(value, label);
}

/** Refuses a text that would not reach a file or a program unchanged. */
function checkedText(value: string, label: string): string {
  if (hasControlCharacter(value)) {
    throw new TypeError(`${label} must not contain control characters.`);
  }
  // UTF-8 encoding turns an unpaired surrogate into U+FFFD, so the server would see another name, password or value.
  if (!value.isWellFormed()) {
    throw new TypeError(`${label} must be valid Unicode, without an unpaired surrogate.`);
  }
  return value;
}

function booleanOption(value: unknown, label: string): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") {
    throw new TypeError(`${label} must be a boolean.`);
  }
  return value;
}

function oneOf<const T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new TypeError(
      `${label} must be one of ${allowed.map(item => JSON.stringify(item)).join(", ")}.`,
    );
  }
  return value as T;
}

function refuseUnknown(
  record: Record<string, unknown>,
  known: ReadonlySet<string>,
  label: string,
): void {
  const unknown = Object.keys(record).filter(key => !known.has(key));
  if (unknown.length > 0) {
    throw new TypeError(`Unknown ${label}${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}.`);
  }
}
