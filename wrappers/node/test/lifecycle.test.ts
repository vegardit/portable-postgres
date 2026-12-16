/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Starts and stops real servers from the extracted release archive that `PORTABLE_POSTGRES_TEST_INSTALLATION` names,
 * on Linux and macOS, as an unprivileged user. The tests talk to the servers through the installation's `psql` and
 * the handle's `clientEnvironment()`. Starts that fail before they create anything use a synthetic installation.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync, statSync } from "node:fs";
import {
  appendFile,
  chmod,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { describe, mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";
import { bootstrapClient, runSql } from "../src/bootstrap.ts";
import { childEnvironment, run } from "../src/child.ts";
import { StartError, StopError } from "../src/errors.ts";
import type { ConnectionConfig } from "../src/index.ts";
import type { PostgresInstance } from "../src/instance.ts";
import { openInstallation } from "../src/installation.ts";
import { passwordFileLine } from "../src/configuration.ts";
import type { StartOptions } from "../src/options.ts";
import { readPostmasterStatus, ServerLog } from "../src/server.ts";
import { hideInitdbPassword, startPostgres, startWithHooks, withPostgres } from "../src/start.ts";
import { startWindowsServer } from "../src/windows-server.ts";
import { ansiCodePage, unchangedInCodePage } from "../src/windows.ts";
import { createFixture } from "./fixtures.ts";
import {
  cleanUp,
  installation,
  parentDirectory,
  pgCtl,
  query,
  shutDownImmediately,
  skip,
  test,
  waitForResult,
} from "./real-server.ts";

const windows = process.platform === "win32";

async function start(options: StartOptions = {}): Promise<PostgresInstance> {
  return startPostgres({ installation, ...options });
}

/**
 * Stops a server that a failed assertion left running, which would also keep the test process alive, and returns
 * whether the test may delete its directory: not while the server may still run.
 */
async function stopLeftover(instance: PostgresInstance | undefined): Promise<boolean> {
  try {
    await instance?.stop();
    return true;
  } catch {
    // A server that exited on its own rejects stop(), but nothing of it runs any more.
    return instance?.state === "exited";
  }
}

/** Waits until another session runs a statement that starts with `prefix`, so that no assertion depends on timing. */
async function waitForSession(instance: PostgresInstance, prefix: string): Promise<void> {
  const sql =
    "SELECT count(*) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND state = 'active' "
    + `AND query LIKE '${prefix.replaceAll("'", "''")}%';`;
  await waitForResult(instance, sql, "1");
}

/** Waits until the server in the instance directory, which no handle controls, is ready, then stops it. */
async function endStartedServer(directory: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while ((await readPostmasterStatus(join(directory, "data")))?.status !== "ready") {
    assert.ok(Date.now() < deadline, "the server did not become ready within 60 s");
    await delay(100);
  }
  await pgCtl(directory, "stop", "-m", "fast", "-w");
}

async function mode(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}

/** Runs a program of Windows' System32 directory, and asserts that it succeeds. */
async function systemTool(program: string, args: readonly string[]): Promise<string> {
  const systemRoot = process.env["SYSTEMROOT"] ?? "C:\\Windows";
  const result = await run(join(systemRoot, "System32", program), args, {
    environment: { SYSTEMROOT: systemRoot },
    timeout: 10_000,
  });
  assert.equal(result.code, 0, result.output);
  return result.stdout;
}

/** The entries of a Windows access list as `icacls` prints them, such as `HOST\\user:(OI)(CI)(F)`. */
async function accessList(path: string): Promise<string[]> {
  const [first = "", ...rest] = (await systemTool("icacls.exe", [path])).split(/\r?\n/);
  // Entries have the form `account:(rights)`; the summary line, which Windows translates, has none.
  return [first.slice(path.length), ...rest].map(line => line.trim())
    .filter(line => line.includes(":("));
}

/** Whether only the current user has access on Windows; `inherited` allows an entry inherited from the parent. */
async function onlyCurrentUser(path: string, inherited: boolean): Promise<void> {
  const entries = await accessList(path);
  assert.equal(entries.length, 1, `${path}: ${entries.join(", ")}`);
  const [entry = ""] = entries;
  assert.ok(entry.toLowerCase().includes("\\" + userInfo().username.toLowerCase() + ":"), entry);
  if (!inherited) assert.ok(!entry.includes("(I)"), entry);
}

/**
 * The short 8.3 form of a Windows path, or the path itself when the volume creates no short names. The path travels in
 * the environment, because Node quotes arguments in a way that cmd.exe would not read. The COM object comes from .NET,
 * not `New-Object`: PowerShell finds a command by searching its modules, which took up to a minute on GitHub's runners.
 * The time limit leaves room for a slow start of PowerShell there.
 */
async function shortPath(path: string): Promise<string> {
  const systemRoot = process.env["SYSTEMROOT"] ?? "C:\\Windows";
  const result = await run(
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[Activator]::CreateInstance([Type]::GetTypeFromProgID('Scripting.FileSystemObject'))"
      + ".GetFolder($env:SHORT_PATH_OF).ShortPath",
    ],
    { environment: { SYSTEMROOT: systemRoot, SHORT_PATH_OF: path }, timeout: 180_000 },
  );
  assert.equal(result.code, 0, result.output);
  return result.stdout.trim() || path;
}

/** A data directory as the server reports it: with `/` on Windows. */
function reported(path: string): string {
  return windows ? path.replaceAll("\\", "/") : path;
}

async function ipv6Loopback(): Promise<boolean> {
  const server = createServer();
  return new Promise(resolve => {
    server.once("error", () => resolve(false));
    server.listen(0, "::1", () => server.close(() => resolve(true)));
  });
}

// The real-server cases skip as root, where PostgreSQL refuses to run, so a run as root would pass without them.
test("runs as an unprivileged user on Linux and macOS", {
  skip: (windows || installation === undefined) && "only with an installation on Linux and macOS",
}, () => {
  assert.notEqual(process.getuid?.(), 0,
    "Run the tests as an unprivileged user: PostgreSQL refuses root.");
});

// The installation's programs cannot run, so a check that let the start go on fails at initdb instead of leaving a
// server running.
test("refuses a start as root, and into an unwritable directory, before it creates anything", {
  skip: process.getuid?.() === 0 && "root ignores directory permissions",
}, async context => {
  const fixture = await createFixture();
  const parent = await parentDirectory();
  const refused = (problem: (error: StartError) => void) => (error: unknown): true => {
    assert.ok(error instanceof StartError, inspect(error));
    assert.equal(error.phase, "preflight");
    problem(error);
    return true;
  };
  try {
    if (!windows) {
      const getuid = mock.method(process as NodeJS.Process & { getuid: () => number }, "getuid",
        () => 0);
      // Refused before the instance directory exists, rather than removed after it.
      let created = false;
      try {
        await assert.rejects(
          startWithHooks({ installation: fixture.root, directory: parent }, {
            created: () => {
              created = true;
            },
          }),
          refused(error => assert.match(error.message, /refuses to run as root/)),
        );
      } finally {
        getuid.mock.restore();
      }
      assert.equal(created, false);
      assert.deepEqual(await readdir(parent), []);
    }
    // A directory in which the user cannot create anything: on Windows through an entry that denies it.
    const user = windows
      ? /"(S-1-[\d-]+)"/.exec(await systemTool("whoami.exe", ["/user", "/fo", "csv", "/nh"]))?.[1]
      : undefined;
    assert.ok(!windows || user !== undefined, "whoami printed no security identifier");
    await (windows
      ? systemTool("icacls.exe", [parent, "/deny", `*${user}:(AD,WD)`])
      : chmod(parent, 0o500));
    try {
      // An account whose backup and restore privileges are enabled, as on GitHub's Windows runners, creates
      // directories despite the entry, since Windows creates them with backup intent. Nothing holds such an account
      // back, so the case can prove nothing there.
      if (windows && await mkdir(join(parent, "probe")).then(() => true, () => false)) {
        context.skip("this account creates directories despite a deny entry");
        return;
      }
      await assert.rejects(startPostgres({ installation: fixture.root, directory: parent }),
        refused(error =>
          assert.match(String((error.cause as NodeJS.ErrnoException | undefined)?.code),
            /^(EACCES|EPERM)$/)
        ));
      assert.deepEqual(await readdir(parent), []);
    } finally {
      await (windows
        ? systemTool("icacls.exe", [parent, "/remove:d", `*${user}`])
        : chmod(parent, 0o700));
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
    await fixture.remove();
  }
});

describe("the lifecycle", { skip }, () => {
  test("starts, answers, and stops and deletes its directory", async () => {
    const parent = await parentDirectory();
    let instance: PostgresInstance | undefined;
    try {
      instance = await start({ directory: parent });
      assert.equal(instance.state, "ready");
      assert.equal(dirname(instance.directory), parent);
      assert.equal(await query(instance, "SELECT 1;"), "1");
      assert.match(await query(instance, "SHOW server_version;"), /^18\./);
      if (windows) {
        // Windows ignores modes: the directory's own entry grants the user alone, and everything in it inherits it.
        await onlyCurrentUser(instance.directory, false);
        for (const name of ["data", "pgpass", "openssl.cnf", "owner.json", "server.log"]) {
          await onlyCurrentUser(join(instance.directory, name), true);
        }
      } else {
        assert.equal(await mode(instance.directory), 0o700);
        assert.equal(await mode(join(instance.directory, "data")), 0o700);
        assert.equal(await mode(join(instance.directory, "pgpass")), 0o600);
        assert.equal(await mode(join(instance.directory, "openssl.cnf")), 0o600);
        assert.equal(await mode(join(instance.directory, "owner.json")), 0o600);
      }
      await assert.rejects(lstat(join(instance.directory, "pwfile")), { code: "ENOENT" });
      assert.match(await readFile(join(instance.directory, "server.log"), "utf8"),
        /ready to accept connections/);

      const first = instance.stop();
      assert.equal(instance.stop(), first, "concurrent calls share one promise");
      await first;
      assert.equal(instance.state, "stopped");
      assert.deepEqual(await instance.exited, { code: 0, signal: null });
      assert.deepEqual(await readdir(parent), []);
      await instance.stop();
    } finally {
      if (await stopLeftover(instance)) await rm(parent, { recursive: true, force: true });
    }
  });

  test("uses the defaults of the options, and the values the caller chose", async () => {
    // initdb says whether it flushed the new cluster to the disk, which nothing in the running server shows. Other lines
    // of initdb name the directory and the account, which may contain "sync" too.
    const syncLines: string[] = [];
    const onLog = (line: string, source: string): void => {
      if (source === "initdb" && /^sync/i.test(line)) syncLines.push(line);
    };
    await withPostgres({ installation, onLog }, async instance => {
      assert.deepEqual(syncLines.splice(0), ["Sync to disk skipped."]);
      assert.equal(await query(instance, "SHOW fsync;"), "off");
      assert.equal(await query(instance, "SHOW lc_messages;"), "C");
      assert.equal(
        await query(instance,
          "SELECT pg_encoding_to_char(encoding) || ' ' || datlocprovider::text || ' ' || datlocale "
            + "|| ' ' || datcollate FROM pg_database WHERE datname = current_database();"),
        "UTF8 b C.UTF-8 C",
      );
      assert.equal(await query(instance, "SHOW listen_addresses;"), "127.0.0.1");
      assert.equal(await query(instance, "SHOW unix_socket_directories;"), "");
      assert.equal(await query(instance, "SHOW shared_preload_libraries;"), "");
    });
    // The caller's settings override the wrapper's defaults, and their values reach the server unchanged: on Windows
    // through the configuration file, not through cmd.exe. The archive has no message translations, so another
    // lc_messages keeps the messages that the wrapper reads in English.
    const text = `it's "quoted": 100% & %PATH% !x! ^ C:\\Program Files\\x\\ é`;
    await withPostgres(
      {
        installation,
        onLog,
        durability: "durable",
        locale: { builtinLocale: "PG_UNICODE_FAST" },
        settings: {
          LC_Messages: "POSIX",
          "Wrapper_Test.Text": text,
          "wrapper_test.empty": "",
          work_mem: 65_536,
          jit: false,
          password_encryption: "scram-sha-256",
          log_destination: "stderr",
        },
      },
      async instance => {
        assert.deepEqual(syncLines, ["syncing data to disk ... ok"]);
        assert.equal(await query(instance, "SHOW fsync;"), "on");
        assert.equal(
          await query(instance,
            "SELECT datlocale FROM pg_database WHERE datname = current_database();"),
          "PG_UNICODE_FAST",
        );
        assert.equal(await query(instance, "SHOW lc_messages;"), "POSIX");
        // Compared as hexadecimal UTF-8, which no client encoding of psql can change.
        assert.equal(
          await query(instance,
            "SELECT encode(convert_to(current_setting('wrapper_test.text'), 'UTF8'), 'hex');"),
          Buffer.from(text).toString("hex"),
        );
        assert.equal(await query(instance, "SELECT current_setting('wrapper_test.empty') = '';"),
          "t");
        assert.equal(await query(instance, "SHOW work_mem;"), "64MB");
        assert.equal(await query(instance, "SHOW jit;"), "off");
        // The invariants hold whatever the caller sets.
        assert.equal(await query(instance, "SHOW listen_addresses;"), "127.0.0.1");
        assert.equal(await query(instance, "SHOW port;"), String(instance.port));
        assert.equal(await query(instance, "SHOW unix_socket_directories;"), "");
      },
    );
    await withPostgres({ installation, locale: { provider: "icu", icuLocale: "und" } },
      async instance => {
        assert.equal(
          await query(instance, "SELECT datlocprovider::text || ' ' || datlocale FROM pg_database "
            + "WHERE datname = current_database();"),
          "i und",
        );
      });
    // The identity check compares the data directory that the server reports without converting it to the client's
    // encoding, so a directory with a character outside ASCII works in a cluster that is not UTF-8.
    const codePage = windows ? await ansiCodePage() : undefined;
    const character = ["é", "ж", "日", "α"].find(candidate =>
      !windows || unchangedInCodePage(candidate, codePage ?? 0)
    );
    if (character !== undefined) {
      const parent = await parentDirectory();
      try {
        const directory = join(parent, character);
        await mkdir(directory);
        await withPostgres(
          { installation, directory, locale: { encoding: "LATIN1", provider: "libc" } },
          async instance => {
            assert.equal(
              await query(instance, "SELECT pg_encoding_to_char(encoding) FROM pg_database "
                + "WHERE datname = current_database();"),
              "LATIN1",
            );
          },
        );
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    }
  });

  test("runs transactions and concurrent sessions, and creates and drops databases", async () => {
    await withPostgres({ installation }, async instance => {
      await query(instance, "CREATE TABLE item (id int); CREATE TABLE barrier ();");
      await query(instance, "BEGIN; INSERT INTO item VALUES (1); ROLLBACK;");
      assert.equal(await query(instance, "SELECT count(*) FROM item;"), "0");
      // The writer keeps its transaction open until the test fills the barrier, however slow the machine is.
      const writer = query(instance,
        "BEGIN; INSERT INTO item VALUES (2); "
          + "DO $$ BEGIN WHILE NOT EXISTS (SELECT FROM barrier) LOOP PERFORM pg_sleep(0.05); "
          + "END LOOP; END $$; COMMIT;");
      // psql sends one statement at a time, so the insert is done once the loop runs.
      await waitForSession(instance, "DO $$");
      assert.equal(await query(instance, "SELECT count(*) FROM item;"), "0",
        "the open transaction is invisible");
      await query(instance, "INSERT INTO barrier DEFAULT VALUES;");
      await writer;
      assert.equal(await query(instance, "SELECT count(*) FROM item;"), "1");

      // psql on Windows receives PGDATABASE in the ANSI code page, and libpq sends those bytes unconverted, so it
      // connects by an ASCII name only. The wrapper's own statements travel as UTF-8 and store any name.
      if (windows) {
        const wide = "日本 ā";
        await instance.createDatabase(wide);
        assert.equal(
          await query(instance, `SELECT count(*) FROM pg_database WHERE datname = '${wide}';`),
          "1",
        );
        await instance.dropDatabase(wide);
      }
      const name = windows ? "da=ta \"q\" 'x'" : "da=ta \"q\" 'x' ü";
      await query(instance, 'CREATE ROLE "own=er ü";');
      await instance.createDatabase(name, { owner: "own=er ü" });
      assert.equal(await query(instance, "SELECT current_database();", name), name);
      assert.equal(
        await query(instance,
          `SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = '${
            name.replaceAll("'", "''")
          }';`),
        "own=er ü",
      );
      // A connected session; a drop without force would wait 5 seconds for it, then fail.
      const session = query(instance, "SELECT pg_sleep(60);", name).then(() => "not ended", String);
      await waitForSession(instance, "SELECT pg_sleep(60)");
      await instance.dropDatabase(name, { force: true });
      assert.match(await session, /terminating connection due to administrator command/);
      assert.equal(
        await query(instance, "SELECT count(*) FROM pg_database WHERE datname <> 'postgres' "
          + "AND NOT datistemplate;"),
        "0",
      );
      await assert.rejects(instance.createDatabase("bad\nname"), TypeError);
    });
  });

  test("encodes user, password and database names in every client value", async () => {
    const host = await ipv6Loopback() ? "::1" : "127.0.0.1";
    if (windows) {
      await assert.rejects(start({ user: "us=er é" }), /user must be ASCII on Windows/);
    }
    const options = {
      installation,
      host,
      user: windows ? "us=er;" : "us=er; é",
      password: "p:a@s/s\\w 'x'",
      database: windows ? "da=ta 'x'" : "da=ta 'x' ü",
    } as const;
    await withPostgres(options, async instance => {
      assert.equal(await query(instance, "SELECT current_user || '/' || current_database();"),
        `${options.user}/${options.database}`);
      const uri = new URL(instance.connectionString);
      assert.equal(decodeURIComponent(uri.username), options.user);
      assert.equal(decodeURIComponent(uri.password), options.password);
      assert.equal(decodeURIComponent(uri.pathname.slice(1)), options.database);
      // Every query() of these tests runs with it, so the server accepts what it requires.
      assert.equal(instance.clientEnvironment()["PGREQUIREAUTH"], "scram-sha-256");
      const config: ConnectionConfig = instance.connectionConfig("other");
      assert.deepEqual(config, {
        host,
        port: instance.port,
        user: options.user,
        password: options.password,
        database: "other",
      });
      for (const shown of [inspect(instance), JSON.stringify(instance)]) {
        assert.ok(!shown.includes(options.password), shown);
        assert.ok(!shown.includes(encodeURIComponent(options.password)), shown);
        assert.match(shown, /\[redacted\]/);
      }
    });
  });

  test("runs two independent instances at the same time", async () => {
    // Settled, not all: when only one start fails, the other instance must still be stopped.
    const settled = await Promise.allSettled([start(), start()]);
    const started = settled.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
    try {
      const failures = settled.flatMap(result =>
        result.status === "rejected" ? [result.reason as unknown] : []
      );
      if (failures.length > 0) throw new AggregateError(failures, "An instance did not start.");
      const [first, second] = started;
      assert.ok(first !== undefined && second !== undefined);
      assert.notEqual(first.port, second.port);
      assert.notEqual(first.directory, second.directory);
      await query(first, "CREATE TABLE only_first (id int);");
      assert.equal(
        await query(second, "SELECT count(*) FROM pg_tables WHERE tablename = 'only_first';"),
        "0",
      );
    } finally {
      await Promise.all(started.map(instance => instance.stop()));
    }
  });

  test("withPostgres stops the instance when the function fails", async () => {
    let directory = "";
    await assert.rejects(
      withPostgres({ installation }, instance => {
        directory = instance.directory;
        throw new Error("the function failed");
      }),
      /the function failed/,
    );
    await assert.rejects(lstat(directory), { code: "ENOENT" });
  });

  test("resolves an instance directory behind a symlink, which the identity check then passes", async () => {
    const parent = await parentDirectory();
    try {
      // A junction on Windows, which needs no symlink privilege; other platforms ignore the type.
      await symlink(parent, parent + "-link", "junction");
      await withPostgres({ installation, directory: parent + "-link" }, async instance => {
        assert.equal(dirname(instance.directory), parent);
        assert.equal(await query(instance, "SHOW data_directory;"),
          reported(join(instance.directory, "data")));
      });
    } finally {
      await rm(parent + "-link", { force: true });
      await rm(parent, { recursive: true, force: true });
    }
  });

  test("reports a server that exited on its own, and keeps its directory", async () => {
    const logged: string[] = [];
    const instance = await start({ onLog: line => logged.push(line) });
    try {
      // The server's lines reach onLog while it runs, without a stop() or another read that the wrapper triggers: on
      // Windows, the log is read every 200 ms.
      await query(instance, "DO $$ BEGIN RAISE LOG 'reaches onLog while the server runs'; END $$;");
      await delay(500);
      assert.ok(logged.some(line => line.endsWith("LOG:  reaches onLog while the server runs")),
        logged.join("\n"));
      // On Windows the wrapper learns no exit status.
      const expected = windows ? { code: null, signal: null } : { code: 0, signal: null };
      await shutDownImmediately(instance.directory);
      assert.deepEqual(await instance.exited, expected);
      assert.equal(instance.state, "exited");
      // The handle stops reading server.log once the server has ended, also without a stop(): a line that comes
      // later reaches no onLog. It comes after the log's last read, which follows the end within milliseconds, and the
      // check waits more than two of the 200 ms intervals at which Windows reads the log. stop() would read the log
      // once more as it closes it, so the check comes first.
      await delay(300);
      await appendFile(join(instance.directory, "server.log"), "after the end\n");
      await delay(500);
      assert.ok(!logged.includes("after the end"), "the log was still read after the server's end");
      await assert.rejects(instance.stop(), (error: unknown) => {
        assert.ok(error instanceof StopError);
        assert.equal(error.directory, instance.directory);
        assert.deepEqual(error.exit, expected);
        return true;
      });
      await assert.rejects(instance.createDatabase("x"), /the server is exited/);
      assert.ok((await stat(instance.directory)).isDirectory());
    } finally {
      if (await stopLeftover(instance)) {
        await rm(instance.directory, { recursive: true, force: true });
      }
    }
  });

  test("aborts in every phase, and leaves nothing behind", async () => {
    const parent = await parentDirectory();
    try {
      const phases: Array<[string, (line: string, source: string) => boolean, StartOptions?]> = [
        ["initdb", (_line, source) => source === "initdb"],
        ["start", (_line, source) => source === "server"],
        ["ready", line => line.includes("ready to accept connections")],
        // The first client to log in is the identity check that the ready phase runs, before the database exists. Its
        // backend logs the login, then waits post_auth_delay seconds before it answers the query, so the abort comes
        // while psql waits, also on Windows, where the wrapper reads the log every 200 ms.
        [
          "identity check",
          line => line.includes("connection authorized:"),
          { settings: { log_connections: "on", post_auth_delay: 2 } },
        ],
      ];
      for (const [phase, when, options] of phases) {
        const controller = new AbortController();
        const reason = new Error("aborted in phase " + phase);
        const linesAfterAbort: string[] = [];
        await assert.rejects(
          start({
            ...options,
            directory: parent,
            database: "other",
            signal: controller.signal,
            onLog: (line, source) => {
              if (controller.signal.aborted) linesAfterAbort.push(line);
              if (when(line, source)) controller.abort(reason);
            },
          }),
          (error: unknown) => error === reason,
        );
        assert.deepEqual(await readdir(parent), [], phase);
        if (phase === "identity check") {
          // A start that let the query finish would reject with the same reason, only later. The server's log tells them
          // apart: the backend was still waiting when the shutdown ended it, or, on Windows, when it missed its client.
          assert.ok(
            linesAfterAbort.some(line =>
              /terminating connection due to administrator command|connection to client lost/
                .test(line)
            ),
            linesAfterAbort.join("\n"),
          );
        }
      }
      // No line of output marks the bootstrap phase, so a hook aborts at its beginning: the bootstrap client's psql,
      // which would create the database, starts with the aborted signal and is ended at once.
      const bootstrapAbort = new AbortController();
      const bootstrapReason = new Error("aborted in phase bootstrap");
      await assert.rejects(
        startWithHooks({
          installation,
          directory: parent,
          database: "other",
          signal: bootstrapAbort.signal,
        }, {
          beforeBootstrap: () => {
            bootstrapAbort.abort(bootstrapReason);
            return Promise.resolve();
          },
        }),
        (error: unknown) => error === bootstrapReason,
      );
      assert.deepEqual(await readdir(parent), [], "bootstrap");
      if (windows) {
        // Windows lets initdb finish after an abort, because killing it would not end the programs that it runs.
        // When initdb then runs out of time, the start keeps the directory and names it besides the abort reason.
        // initdb prints its first line after about 0.2 s. With "durable" it also flushes the cluster to the disk, and
        // then runs for 6 to 7 s on a workstation and for less than 3 s on CI's faster runners. So the abort comes
        // well before the 1 s deadline, and the deadline before initdb's end.
        const controller = new AbortController();
        const reason = new Error("aborted while initdb runs");
        const error = await start({
          directory: parent,
          signal: controller.signal,
          durability: "durable",
          timeouts: { initdb: 1000 },
          onLog: (_line, source) => {
            if (source === "initdb") controller.abort(reason);
          },
        }).then(() => assert.fail("the start succeeded"), (rejection: unknown) => rejection);
        assert.ok(error instanceof AggregateError, inspect(error));
        assert.equal(error.errors[0], reason);
        assert.match(error.message, /initdb did not finish within 1000 ms/);
        const [kept] = await readdir(parent);
        assert.ok(kept !== undefined && error.message.includes(join(parent, kept)), error.message);
        await rm(join(parent, kept), { recursive: true, force: true, maxRetries: 100 });
      }
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  test("tries another port when the first one is taken, with one password file and one log", async () => {
    // The start draws its first port itself, so the test chooses it through a hook, to make it collide.
    const occupied = createServer();
    await new Promise<void>(resolve => occupied.listen(0, "127.0.0.1", resolve));
    const port = (occupied.address() as { port: number }).port;
    let instance: PostgresInstance | undefined;
    try {
      // Verbose messages, which put an error code before each message's text, still show that the port is taken.
      instance = await startWithHooks(
        { installation, settings: { log_error_verbosity: "verbose" } },
        { firstPort: port },
      );
      assert.notEqual(instance.port, port);
      assert.equal(await readFile(join(instance.directory, "pgpass"), "utf8"),
        passwordFileLine(instance.host, instance.port, instance.user, instance.password));
      const log = await readFile(join(instance.directory, "server.log"), "utf8");
      assert.match(log, new RegExp(`Is another postmaster already running on port ${port}\\?`));
      assert.match(log, /ready to accept connections/);
      assert.equal(await query(instance, "SELECT 1;"), "1");
      await instance.stop();
    } finally {
      occupied.close();
      await stopLeftover(instance);
    }
  });

  test("keeps the caller's session settings out of the wrapper's own sessions", async () => {
    const parent = await parentDirectory();
    try {
      const instance = await start({
        directory: parent,
        database: "app",
        settings: {
          session_preload_libraries: "missing",
          local_preload_libraries: "missing",
          statement_timeout: 1,
          // Too short a value would end every session, the wrapper's too, while it is being set up.
          transaction_timeout: 60_000,
          idle_session_timeout: 60_000,
          default_transaction_read_only: true,
          search_path: "app, pg_catalog",
        },
      });
      await instance.createDatabase("second");
      // Read back, because some of them would show no effect on the start and createDatabase().
      const psql = instance.installation.executables.psql;
      const client = bootstrapClient(
        psql,
        childEnvironment(dirname(psql), join(instance.directory, "openssl.cnf")),
        {
          host: instance.host,
          port: instance.port,
          user: instance.user,
          passwordFile: join(instance.directory, "pgpass"),
        },
      );
      const settings = await runSql(
        client,
        "SELECT name || '=' || setting FROM pg_settings WHERE name IN ('default_transaction_read_only', "
          + "'idle_session_timeout', 'local_preload_libraries', 'search_path', 'session_preload_libraries', "
          + "'statement_timeout', 'transaction_timeout') ORDER BY name COLLATE \"C\";",
        30_000,
      );
      assert.deepEqual(settings.trim().split(/\r?\n/), [
        "default_transaction_read_only=off",
        "idle_session_timeout=0",
        "local_preload_libraries=",
        "search_path=pg_catalog",
        "session_preload_libraries=",
        "statement_timeout=0",
        "transaction_timeout=0",
      ]);
      // The caller's own sessions do get them: PostgreSQL refuses each one for the missing library.
      await assert.rejects(query(instance, "SELECT 1;"), /could not access file "missing"/);
      await instance.stop();
      assert.deepEqual(await readdir(parent), []);
    } finally {
      await cleanUp(parent);
    }
  });

  test("keeps the directory of a server that ends on its own during the start, also after an abort", async () => {
    const parent = await parentDirectory();
    try {
      // With keepDirectory too, so that only the end on its own can be why the error names the directory.
      for (const [abort, keepDirectory] of [[false, false], [true, false], [true, true]]) {
        const controller = new AbortController();
        const reason = new Error("aborted after the server ended");
        const error = await startWithHooks(
          {
            installation,
            directory: parent,
            database: "other",
            signal: controller.signal,
            keepDirectory,
          },
          {
            // Between the identity check and the database's creation, which then fails. The hook waits for the end, so
            // that the cleanup finds a server that has ended instead of racing its stop against the shutdown: a
            // shutdown that ends with exit code 0 while the cleanup's stop runs counts as the stop's.
            beforeBootstrap: async ({ directory, serverExit }) => {
              await shutDownImmediately(directory);
              await serverExit;
              if (abort) controller.abort(reason);
            },
          },
        ).then(() => assert.fail("the start succeeded"), (rejection: unknown) => rejection);
        const kept = (await readdir(parent)).map(entry => join(parent, entry));
        assert.equal(kept.length, 1, kept.join(", "));
        const [directory = ""] = kept;
        assert.ok((await stat(join(directory, "data"))).isDirectory());
        if (abort) {
          // The abort's reason comes first; the second error names the directory.
          assert.ok(error instanceof AggregateError, inspect(error));
          assert.equal(error.errors[0], reason);
          assert.ok(String(error.errors[1]).includes(
            `ended on its own during the start; its directory is kept: ${directory}`,
          ), inspect(error));
        } else {
          assert.ok(error instanceof StartError, inspect(error));
          assert.equal(error.phase, "bootstrap");
          assert.equal(error.directory, directory);
        }
        await rm(directory, { recursive: true, force: true, maxRetries: 10 });
      }
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  test("hides the password when PostgreSQL refuses initdb's password statement", async () => {
    // The options refuse every user name known to make the statement fail, so this test runs initdb itself, with
    // the start's filter and "none", which PostgreSQL reserves.
    const parent = await parentDirectory();
    const password = "never-shown-4Rt8Yp2Qx6Wm";
    const lines: string[] = [];
    try {
      const { executables } = await openInstallation(installation ?? "");
      const passwordFile = join(parent, "pwfile");
      await writeFile(passwordFile, password + "\n", { mode: 0o600 });
      const opensslConfiguration = join(parent, "openssl.cnf");
      await writeFile(opensslConfiguration, "");
      const result = await run(executables.initdb, [
        "-D",
        join(parent, "data"),
        "-U",
        "none",
        "--pwfile=" + passwordFile,
        "--no-instructions",
      ], {
        environment: childEnvironment(dirname(executables.initdb), opensslConfiguration),
        timeout: 60_000,
        redactLine: hideInitdbPassword,
        onLine: line => lines.push(line),
      });
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /WITH PASSWORD E'\[hidden\]$/m);
      // A fragment as well: a filter that stopped too early would show the rest of the password.
      for (const shown of [result.output, lines.join("\n")]) {
        assert.ok(!shown.includes("4Rt8Yp2Q"), shown);
      }
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  test("passes initdb's and the server's lines to onLog, and protects initdb's password file", async () => {
    const parent = await parentDirectory();
    const sources = new Set<string>();
    let passwordFileMode: number | undefined;
    let instance: PostgresInstance | undefined;
    try {
      instance = await start({
        directory: parent,
        onLog: (_line, source) => {
          sources.add(source);
          // The file exists only while initdb runs. Windows ignores modes: the file inherits the instance
          // directory's access list, which the first test checks for the files that the start writes there.
          if (source === "initdb" && passwordFileMode === undefined && !windows) {
            const [entry = ""] = readdirSync(parent);
            passwordFileMode = statSync(join(parent, entry, "pwfile")).mode & 0o777;
          }
        },
      });
      assert.deepEqual([...sources].sort(), ["initdb", "server"]);
      if (!windows) assert.equal(passwordFileMode, 0o600);
      assert.ok(!(await readdir(instance.directory)).includes("pwfile"));
      await instance.stop();
    } finally {
      if (await stopLeftover(instance)) await rm(parent, { recursive: true, force: true });
    }
  });

  test("fails with typed errors without the password, and deletes what it created", async () => {
    const parent = await parentDirectory();
    // The password travels only in private files, the options refuse the user names known to make initdb print its
    // password statement, and the start hides that statement's password for any other failure: no message, log,
    // cause or onLog line contains it.
    const password = "never-in-an-error-7Kq2Zr9wXc4Vb8Nm";
    const logged: string[] = [];
    const startLogged = (options: StartOptions): Promise<PostgresInstance> =>
      start({ ...options, onLog: line => logged.push(line) });
    const withoutPassword = (error: unknown): void => {
      const shown = inspect(error, { depth: 10 });
      assert.ok(!shown.includes(password), shown);
    };
    try {
      await assert.rejects(startLogged({ directory: join(parent, "missing"), password }),
        (error: unknown) => {
          assert.ok(error instanceof StartError);
          assert.equal(error.phase, "preflight");
          withoutPassword(error);
          return true;
        });
      // initdb runs the programs of its own directory through /bin/sh, which would run $(...) in the path. On Windows
      // pg_ctl passes the path through cmd.exe, which expands %. The other character would split the path in PATH.
      const copies = await parentDirectory();
      try {
        let copy = join(copies, "installation");
        await cp(installation ?? "", copy, { recursive: true, verbatimSymlinks: true });
        const refused: ReadonlyArray<readonly [string, RegExp]> = windows
          ? [
            ["installation %PATH%", /contains %, which cmd\.exe expands/],
            ["a;b", /contains ;, which/],
          ]
          : [["installation $(true)", /passes it to a shell/], ["a:b", /contains :, which/]];
        for (const [name, problem] of refused) {
          const renamed = join(copies, name);
          await rename(copy, renamed);
          copy = renamed;
          await assert.rejects(startLogged({ installation: copy, directory: parent, password }),
            (error: unknown) => {
              assert.ok(error instanceof StartError);
              assert.equal(error.phase, "preflight");
              assert.match(error.message, problem);
              withoutPassword(error);
              return true;
            });
        }
      } finally {
        await rm(copies, { recursive: true, force: true });
      }
      await assert.rejects(
        startLogged({ directory: parent, password, locale: { encoding: "NO_SUCH_ENCODING" } }),
        (error: unknown) => {
          assert.ok(error instanceof StartError);
          assert.equal(error.phase, "initdb");
          assert.equal(error.exitCode, 1);
          assert.match(error.log, /NO_SUCH_ENCODING/);
          assert.equal(error.directory, undefined);
          withoutPassword(error);
          return true;
        },
      );
      await assert.rejects(startLogged({ directory: parent, password, timeouts: { startup: 1 } }),
        (error: unknown) => {
          assert.ok(error instanceof StartError);
          assert.match(error.phase, /^(start|ready)$/);
          assert.match(error.message, /not ready within 1 ms/);
          withoutPassword(error);
          return true;
        });
      const occupied = createServer();
      await new Promise<void>(resolve => occupied.listen(0, "127.0.0.1", resolve));
      const port = (occupied.address() as { port: number }).port;
      try {
        await assert.rejects(startLogged({ directory: parent, password, port }),
          (error: unknown) => {
            assert.ok(error instanceof StartError);
            assert.equal(error.phase, "start");
            assert.match(error.message, new RegExp(`Port ${port} is taken`));
            assert.match(error.log,
              new RegExp(`Is another postmaster already running on port ${port}\\?`));
            withoutPassword(error);
            return true;
          });
      } finally {
        occupied.close();
      }
      // A statement of the bootstrap client fails, which puts psql's output into the error.
      await assert.rejects(startLogged({ directory: parent, password, database: "template1" }),
        (error: unknown) => {
          assert.ok(error instanceof StartError);
          assert.equal(error.phase, "bootstrap");
          assert.equal(error.exitCode, 3);
          assert.match(error.log, /database "template1" already exists/);
          assert.equal(error.directory, undefined);
          withoutPassword(error);
          return true;
        });
      // A misspelled setting, which the options cannot know, ends the server at its start, and the log names it. As
      // after any other end of the server on its own, the directory is kept for diagnosis.
      let keptBySetting: string | undefined;
      await assert.rejects(
        startLogged({ directory: parent, password, settings: { wrok_mem: "64MB" } }),
        (error: unknown) => {
          assert.ok(error instanceof StartError, inspect(error));
          assert.equal(error.phase, "start");
          assert.match(error.log, /unrecognized configuration parameter "wrok_mem"/);
          assert.equal(dirname(error.directory ?? ""), parent);
          keptBySetting = error.directory;
          withoutPassword(error);
          return true;
        },
      );
      if (keptBySetting !== undefined) {
        await rm(keptBySetting, { recursive: true, force: true, maxRetries: 100 });
      }
      // The deadline kills initdb with every process it started, so the directory is deleted too. Windows ends only
      // initdb, so the directory is kept, and the test deletes it once nothing uses it any more.
      let keptByInitdb: string | undefined;
      await assert.rejects(startLogged({ directory: parent, password, timeouts: { initdb: 1 } }),
        (error: unknown) => {
          assert.ok(error instanceof StartError);
          assert.equal(error.phase, "initdb");
          assert.match(error.message, /initdb did not finish within 1 ms/);
          if (windows) {
            assert.ok(error.directory !== undefined);
            assert.match(error.message, /so it is kept/);
            keptByInitdb = error.directory;
          } else {
            assert.equal(error.directory, undefined);
          }
          withoutPassword(error);
          return true;
        });
      if (keptByInitdb !== undefined) {
        await rm(keptByInitdb, { recursive: true, force: true, maxRetries: 100 });
      }
      assert.ok(logged.length > 0);
      assert.ok(!logged.join("\n").includes(password), "an onLog line contains the password");
      assert.deepEqual(await readdir(parent), []);
      await withPostgres({ installation, directory: parent, keepDirectory: true }, async () => {});
      const [kept] = await readdir(parent);
      assert.ok(kept?.startsWith("portable-postgres-"),
        "keepDirectory keeps the stopped instance's directory");
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  test(
    "on Windows, refuses paths that cmd.exe or the ANSI code page would change, and accepts the others",
    {
      skip: !windows && "Windows only",
    },
    async () => {
      const parent = await parentDirectory();
      try {
        const codePage = await ansiCodePage();
        const refuse = async (name: string, message: RegExp): Promise<void> => {
          const directory = join(parent, name);
          await mkdir(directory);
          await assert.rejects(start({ directory }), (error: unknown) => {
            assert.ok(error instanceof StartError);
            assert.equal(error.phase, "preflight");
            assert.match(error.message, message);
            return true;
          });
          assert.deepEqual(await readdir(directory), [], name);
        };
        await refuse("a%b", /contains %, which cmd\.exe expands/);
        await refuse("a!b", /contains !, which cmd\.exe expands/);
        if (codePage !== 65_001) {
          await refuse("outside \u{1F600}", /do not reach PostgreSQL unchanged|could not be read/);
        }
        // A character of the code page reaches the programs unchanged, so such a path works.
        const inside = ["é", "ж", "日", "α"].find(character =>
          unchangedInCodePage(character, codePage ?? 0)
        );
        if (inside !== undefined) {
          const directory = join(parent, "inside " + inside);
          await mkdir(directory);
          await withPostgres({ installation, directory }, async instance => {
            assert.equal(dirname(instance.directory), directory);
            assert.equal(await query(instance, "SELECT 1;"), "1");
          });
        }
        // The start resolves a short name, so the identity check compares the server's long form with its own.
        const short = await shortPath(parent);
        if (short !== parent) {
          await withPostgres({ installation, directory: short }, async instance => {
            assert.equal(dirname(instance.directory), parent);
            assert.equal(await query(instance, "SELECT 1;"), "1");
          });
        }
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    },
  );

  test("on Windows, names both causes of a program that cannot be loaded", {
    skip: !windows && "Windows only",
  }, async () => {
    const parent = await parentDirectory();
    const copy = join(parent, "installation");
    const instances = join(parent, "instances");
    try {
      await cp(installation ?? "", copy, { recursive: true });
      await mkdir(instances);
      // One of the archive's own libraries, which the manifest check of a start does not look for.
      await rm(join(copy, "bin", "libpq.dll"));
      await assert.rejects(startPostgres({ installation: copy, directory: instances }),
        (error: unknown) => {
          assert.ok(error instanceof StartError);
          assert.equal(error.phase, "initdb");
          assert.equal(error.exitCode, 0xC0_00_01_35);
          assert.match(error.message, /the installation is damaged.*lacks .*ucrtbase\.dll/);
          return true;
        });
      assert.deepEqual(await readdir(instances), []);
    } finally {
      await cleanUp(parent);
    }
  });

  test("on Windows, sends no stop signal while it cannot confirm the server's identity", {
    skip: !windows && "Windows only",
  }, async () => {
    const instance = await start();
    const passwordFile = join(instance.directory, "pgpass");
    const original = await readFile(passwordFile, "utf8");
    try {
      // The identity query logs in with this file; a wrong password fails it, as a server that is not ours would.
      await writeFile(passwordFile,
        passwordFileLine(instance.host, instance.port, instance.user, "wrong password"));
      await assert.rejects(instance.stop(), (error: unknown) => {
        assert.ok(error instanceof StopError);
        assert.match(error.message, /sent the server no stop signal/);
        assert.equal(error.directory, instance.directory);
        return true;
      });
      assert.equal(instance.state, "ready");
      await writeFile(passwordFile, original);
      assert.equal(await query(instance, "SELECT 1;"), "1", "the server still serves");
      // A later stop() tries again, and stops the server once it confirms the identity.
      await instance.stop();
      assert.equal(instance.state, "stopped");
      await assert.rejects(lstat(instance.directory), { code: "ENOENT" });
    } finally {
      await writeFile(passwordFile, original).catch(() => {});
      await stopLeftover(instance);
    }
  });

  test("on Windows, lets pg_ctl stop signal no other process that postmaster.pid names", {
    skip: !windows && "Windows only",
  }, async () => {
    // PostgreSQL on Windows signals a server through a pipe that the server creates, named after its process ID, so a
    // postmaster.pid whose process ID now belongs to another program reaches nothing. The stop relies on that.
    const parent = await parentDirectory();
    const data = join(parent, "data");
    // It ends by itself, also when this process dies before its cleanup.
    const decoy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120_000);"], {
      stdio: "ignore",
      windowsHide: true,
    });
    try {
      assert.ok(decoy.pid !== undefined);
      await mkdir(data);
      // pg_ctl takes a directory with PG_VERSION for a cluster.
      await writeFile(join(data, "PG_VERSION"), "18\n");
      await writeFile(join(data, "postmaster.pid"), `${decoy.pid}\n${data}\n`);
      await writeFile(join(parent, "openssl.cnf"), "");
      const { pg_ctl: program } = (await openInstallation(installation ?? "")).executables;
      const result = await run(program, ["-D", data, "stop", "-m", "immediate", "-W"], {
        environment: childEnvironment(dirname(program), join(parent, "openssl.cnf")),
        timeout: 30_000,
      });
      // The message, in any language, names the process ID that pg_ctl tried to signal.
      assert.equal(result.code, 1, result.output);
      assert.ok(result.output.includes(String(decoy.pid)), result.output);
      await delay(1000);
      assert.equal(decoy.exitCode, null, "the decoy ended");
      assert.equal(decoy.signalCode, null, "the decoy ended");
    } finally {
      if (decoy.exitCode === null && decoy.signalCode === null) {
        decoy.kill();
        await once(decoy, "exit");
      }
      await rm(parent, { recursive: true, force: true });
    }
  });

  test("on Windows, sends no stop signal during a shutdown that something else started", {
    skip: !windows && "Windows only",
  }, async () => {
    const instance = await start();
    let session: ChildProcess | undefined;
    try {
      // A smart shutdown that something else started waits for the open session and refuses new connections, the
      // identity query's too, so stop() again sends nothing and names the cause.
      const psql = instance.installation.executables.psql;
      session = spawn(psql, ["--no-psqlrc", "--command=SELECT pg_sleep(300);"], {
        env: { PATH: dirname(psql), LC_ALL: "C", ...instance.clientEnvironment() },
        stdio: "ignore",
      });
      await waitForSession(instance, "SELECT pg_sleep");
      const data = join(instance.directory, "data");
      await pgCtl(instance.directory, "stop", "-m", "smart", "--no-wait");
      const deadline = Date.now() + 30_000;
      while ((await readPostmasterStatus(data))?.status !== "stopping") {
        assert.ok(Date.now() < deadline, "the server did not begin its smart shutdown within 30 s");
        await delay(50);
      }
      await assert.rejects(instance.stop(), (error: unknown) => {
        assert.ok(error instanceof StopError);
        assert.match(error.message, /sent the server no stop signal.*shutting down/s);
        assert.equal(error.directory, instance.directory);
        return true;
      });
      assert.equal(instance.state, "ready");
      // The test ends the shutdown itself; stop() then reports that the server ended on its own.
      await pgCtl(instance.directory, "stop", "-m", "fast");
      // Read through a function: the assertion above narrows the property, which the server's end changes.
      const state = (): string => instance.state;
      while (state() !== "exited") {
        assert.ok(Date.now() < deadline + 30_000, "the handle did not see the server's end");
        await delay(100);
      }
      await assert.rejects(instance.stop(), /exited on its own/);
    } finally {
      session?.kill();
      if (await stopLeftover(instance)) {
        await rm(instance.directory, { recursive: true, force: true });
      }
    }
  });

  test("on Windows, reports the end only after a backend that outlives its killed postmaster", {
    skip: !windows && "Windows only",
  }, async () => {
    const instance = await start();
    // Read by the backend's loop through a path relative to the data directory. No new connection could tell the
    // backend to stop once the postmaster is gone, but a file can.
    const barrier = join(instance.directory, "data", "barrier");
    let busy: Promise<string> | undefined;
    try {
      // A loop without waits: the backend notices the postmaster's death only when it next waits, after the loop. The
      // loop runs until the test creates the barrier file, and at most two minutes should the test fail first.
      busy = query(instance,
        "DO $$ BEGIN WHILE pg_stat_file('barrier', true) IS NULL "
          + "AND clock_timestamp() < statement_timestamp() + interval '120 seconds' LOOP END LOOP; END $$;");
      // Handled now, and awaited below: a failure before then must not count as an unhandled rejection.
      void busy.catch(() => {});
      await waitForSession(instance, "DO $$");
      const pid = (await readPostmasterStatus(join(instance.directory, "data")))?.pid;
      assert.ok(pid !== undefined);
      let ended = false;
      void instance.exited.then(() => (ended = true));
      process.kill(pid);
      // Time for the postmaster's other processes, which notice its death at once, to end: the backend still loops, so
      // an end reported before the barrier is a wrong one.
      await delay(3000);
      assert.ok(!ended, "the end was reported while a backend still ran");
      await writeFile(barrier, "");
      await busy;
      assert.deepEqual(await instance.exited, { code: null, signal: null });
      assert.equal(instance.state, "exited");
    } finally {
      // The loop must not outlive a failed test.
      await writeFile(barrier, "").catch(() => {});
      await busy?.catch(() => {});
      if (await stopLeftover(instance)) {
        await rm(instance.directory, { recursive: true, force: true, maxRetries: 10 });
      }
    }
  });

  test(
    "on Windows, leaves running and names a server that the failed start's cleanup never sees ready",
    {
      skip: !windows && "Windows only",
    },
    async () => {
      const parent = await parentDirectory();
      /** The directory of the server that the failed start left running, until the test has ended it. */
      let running: string | undefined;
      try {
        // Neither the start nor its cleanup waits long enough for a server that needs about a second.
        const error = await start({ directory: parent, timeouts: { startup: 1, stop: 1 } })
          .then(() => assert.fail("the start succeeded"), (rejection: unknown) => rejection);
        const [kept] = await readdir(parent);
        if (kept !== undefined) running = join(parent, kept);
        assert.ok(running !== undefined);
        assert.ok(error instanceof AggregateError, inspect(error));
        assert.ok(error.errors[0] instanceof StartError, inspect(error));
        // Usually the server is not ready yet. On a machine that stalls for a second, the cleanup can find it ready and
        // then fail to confirm its identity within the step of 1 ms; that release is the same. The fakes of the Windows
        // server control check each reason on its own.
        assert.match(error.message,
          /(not ready within 1 ms, so the wrapper could not confirm its identity|could not confirm that the server on its port is its own)/);
        assert.match(error.message, /\. The wrapper no longer waits for its end\. It may still /);
        assert.ok(
          error.message.includes(
            `stop -D "${join(running, "data")}" -m fast ends it. Its directory is kept: ${running}`,
          ),
          error.message,
        );
        // The server comes up all the same, and the test ends it as the message says.
        await endStartedServer(running);
        running = undefined;
      } finally {
        // Deleting the files of a running server fails on Windows, or breaks the server, so a test that failed first
        // ends it, and keeps the directory when that fails too.
        if (running !== undefined) {
          await endStartedServer(running).then(() => (running = undefined), () => {});
        }
        if (running === undefined) {
          await rm(parent, { recursive: true, force: true, maxRetries: 10 });
        }
      }
    },
  );

  test("on Windows, passes pg_ctl's own errors to the log", {
    skip: !windows && "Windows only",
  }, async () => {
    const parent = await parentDirectory();
    try {
      // pg_ctl refuses a data directory without PG_VERSION on its standard error, before it runs cmd.exe or the
      // server, so only its own message can explain the end. "pg_ctl:" is the program's name, in every language.
      const { executables } = await openInstallation(installation ?? "");
      const data = join(parent, "data");
      await mkdir(data);
      const log = new ServerLog(join(parent, "server.log"), undefined, { follow: true });
      const server = startWindowsServer({
        pgCtl: executables.pg_ctl,
        dataDirectory: data,
        invariants: [],
        environment: { SYSTEMROOT: process.env["SYSTEMROOT"] ?? "C:\\Windows" },
        log,
        confirmIdentity: () => Promise.resolve(undefined),
      });
      assert.deepEqual(await server.exit, { code: null, signal: null });
      assert.match(log.tail(), /^pg_ctl: /m);
      await log.close();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
