/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** What this wrapper release accepts as a native installation, and as the npm package that brings its archive. */

/** The only artifact format this wrapper reads. */
export const artifactFormat = "portable-postgres-native";
export const artifactFormatVersion = 1;

/** The PostgreSQL major versions that this wrapper runs; an installation of another one is refused. */
export const supportedMajors: readonly number[] = [18];

/** The npm version of the oldest binaries package that this wrapper accepts: major, minor, packaging revision. */
export const oldestBinaries = [18, 7, 1] as const;

/** The range of the binaries package in this package's `peerDependencies`, which a test keeps equal to it. */
export const binariesRange = `>=${oldestBinaries.join(".")} <${Math.max(...supportedMajors) + 1}`;

/** The four programs that every installation must provide; the wrapper runs nothing else. */
export const executableNames = ["postgres", "initdb", "pg_ctl", "psql"] as const;
export type ExecutableName = (typeof executableNames)[number];

/**
 * The extensions that every native release of the supported majors bundles. An installation may add extensions but
 * must not lack any of these, because a newer native revision is accepted without a wrapper release.
 */
export const requiredExtensions: readonly string[] = [
  "vector",
  "timescaledb",
  "pg_textsearch",
  "hypopg",
  "plpgsql_check",
  "pg_cron",
  "pg_partman",
  "pgtap",
  "pgmq",
  "btree_gist",
  "citext",
  "hstore",
  "ltree",
  "pg_stat_statements",
  "pg_trgm",
  "pgcrypto",
  "unaccent",
];
