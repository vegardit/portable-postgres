/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Starts and stops real servers from the extracted release archive that `PORTABLE_POSTGRES_TEST_INSTALLATION` names,
 * on Linux and macOS, as an unprivileged user. The tests talk to the servers through the installation's `psql` and
 * the handle's `clientEnvironment()`.
 */
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import {
  cp,
  lstat,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";
import { childEnvironment, run } from "../src/child.ts";
import { StartError, StopError } from "../src/errors.ts";
import type { ConnectionConfig } from "../src/index.ts";
import type { PostgresInstance } from "../src/instance.ts";
import { openInstallation } from "../src/installation.ts";
import type { StartOptions } from "../src/options.ts";
import { hideInitdbPassword, startPostgres, withPostgres } from "../src/start.ts";

const installation = process.env["PORTABLE_POSTGRES_TEST_INSTALLATION"];
const skip = installation === undefined
  ? "PORTABLE_POSTGRES_TEST_INSTALLATION is not set"
  : process.platform === "win32"
    ? "the Windows lifecycle is not implemented yet"
    : process.getuid?.() === 0
      ? "PostgreSQL refuses to run as root"
      : false;

/** Runs SQL through the installation's psql with nothing but the handle's client environment. */
async function query(instance: PostgresInstance, sql: string, database?: string): Promise<string> {
  const psql = instance.installation.executables.psql;
  const result = await run(psql, [
    "--no-psqlrc",
    "--no-align",
    "--tuples-only",
    "--set=ON_ERROR_STOP=1",
  ], {
    environment: { PATH: dirname(psql), LC_ALL: "C", ...instance.clientEnvironment(database) },
    input: sql,
    timeout: 30_000,
  });
  assert.equal(result.code, 0, result.output);
  return result.stdout.trim();
}

/**
 * A new parent directory for one test, so that the test can check what is left in it. Resolved, because macOS keeps
 * the temporary directory behind a symlink and the wrapper reports resolved paths.
 */
async function parentDirectory(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "portable-postgres-test-")));
}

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
  const deadline = Date.now() + 30_000;
  while (await query(instance, sql) !== "1") {
    assert.ok(Date.now() < deadline, `no session ran ${prefix} within 30 s`);
    await delay(50);
  }
}

async function mode(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}

async function ipv6Loopback(): Promise<boolean> {
  const server = createServer();
  return new Promise(resolve => {
    server.once("error", () => resolve(false));
    server.listen(0, "::1", () => server.close(() => resolve(true)));
  });
}

describe("the lifecycle on Linux and macOS", { skip }, () => {
  test("starts, answers, and stops and deletes its directory", async () => {
    const parent = await parentDirectory();
    let instance: PostgresInstance | undefined;
    try {
      instance = await start({ directory: parent });
      assert.equal(instance.state, "ready");
      assert.equal(dirname(instance.directory), parent);
      assert.equal(await query(instance, "SELECT 1;"), "1");
      assert.match(await query(instance, "SHOW server_version;"), /^18\./);
      assert.equal(await mode(instance.directory), 0o700);
      assert.equal(await mode(join(instance.directory, "data")), 0o700);
      assert.equal(await mode(join(instance.directory, "pgpass")), 0o600);
      assert.equal(await mode(join(instance.directory, "openssl.cnf")), 0o600);
      assert.equal(await mode(join(instance.directory, "owner.json")), 0o600);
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
    await withPostgres({ installation }, async instance => {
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
    });
    await withPostgres(
      { installation, durability: "durable", locale: { builtinLocale: "PG_UNICODE_FAST" } },
      async instance => {
        assert.equal(await query(instance, "SHOW fsync;"), "on");
        assert.equal(
          await query(instance,
            "SELECT datlocale FROM pg_database WHERE datname = current_database();"),
          "PG_UNICODE_FAST",
        );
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

      const name = "da=ta \"q\" 'x' ü";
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
    const options = {
      installation,
      host,
      user: "us=er; é",
      password: "p:a@s/s\\w 'x'",
      database: "da=ta 'x' ü",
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
      await symlink(parent, parent + "-link");
      await withPostgres({ installation, directory: parent + "-link" }, async instance => {
        assert.equal(dirname(instance.directory), parent);
        assert.equal(await query(instance, "SHOW data_directory;"),
          join(instance.directory, "data"));
      });
    } finally {
      await rm(parent + "-link", { force: true });
      await rm(parent, { recursive: true, force: true });
    }
  });

  test("reports a server that exited on its own, and keeps its directory", async () => {
    const instance = await start();
    try {
      const pid = Number(
        (await readFile(join(instance.directory, "data", "postmaster.pid"), "utf8")).split("\n")[0],
      );
      // An immediate shutdown that the handle did not ask for. Unlike SIGKILL, it removes the server's System V
      // shared memory, which a killed server leaves behind in the kernel.
      process.kill(pid, "SIGQUIT");
      assert.deepEqual(await instance.exited, { code: 0, signal: null });
      assert.equal(instance.state, "exited");
      await assert.rejects(instance.stop(), (error: unknown) => {
        assert.ok(error instanceof StopError);
        assert.equal(error.directory, instance.directory);
        assert.deepEqual(error.exit, { code: 0, signal: null });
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
      const phases: Array<[string, (line: string, source: string) => boolean]> = [
        ["initdb", (_line, source) => source === "initdb"],
        ["start", (_line, source) => source === "server"],
        ["ready", line => line.includes("ready to accept connections")],
      ];
      for (const [phase, when] of phases) {
        const controller = new AbortController();
        const reason = new Error("aborted in phase " + phase);
        await assert.rejects(
          start({
            directory: parent,
            database: "other",
            signal: controller.signal,
            onLog: (line, source) => {
              if (when(line, source)) controller.abort(reason);
            },
          }),
          (error: unknown) => error === reason,
        );
        assert.deepEqual(await readdir(parent), [], phase);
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
          // The file exists only while initdb runs.
          if (source === "initdb" && passwordFileMode === undefined) {
            const [entry = ""] = readdirSync(parent);
            passwordFileMode = statSync(join(parent, entry, "pwfile")).mode & 0o777;
          }
        },
      });
      assert.deepEqual([...sources].sort(), ["initdb", "server"]);
      assert.equal(passwordFileMode, 0o600);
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
      // initdb runs the programs of its own directory through /bin/sh, which would run $(...) in the path.
      const copy = join(await parentDirectory(), "installation $(true)");
      try {
        await cp(installation ?? "", copy, { recursive: true, verbatimSymlinks: true });
        await assert.rejects(startLogged({ installation: copy, directory: parent, password }),
          (error: unknown) => {
            assert.ok(error instanceof StartError);
            assert.equal(error.phase, "preflight");
            assert.match(error.message, /passes it to a shell/);
            withoutPassword(error);
            return true;
          });
      } finally {
        await rm(dirname(copy), { recursive: true, force: true });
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
      // The deadline kills initdb with every process it started, so the directory is deleted too.
      await assert.rejects(startLogged({ directory: parent, password, timeouts: { initdb: 1 } }),
        (error: unknown) => {
          assert.ok(error instanceof StartError);
          assert.equal(error.phase, "initdb");
          assert.match(error.message, /initdb did not finish within 1 ms/);
          assert.equal(error.directory, undefined);
          withoutPassword(error);
          return true;
        });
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
});
