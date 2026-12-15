/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The wrapper's own SQL client: the installation's `psql`, which reads the SQL from standard input. Names that callers
 * choose travel only inside that SQL, never as arguments; the password travels only in the private password file.
 */
import { run } from "./child.ts";
import { authenticationMethod } from "./configuration.ts";
import { describeError } from "./util.ts";
import { ansiCodePage, fromAnsiBytes, sameWindowsPath } from "./windows.ts";

const windows = process.platform === "win32";

/** What the bootstrap client connects to. */
export interface BootstrapClient {
  readonly psql: string;
  readonly environment: Readonly<Record<string, string>>;
}

/**
 * The session settings that the wrapper's own sessions set back, because the caller's `settings` can otherwise end each
 * of them or make `CREATE DATABASE` fail: a missing library refuses every session, and without a session a server on
 * Windows cannot be stopped, since nothing confirms its identity. PostgreSQL applies these options before it loads the
 * libraries. They cannot help against a `transaction_timeout` of a few milliseconds, which ends every session, the
 * caller's too, while it is still being set up.
 *
 * The search path is a matter of security: with a schema before `pg_catalog`, the identity check would run functions
 * of that schema as the superuser, so any role that may create functions there could run code as the superuser.
 */
const sessionOptions = [
  "session_preload_libraries=",
  "local_preload_libraries=",
  "statement_timeout=0",
  "transaction_timeout=0",
  "idle_session_timeout=0",
  "default_transaction_read_only=off",
  "search_path=pg_catalog",
].map(setting => "-c " + setting).join(" ");

/**
 * Adds the connection to a program environment. `PGREQUIREAUTH` keeps another server on the port from getting the
 * password in clear text or from faking a login; `PGSSLMODE=disable` keeps the caller's certificates and the home
 * directory's certificate files out of the bootstrap; `PGCLIENTENCODING` makes input and output UTF-8 whatever
 * encoding the cluster has; `PGOPTIONS` carries the session options above.
 */
export function bootstrapClient(
  psql: string,
  environment: Readonly<Record<string, string>>,
  connection: { host: string; port: number; user: string; passwordFile: string },
): BootstrapClient {
  return {
    psql,
    environment: {
      ...environment,
      PGHOST: connection.host,
      PGPORT: String(connection.port),
      PGUSER: connection.user,
      PGPASSFILE: connection.passwordFile,
      PGREQUIREAUTH: authenticationMethod,
      PGSSLMODE: "disable",
      PGCLIENTENCODING: "utf8",
      PGOPTIONS: sessionOptions,
    },
  };
}

/** A statement of the bootstrap client failed, ran out of time, or was aborted. */
export class SqlError extends Error {
  override readonly name = "SqlError";
  readonly output: string;
  readonly exitCode: number | undefined;
  readonly aborted: boolean;

  constructor(
    message: string,
    details: { output: string; exitCode?: number | undefined; aborted?: boolean },
  ) {
    super(message);
    this.output = details.output;
    this.exitCode = details.exitCode;
    this.aborted = details.aborted ?? false;
  }
}

/** Runs SQL in the database `postgres` and returns psql's unaligned, tuples-only output. */
export async function runSql(
  client: BootstrapClient,
  sql: string,
  timeout: number,
  signal?: AbortSignal | undefined,
): Promise<string> {
  const result = await run(
    client.psql,
    [
      "--no-psqlrc",
      "--no-password",
      "--quiet",
      "--no-align",
      "--tuples-only",
      "--set=ON_ERROR_STOP=1",
      "--dbname=postgres",
    ],
    { environment: client.environment, input: sql, timeout, signal },
  );
  if (result.aborted) {
    throw new SqlError("The statement was aborted.", { output: result.output, aborted: true });
  }
  if (result.timedOut) {
    // Killing psql does not stop the statement on the server, which notices the lost client only when it answers.
    throw new SqlError(
      `psql did not finish within ${timeout} ms; the server may still complete the statement.`,
      { output: result.output },
    );
  }
  if (result.code !== 0) {
    const reason = result.code === null
      ? `was ended by ${result.signal ?? "a signal"}`
      : `exited with code ${result.code}`;
    throw new SqlError(`psql ${reason}: ${result.output.trim()}`, {
      output: result.output,
      exitCode: result.code ?? undefined,
    });
  }
  return result.stdout;
}

/**
 * The identity check: `undefined` when the server that `client` reaches is the one of `dataDirectory`, otherwise why
 * not. A server that is not ours fails the login or reports another data directory.
 */
export async function identityProblem(
  client: BootstrapClient,
  dataDirectory: string,
  timeout: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  let bytes: Buffer;
  try {
    // With SQL_ASCII as the client encoding, the server sends the setting's bytes as it keeps them, whatever the
    // cluster's encoding, and hex keeps psql from dropping bytes that are no valid UTF-8.
    bytes = Buffer.from(
      (await runSql(client,
        "SET client_encoding = 'SQL_ASCII';\n"
          + "SELECT encode(textsend(current_setting('data_directory')), 'hex');\n", timeout,
        signal)).trim(),
      "hex",
    );
  } catch (error) {
    return error instanceof SqlError ? error.message : describeError(error);
  }
  // The server keeps the directory in the bytes in which it received it: on Windows those of the ANSI code page.
  const reported = windows
    ? fromAnsiBytes(bytes, await ansiCodePage())
    : new TextDecoder().decode(bytes);
  const same = windows
    ? sameWindowsPath(reported, dataDirectory)
    : bytes.equals(Buffer.from(dataDirectory));
  return same
    ? undefined
    : `the server on port ${
      client.environment["PGPORT"] ?? "unknown"
    } reports the data directory ${reported}`;
}
