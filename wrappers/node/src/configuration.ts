/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * The text of the files that the wrapper writes for the server and its clients, and the quoting each needs.
 * Settings reach the server in three groups: the invariants on the command line, which override every file; the
 * wrapper's defaults in `portable-postgres.conf`; and, after them in the same file, the caller's settings.
 */
import type { LoopbackHost } from "./options.ts";

/** The wrapper's own configuration file in the data directory, included last by `postgresql.conf`. */
export const configurationFileName = "portable-postgres.conf";

/**
 * The settings on the server's command line. Command-line values override every configuration file, including the
 * `postgresql.auto.conf` of `ALTER SYSTEM`. An empty `unix_socket_directories` creates no Unix socket.
 */
export function invariantArguments(host: LoopbackHost, port: number): string[] {
  return [
    "-c",
    "listen_addresses=" + host,
    "-c",
    "port=" + String(port),
    "-c",
    "unix_socket_directories=",
  ];
}

/**
 * The server's only authentication method, which initdb sets, `pg_hba.conf` names, and every client of the wrapper
 * requires through `PGREQUIREAUTH`.
 */
export const authenticationMethod = "scram-sha-256";

/** The only line of `pg_hba.conf`: password logins over TCP from the loopback address. */
export function hbaConfiguration(host: LoopbackHost): string {
  return `host all all ${host}/${host === "::1" ? 128 : 32} ${authenticationMethod}\n`;
}

/** The wrapper's defaults and the values that options control, as `portable-postgres.conf` holds them. */
export function wrapperConfiguration(durability: "disposable" | "durable"): string {
  const settings: Array<[string, string]> = [["lc_messages", "C"]];
  if (durability === "disposable") settings.push(["fsync", "off"]);
  return [
    "# Written by @vegardit/portable-postgres for this instance only.",
    ...settings.map(([name, value]) => `${name} = ${quoteConfigurationValue(value)}`),
    "",
  ].join("\n");
}

/** The line that makes `postgresql.conf` read the wrapper's file after its own settings. */
export const includeLine = `\ninclude '${configurationFileName}'\n`;

/**
 * Quotes a configuration value. PostgreSQL decodes backslash escapes inside quotes, so a Windows path such as
 * `C:\foo` would otherwise contain a form feed.
 */
export function quoteConfigurationValue(value: string): string {
  return "'" + value.replaceAll("\\", "\\\\").replaceAll("'", "''") + "'";
}

/** Quotes an identifier for SQL, so that a database or role name may contain any character but a control character. */
export function quoteIdentifier(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}

/** One line of a password file for libpq, which reads `:` and `\` escaped by a backslash in every field. */
export function passwordFileLine(
  host: string,
  port: number,
  user: string,
  password: string,
): string {
  const escape = (field: string): string => field.replaceAll("\\", "\\\\").replaceAll(":", "\\:");
  return [escape(host), String(port), "*", escape(user), escape(password)].join(":") + "\n";
}

/** A `postgres://` URI; the user, the password and the database are percent-encoded, and `::1` is written `[::1]`. */
export function connectionUri(
  host: string,
  port: number,
  user: string,
  password: string,
  database: string,
): string {
  const authority = host.includes(":") ? `[${host}]` : host;
  return `postgres://${encodeURIComponent(user)}:${
    encodeURIComponent(password)
  }@${authority}:${port}/`
    + encodeURIComponent(database);
}
