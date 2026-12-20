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
import type { LoopbackHost, SettingValue, StartConfig } from "./options.ts";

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

/**
 * `portable-postgres.conf`: the wrapper's defaults, the values that options control, and then the caller's settings,
 * which override the defaults because PostgreSQL uses the last value of a setting that it reads. The caller cannot set
 * the values that options control.
 */
export function wrapperConfiguration(
  config: Pick<StartConfig, "durability" | "preload" | "database" | "settings">,
): string {
  const { preload } = config;
  const settings: Array<readonly [string, SettingValue]> = [["lc_messages", "C"]];
  if (preload.includes("pg_cron")) {
    settings.push(["cron.database_name", config.database], ["cron.use_background_workers", true]);
  }
  // Leave room for parallel queries alongside pg_cron jobs and any TimescaleDB workers the caller enables.
  // With both active and five running cron jobs, a parallel query got none of its 4 workers with 8 slots and all 4
  // with 16 slots.
  if (preload.includes("pg_cron") || preload.includes("timescaledb")) {
    settings.push(["max_worker_processes", 16]);
  }
  if (preload.length > 0) settings.push(["shared_preload_libraries", preload.join(",")]);
  if (config.durability === "disposable") settings.push(["fsync", false]);
  if (preload.includes("timescaledb")) {
    // NOTE: The Apache-only build schedules a history cleanup job it cannot run. Revisit this default when
    // https://github.com/timescale/timescaledb/issues/11367 is fixed in the bundled version.
    settings.push(
      ["timescaledb.telemetry_level", "off"],
      ["timescaledb.max_background_workers", 0],
    );
  }
  return [
    "# Written by @vegardit/portable-postgres for this instance only.",
    ...[...settings, ...config.settings].map(([name, value]) =>
      `${name} = ${quoteConfigurationValue(configurationText(value))}`
    ),
    "",
  ].join("\n");
}

/** A setting's value as text: booleans as `on` and `off`, which PostgreSQL reads for every boolean setting. */
function configurationText(value: SettingValue): string {
  if (typeof value === "boolean") return value ? "on" : "off";
  return String(value);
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
