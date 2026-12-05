/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * What this wrapper release accepts as a native installation, derived from the native release it pins.
 * `native-release.json` is a copy of that release's `portable-postgres-<version>.json` descriptor; its digests are
 * the trust anchors for the archives, so it changes only together with a wrapper release.
 */
import nativeRelease from "./native-release.json" with { type: "json" };

/** The pinned native release: version, tag, and URL, SHA-256 and size of each target's archive. */
export const pinnedRelease: {
  readonly version: string;
  readonly tag: string;
  readonly archives: Readonly<
    Record<string, { readonly url: string; readonly sha256: string; readonly size: number }>
  >;
} = nativeRelease;

/** The only artifact format this wrapper reads. */
export const artifactFormat = "portable-postgres-native";
export const artifactFormatVersion = 1;

/** The PostgreSQL major version of the pinned release; an installation of another major is refused. */
export const postgresqlMajor = Number(nativeRelease.version.split(".")[0]);

/** The four programs that every installation must provide; the wrapper runs nothing else. */
export const executableNames = ["postgres", "initdb", "pg_ctl", "psql"] as const;
export type ExecutableName = (typeof executableNames)[number];

/**
 * The extensions of the pinned release. An installation may add extensions but must not lack any of these,
 * because a newer native revision is accepted without a wrapper release.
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
