/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The security boundaries of the wrapper, with real servers: neither the caller's `PG*` variables nor an OpenSSL
 * configuration of the host or the caller reaches the wrapper's programs, nor the installation's programs that a
 * caller runs with `bundledClientEnvironment()`; the server refuses a wrong password, a login without one, a Unix
 * socket and connections to other addresses of the host; another program on the port that asks for the password in
 * clear text or lets a client in without one gets nothing. No file but the password file and no log line contains
 * the password.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe } from "node:test";
import { identityProblem } from "../src/bootstrap.ts";
import { childEnvironment, run } from "../src/child.ts";
import { openInstallation } from "../src/installation.ts";
import { instanceParts, type PostgresInstance } from "../src/instance.ts";
import { startPostgres } from "../src/start.ts";
import { cleanUp, installation, parentDirectory, skip, test } from "./real-server.ts";

const windows = process.platform === "win32";
const password = "never-in-a-log-5Rt8Kw2Qz7Xm4Nb9";
const hostileOpenssl = join(import.meta.dirname, "hostile-openssl.cnf");

/** Runs `SELECT 1` through the installation's psql in `environment`. */
async function selectOne(
  instance: PostgresInstance,
  environment: Readonly<Record<string, string>>,
): Promise<{ code: number | null; stdout: string; output: string }> {
  return run(instance.installation.executables.psql, [
    "--no-psqlrc",
    "--no-password",
    "--tuples-only",
    "--command=SELECT 1;",
  ], { environment, timeout: 30_000 });
}

/**
 * Runs `SELECT 1` through the installation's psql with the instance's environment for the installation's programs and
 * `changes`: so also on a host whose OpenSSL configuration breaks the archive's OpenSSL.
 */
async function psql(
  instance: PostgresInstance,
  changes: Readonly<Record<string, string>>,
): Promise<{ code: number | null; output: string }> {
  return selectOne(instance, { ...instance.bundledClientEnvironment(), ...changes });
}

/** Sets variables of this process while `action` runs, as a caller's environment would hold them. */
async function withVariables<T>(
  variables: Readonly<Record<string, string>>,
  action: () => T | Promise<T>,
): Promise<T> {
  const saved = Object.keys(variables).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, variables);
  try {
    return await action();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  }
}

/** Whether a TCP connection to the address and port is accepted within 5 s. */
async function accepts(host: string, port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host, port, timeout: 5000 });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(false));
  });
}

/** Asserts that no file of an instance directory but its password file contains the password. */
async function onlyInPasswordFile(directory: string, passwordFile: string): Promise<void> {
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || path === passwordFile) continue;
    assert.ok(!(await readFile(path)).includes(password), `${path} contains the password`);
  }
}

/** A message of PostgreSQL's protocol: its type, its length including the length field, and its body. */
function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, "latin1");
  header.writeInt32BE(4 + body.length, 1);
  return Buffer.concat([header, body]);
}

function int32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
}

interface FakeServer {
  readonly connections: () => number;
  /** The types of the messages that clients sent after their startup message, such as "p" for a password. */
  readonly received: () => readonly string[];
  readonly close: () => Promise<void>;
}

/**
 * Another program on the port of a server that has ended, which speaks just enough of PostgreSQL's protocol: after the
 * startup message it asks for the password in clear text, or lets the client in without one and waits for a query.
 */
async function fakeServer(
  mode: "cleartext" | "no authentication",
  host: string,
  port: number,
): Promise<FakeServer> {
  const received: string[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  const server: Server = createServer(socket => {
    connections += 1;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    let started = false;
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (!started) {
          if (buffer.length < 8 || buffer.length < buffer.readInt32BE(0)) return;
          const code = buffer.readInt32BE(4);
          buffer = buffer.subarray(buffer.readInt32BE(0));
          // A request for SSL or GSSAPI encryption gets "N"; the client then sends its startup message.
          if (code === 80_877_103 || code === 80_877_104) {
            socket.write("N");
            continue;
          }
          started = true;
          socket.write(mode === "cleartext"
            ? message("R", int32(3))
            : Buffer.concat([message("R", int32(0)), message("Z", Buffer.from("I"))]));
          continue;
        }
        if (buffer.length < 5 || buffer.length < 1 + buffer.readInt32BE(1)) return;
        received.push(String.fromCodePoint(buffer[0] ?? 0));
        buffer = buffer.subarray(1 + buffer.readInt32BE(1));
      }
    });
  });
  // Rejects when another program took the port in the meantime, instead of an "error" that nobody handles.
  server.listen(port, host);
  await once(server, "listening");
  return {
    connections: () => connections,
    received: () => received,
    close: async () => {
      // A client that still waits for an answer would keep close() waiting.
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

describe("the security boundaries", { skip }, () => {
  test(
    "ignores the caller's PG variables, and refuses wrong and missing passwords, sockets and other addresses",
    async () => {
      const parent = await parentDirectory();
      // In a directory of their own: the cleanup takes every entry of the parent for an instance directory.
      const hostile = join(parent, "hostile");
      await mkdir(hostile);
      await writeFile(join(hostile, "pgpass"), "*:*:*:*:wrong\n", { mode: 0o600 });
      await writeFile(join(hostile, "service"), "[hostile]\nhost=192.0.2.1\nport=1\n");
      // Each of these would break the start's own clients if they reached them: another server, user, password or
      // database, a required TLS or clear-text login, and read-only transactions, in which the start cannot create its
      // database.
      const callerVariables = {
        PGHOST: "192.0.2.1",
        PGPORT: "1",
        PGUSER: "intruder",
        PGDATABASE: "nowhere",
        PGPASSWORD: "wrong",
        PGPASSFILE: join(hostile, "pgpass"),
        PGSERVICEFILE: join(hostile, "service"),
        PGSERVICE: "hostile",
        PGSSLMODE: "require",
        PGREQUIREAUTH: "password",
        PGOPTIONS: "-c default_transaction_read_only=on",
        PGDATA: join(parent, "elsewhere"),
      };
      let instance: PostgresInstance | undefined;
      let inherited: string[] = [];
      try {
        instance = await withVariables(callerVariables, async () => {
          // Also those that the start's client sets anyway reach none of the wrapper's programs.
          inherited = Object.keys(childEnvironment("bin", "openssl.cnf")).filter(name =>
            name.startsWith("PG")
          );
          return startPostgres({
            installation,
            directory: parent,
            password,
            database: "app",
            keepDirectory: true,
          });
        });
        assert.deepEqual(inherited, []);
        // Nor the installation's programs that the caller runs: their `PG*` variables are the client environment's,
        // for the database asked for.
        const started = instance;
        const bundled = await withVariables(callerVariables,
          () => started.bundledClientEnvironment("postgres"));
        assert.deepEqual(
          Object.fromEntries(Object.entries(bundled).filter(([name]) => name.startsWith("PG"))),
          instance.clientEnvironment("postgres"),
        );
        assert.equal(bundled["PGDATABASE"], "postgres");
        const passwordFile = instance.clientEnvironment()["PGPASSFILE"] ?? "";
        const none = join(parent, "none.pgpass");

        const wrong = await psql(instance, { PGPASSWORD: "wrong", PGPASSFILE: none });
        assert.equal(wrong.code, 2, wrong.output);
        assert.match(wrong.output, /password authentication failed for user/);
        const missing = await psql(instance, { PGPASSFILE: none });
        assert.equal(missing.code, 2, missing.output);
        assert.match(missing.output, /no password supplied/);

        // No socket where libpq looks for one, nor in the instance's directories.
        const socket = `.s.PGSQL.${instance.port}`;
        for (const directory of [tmpdir(), instance.directory, join(instance.directory, "data")]) {
          await assert.rejects(access(join(directory, socket)), { code: "ENOENT" });
        }
        if (!windows) {
          for (const directory of ["/tmp", "/var/run/postgresql"]) {
            const viaSocket = await psql(instance, { PGHOST: directory });
            assert.equal(viaSocket.code, 2, viaSocket.output);
            assert.match(viaSocket.output, /No such file or directory/);
          }
        }
        // The probe itself works: the loopback address accepts. Without another address, as in a container without a
        // network, only the setting proves the loopback.
        assert.equal(await accepts(instance.host, instance.port), true);
        const others = Object.values(networkInterfaces()).flat()
          .filter(address =>
            address !== undefined && !address.internal && address.family === "IPv4"
          )
          .map(address => address?.address ?? "");
        for (const address of others) {
          assert.equal(await accepts(address, instance.port), false,
            `the server accepts connections on ${address}`);
        }

        const client = instanceParts(instance)?.client;
        assert.ok(client !== undefined);
        await instance.stop();
        // Another program on the port after the server ended, which the kept password file still names with the
        // password: neither the client of the start and the handle nor the caller's client environment gives it the
        // password, nor goes on to a query.
        assert.ok((await readFile(passwordFile, "utf8")).includes(password));
        for (const mode of ["cleartext", "no authentication"] as const) {
          const fake = await fakeServer(mode, instance.host, instance.port);
          try {
            const problem = await identityProblem(client, join(instance.directory, "data"), 30_000);
            const caller = await psql(instance, {});
            assert.equal(fake.connections(), 2);
            // "p" would be the password, "Q" a query.
            assert.deepEqual(fake.received().filter(type => type !== "X"), [], mode);
            assert.match(problem ?? "", /authentication method requirement "scram-sha-256" failed/);
            assert.equal(caller.code, 2, caller.output);
            assert.match(caller.output, /authentication method requirement "scram-sha-256" failed/);
          } finally {
            await fake.close();
          }
        }
        await onlyInPasswordFile(instance.directory, passwordFile);
      } finally {
        await instance?.stop().catch(() => {});
        await cleanUp(parent);
      }
    },
  );

  test(
    "starts, and runs psql for the caller, on a host whose OpenSSL configuration breaks the archive's programs",
    async () => {
      // The musl legs of CI mount the file over the host's own configuration and set this variable; elsewhere the
      // caller's OPENSSL_CONF names it, which the wrapper's programs must not inherit either.
      const onHost = process.env["PORTABLE_POSTGRES_TEST_HOSTILE_OPENSSL"] === "1";
      const variables: Record<string, string> = onHost ? {} : { OPENSSL_CONF: hostileOpenssl };
      const parent = await parentDirectory();
      let instance: PostgresInstance | undefined;
      try {
        // The premise: initdb, run without the wrapper's own configuration, fails with this one.
        const { initdb } = (await openInstallation(installation ?? "")).executables;
        const environment = { ...childEnvironment(dirname(initdb), hostileOpenssl), ...variables };
        if (onHost) Reflect.deleteProperty(environment, "OPENSSL_CONF");
        const premise = await run(initdb, [
          "-D",
          join(parent, "premise"),
          "-U",
          "postgres",
          "--auth=trust",
          "--no-instructions",
        ], { environment, timeout: 120_000 });
        assert.ok(typeof premise.code === "number" && premise.code !== 0,
          `initdb did not fail with the hostile configuration:\n${premise.output}`);
        // The control: the same initdb succeeds with an empty configuration, so that the configuration failed it.
        const control = join(parent, "control");
        await mkdir(control);
        await writeFile(join(control, "empty.cnf"), "");
        const succeeded = await run(initdb, [
          "-D",
          join(control, "data"),
          "-U",
          "postgres",
          "--auth=trust",
          "--no-instructions",
        ], {
          environment: { ...environment, OPENSSL_CONF: join(control, "empty.cnf") },
          timeout: 120_000,
        });
        assert.equal(succeeded.code, 0, succeeded.output);
        instance = await withVariables(variables,
          async () => startPostgres({ installation, directory: parent }));
        // clientEnvironment() leaves OpenSSL to the caller's program, which then reads this configuration.
        const viaClient = await selectOne(instance, {
          PATH: dirname(instance.installation.executables.psql),
          LC_ALL: "C",
          ...instance.clientEnvironment(),
          ...variables,
        });
        assert.equal(viaClient.code, 2, viaClient.output);
        assert.match(viaClient.output, /could not generate nonce/);
        assert.equal(instance.clientEnvironment()["OPENSSL_CONF"], undefined);
        // bundledClientEnvironment() gives the installation's programs the instance's own, empty configuration, also
        // while the caller's names another.
        const started = instance;
        const bundled = await withVariables(variables, () => started.bundledClientEnvironment());
        assert.equal(bundled["OPENSSL_CONF"], join(instance.directory, "openssl.cnf"));
        assert.equal(await readFile(bundled["OPENSSL_CONF"] ?? "", "utf8"), "");
        const viaBundled = await selectOne(instance, bundled);
        assert.equal(viaBundled.code, 0, viaBundled.output);
        assert.equal(viaBundled.stdout.trim(), "1");
        // The bootstrap client too.
        await instance.createDatabase("works");
        await instance.stop();
      } finally {
        await instance?.stop().catch(() => {});
        await cleanUp(parent);
      }
    },
  );

  test("keeps the password out of the supervisor's log lines and the server's log", async () => {
    const parent = await parentDirectory();
    const lines: string[] = [];
    let instance: PostgresInstance | undefined;
    try {
      instance = await startPostgres({
        installation,
        directory: parent,
        password,
        supervise: true,
        keepDirectory: true,
        onLog: line => lines.push(line),
      });
      // A failed login, which the server logs; with the environment of a supervised start's handle.
      const wrong = await psql(instance, { PGPASSWORD: "wrong", PGPASSFILE: join(parent, "none") });
      assert.equal(wrong.code, 2, wrong.output);
      await instance.stop();
      assert.ok(lines.some(line => line.includes("password authentication failed")),
        lines.join("\n"));
      assert.ok(!lines.some(line => line.includes(password)), "a log line contains the password");
      await onlyInPasswordFile(instance.directory,
        instance.clientEnvironment()["PGPASSFILE"] ?? "");
    } finally {
      await instance?.stop().catch(() => {});
      await cleanUp(parent);
    }
  });
});
