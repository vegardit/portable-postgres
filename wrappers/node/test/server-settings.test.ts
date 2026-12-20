/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Starts real servers from the extracted release archive that `PORTABLE_POSTGRES_TEST_INSTALLATION` names: with each
 * library of `preload` alone and all four together, and with TLS settings. A file of its own, so that the test runner
 * runs these slow starts beside those of `lifecycle.test.ts`.
 */
import assert from "node:assert/strict";
import { chmod, copyFile } from "node:fs/promises";
import { join } from "node:path";
import { describe } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { PreloadLibrary } from "../src/options.ts";
import { withPostgres } from "../src/start.ts";
import {
  cleanUp,
  installation,
  parentDirectory,
  query,
  skip,
  test,
  waitForResult,
} from "./real-server.ts";

/** PostgreSQL's own test certificates, which the native proof uses too. */
const certificates = fileURLToPath(new URL("../../../tests/native/tls/", import.meta.url));

/** In the order of the native proof, which preloads all four. */
const libraries: readonly PreloadLibrary[] = [
  "timescaledb",
  "pg_textsearch",
  "pg_cron",
  "pg_stat_statements",
];

/**
 * For each library, SQL that creates its extension in the client's database and uses it, and that fails unless the
 * library works there. The tables differ, so that all of them can run in one database.
 */
const exercises: Readonly<Record<PreloadLibrary, string>> = {
  timescaledb: `
CREATE EXTENSION timescaledb;
CREATE TABLE measurements (recorded_at timestamptz NOT NULL, value integer);
SELECT create_hypertable('measurements', by_range('recorded_at'));
INSERT INTO measurements VALUES ('2026-01-01', 1), ('2026-02-01', 2);
DO $$
BEGIN
  IF (SELECT count(*) FROM show_chunks('measurements')) <> 2 THEN
    RAISE EXCEPTION 'Expected a chunk for each of the two rows';
  END IF;
END
$$;`,
  pg_textsearch: `
CREATE EXTENSION pg_textsearch;
CREATE TABLE documents (id integer PRIMARY KEY, content text);
INSERT INTO documents VALUES (1, 'database postgres database'), (2, 'gardening flowers');
CREATE INDEX document_index ON documents USING bm25(content) WITH (text_config='english');
DO $$
BEGIN
  IF (SELECT id FROM documents ORDER BY content <@> 'database' LIMIT 1) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'Expected document 1 to rank first for the BM25 query';
  END IF;
END
$$;`,
  // The job records its own run: unscheduling can rewrite pg_cron's run history for a job still in flight. The wait
  // stays below the 30 s that query() allows.
  pg_cron: `
CREATE EXTENSION pg_cron;
CREATE TABLE cron_proof (ran_at timestamptz NOT NULL DEFAULT now());
SELECT cron.schedule('proof-job', '1 second', 'INSERT INTO cron_proof DEFAULT VALUES');
DO $$
BEGIN
  FOR attempt IN 1..200 LOOP
    EXIT WHEN EXISTS (SELECT FROM cron_proof);
    PERFORM pg_sleep(0.1);
  END LOOP;
  IF NOT EXISTS (SELECT FROM cron_proof) THEN
    RAISE EXCEPTION 'The scheduled job did not run within 20 seconds';
  END IF;
END
$$;
SELECT cron.unschedule('proof-job');`,
  // The view fails unless the server preloaded the library.
  pg_stat_statements: `
CREATE EXTENSION pg_stat_statements;
SELECT 1;
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_stat_statements WHERE calls > 0) THEN
    RAISE EXCEPTION 'pg_stat_statements recorded no statement';
  END IF;
END
$$;`,
};

describe("preloaded libraries and TLS", { skip }, () => {
  test("loads each library alone, creates no extension, and the extension then works", async () => {
    for (const library of libraries) {
      await withPostgres({ installation, preload: [library] }, async instance => {
        assert.equal(await query(instance, "SHOW shared_preload_libraries;"), library);
        assert.equal(
          await query(instance,
            "SELECT string_agg(extname, ',' ORDER BY extname) FROM pg_extension;"),
          "plpgsql",
          library,
        );
        const workers = library === "timescaledb" || library === "pg_cron" ? "16" : "8";
        assert.equal(await query(instance, "SHOW max_worker_processes;"), workers, library);
        if (library === "pg_cron") {
          assert.equal(await query(instance, "SHOW cron.database_name;"), "postgres");
          assert.equal(await query(instance, "SHOW cron.use_background_workers;"), "on");
        }
        await query(instance, exercises[library]);
        // Asked after CREATE EXTENSION, which loads the library that defines the setting.
        if (library === "timescaledb") {
          assert.equal(await query(instance, "SHOW timescaledb.telemetry_level;"), "off");
          assert.equal(await query(instance, "SHOW timescaledb.max_background_workers;"), "0");
        }
      });
    }
  });

  test("loads all four together, and pg_cron runs its jobs in the database of the start", async () => {
    await withPostgres(
      { installation, database: "other", preload: libraries },
      async instance => {
        assert.equal(await query(instance, "SHOW shared_preload_libraries;"), libraries.join(","));
        assert.equal(await query(instance, "SHOW max_worker_processes;"), "16");
        assert.equal(await query(instance, "SHOW cron.database_name;"), "other");
        // pg_cron's launcher starts with the server, before the start creates the database, and connects to it once
        // a restart finds it.
        await waitForResult(instance,
          "SELECT datname FROM pg_stat_activity WHERE backend_type = 'pg_cron launcher';", "other");
        for (const library of libraries) await query(instance, exercises[library]);
        assert.equal(await query(instance, "SHOW timescaledb.telemetry_level;"), "off");
        assert.equal(await query(instance, "SHOW timescaledb.max_background_workers;"), "0");
        assert.equal(
          await query(instance, "SELECT count(*) FROM pg_extension WHERE extname <> 'plpgsql';"),
          "4",
        );
      },
    );
  });

  test("starts with the caller's TLS settings, which only the caller's clients use", async () => {
    const parent = await parentDirectory();
    try {
      // PostgreSQL on Linux and macOS refuses a key that others may read, and Git checks it out readable by all.
      const key = join(parent, "server.key");
      await copyFile(join(certificates, "server-cn-only.key"), key);
      await chmod(key, 0o600);
      const lines: string[] = [];
      await withPostgres({
        installation,
        directory: parent,
        settings: {
          ssl: true,
          ssl_cert_file: join(certificates, "server-cn-only+server_ca.crt"),
          ssl_key_file: key,
          log_connections: "on",
        },
        onLog: (line, source) => {
          if (source === "server") lines.push(line);
        },
      }, async instance => {
        // The lines up to the start's end: the wrapper's own clients logged in without TLS.
        const logins = lines.filter(line => line.includes("connection authorized:"));
        assert.ok(logins.length > 0, lines.join("\n"));
        assert.ok(logins.every(line => !line.includes("SSL enabled")), logins.join("\n"));
        // verify-full checks the chain and the certificate's host name, while the client connects to the loopback
        // address. The password file names the loopback address, not that host name, so the password comes directly.
        assert.equal(
          await query(instance, "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid();",
            undefined, {
            PGHOST: "common-name.pg-ssltest.test",
            PGHOSTADDR: instance.host,
            PGPASSWORD: instance.password,
            PGSSLMODE: "verify-full",
            PGSSLROOTCERT: join(certificates, "root_ca.crt"),
            // libpq would otherwise also read a certificate, its key and a revocation list in the home directory.
            PGSSLCERTMODE: "disable",
            PGSSLCRL: join(parent, "missing.crl"),
          }),
          "t",
        );
        // The same log line names TLS for this login, so the check of the wrapper's logins above can fail. On Windows
        // the wrapper reads the log at intervals.
        const deadline = Date.now() + 30_000;
        while (
          !lines.some(line =>
            line.includes("connection authorized:") && line.includes("SSL enabled")
          )
        ) {
          assert.ok(Date.now() < deadline,
            "no login with TLS logged within 30 s:\n" + lines.join("\n"));
          await delay(100);
        }
      });
    } finally {
      await cleanUp(parent);
    }
  });
});
