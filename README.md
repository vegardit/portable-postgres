# portable-postgres

[![Build Status](https://github.com/vegardit/portable-postgres/actions/workflows/release.yml/badge.svg?branch=main "GitHub Actions")](https://github.com/vegardit/portable-postgres/actions/workflows/release.yml?query=branch%3Amain)
[![License](https://img.shields.io/github/license/vegardit/portable-postgres.svg?color=blue&label=License)](LICENSE.txt)

1. [What is it?](#what-is-it)
1. [Releases and packages](#releases-and-packages)
1. [Platforms](#platforms)
1. [What is included](#what-is-included)
1. [Limitations](#limitations)
1. [Usage](#usage)
   1. [From a native archive](#usage-archive)
   1. [From npm](#usage-npm)
      1. [One server for all Vitest tests](#usage-npm-vitest)
1. [Versions](#versions)
1. [Alternatives](#alternatives)
1. [Contributing](#contributing)
1. [License](#license)

## <a name="what-is-it"></a>What is it?

PostgreSQL 18 with a fixed set of extensions for local development and integration tests.
It runs natively on Linux, macOS and Windows, without a container runtime or an installation.

## <a name="releases-and-packages"></a>Releases and packages

portable-postgres comes in three parts:

| Part                                   | Where                                                                     | What it contains                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Native archives                        | [GitHub Releases](https://github.com/vegardit/portable-postgres/releases) | One archive per platform: a ZIP for Windows, a `.tar.gz` for Linux and macOS. Extract it and run PostgreSQL directly. |
| `@vegardit/portable-postgres-binaries` | [npm](https://www.npmjs.com/package/@vegardit/portable-postgres-binaries) | The same archives, unmodified, as npm packages.                                                                       |
| `@vegardit/portable-postgres`          | [npm](https://www.npmjs.com/package/@vegardit/portable-postgres)          | A Node.js wrapper that sets up PostgreSQL from the binaries package and starts and stops disposable servers.          |

The archives need neither Node.js nor npm.

On npm, each archive is a platform package of its own, `@vegardit/portable-postgres-<target>`.
The binaries package depends on all six, but your package manager usually installs only the one for your [platform](#platforms).
Its version selects the PostgreSQL release; see [Versions](#versions).

## <a name="platforms"></a>Platforms

| Platform            | Target              | Host requirement                                       |
| ------------------- | ------------------- | ------------------------------------------------------ |
| Linux x64 (glibc)   | `linux-x64-glibc`   | Requires `GLIBC_2.34` symbols. Tested on Ubuntu 22.04. |
| Linux arm64 (glibc) | `linux-arm64-glibc` | Requires `GLIBC_2.34` symbols. Tested on Ubuntu 22.04. |
| Linux x64 (musl)    | `linux-x64-musl`    | Alpine 3.24 with musl 1.2.6.                           |
| Linux arm64 (musl)  | `linux-arm64-musl`  | Alpine 3.24 with musl 1.2.6.                           |
| Windows x64         | `windows-x64`       | Windows Universal CRT; tested on Windows Server 2025.  |
| macOS arm64         | `macos-arm64`       | macOS 15 or newer on Apple silicon.                    |

The target names the archive, `portable-postgres-<version>-<target>.tar.gz` (`.zip` for Windows),
and its npm platform package, `@vegardit/portable-postgres-<target>`.

## <a name="what-is-included"></a>What is included

The archives contain PostgreSQL 18 and the extensions below.
They bundle ICU and its complete locale data for language-aware sorting on every platform.
The server and clients include OpenSSL for optional TLS connections.
The exact source releases and their checksums are listed in [`binaries/sources/sources.json`](binaries/sources/sources.json).
For the terms that apply when redistributing an archive, see [License](#license).

| Extension                                                                    | What it does                                                               | Declared source license |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ----------------------- |
| [pgvector](https://github.com/pgvector/pgvector)                             | Stores vectors and finds similar ones.                                     | PostgreSQL              |
| [TimescaleDB](https://github.com/timescale/timescaledb) (Apache-only)        | Adds hypertables for storing and querying time-series data.                | Apache-2.0              |
| [pg_textsearch](https://github.com/timescale/pg_textsearch)                  | Adds full-text search that ranks matches by relevance using BM25.          | PostgreSQL              |
| [HypoPG](https://github.com/HypoPG/hypopg)                                   | Shows how a proposed index would affect a query plan before you create it. | PostgreSQL              |
| [plpgsql_check](https://github.com/okbob/plpgsql_check)                      | Finds errors in PL/pgSQL functions and procedures before you run them.     | MIT                     |
| [pg_cron](https://github.com/citusdata/pg_cron)                              | Schedules SQL jobs to run inside PostgreSQL.                               | PostgreSQL              |
| [pg_partman](https://github.com/pgpartman/pg_partman) (no background worker) | Creates and maintains table partitions based on time or integer values.    | PostgreSQL              |
| [pgTAP](https://github.com/theory/pgtap) (no `pg_prove` runner)              | Adds SQL assertions for testing database schemas and behavior.             | PostgreSQL              |
| [PGMQ](https://github.com/pgmq/pgmq)                                         | Adds message queues with visibility timeouts and archiving.                | PostgreSQL              |

They also contain these modules from PostgreSQL's own
[additional supplied modules](https://www.postgresql.org/docs/18/contrib.html):

| Module                                                                         | What it does                                                           |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| [btree_gist](https://www.postgresql.org/docs/18/btree-gist.html)               | Lets GiST indexes and exclusion constraints use ordinary scalar types. |
| [citext](https://www.postgresql.org/docs/18/citext.html)                       | Adds a case-insensitive text type.                                     |
| [hstore](https://www.postgresql.org/docs/18/hstore.html)                       | Stores sets of key/value pairs in one column.                          |
| [ltree](https://www.postgresql.org/docs/18/ltree.html)                         | Stores and queries labels of a tree-like hierarchy.                    |
| [pg_stat_statements](https://www.postgresql.org/docs/18/pgstatstatements.html) | Records planning and execution statistics of SQL statements.           |
| [pg_trgm](https://www.postgresql.org/docs/18/pgtrgm.html)                      | Finds similar text with trigrams and indexes `LIKE` searches.          |
| [pgcrypto](https://www.postgresql.org/docs/18/pgcrypto.html)                   | Adds hashing, password hashing and encryption functions.               |
| [unaccent](https://www.postgresql.org/docs/18/unaccent.html)                   | Removes accents for text search.                                       |

These modules are part of PostgreSQL and under the PostgreSQL license; pgcrypto also contains BSD-licensed code.
PostgreSQL's other additional modules are not included.

## <a name="limitations"></a>Limitations

The archives are built for development and tests, with as few external dependencies as possible.
Do not use them for production databases.

- No Zstandard compression.
  PostgreSQL supports gzip and LZ4 for backups and LZ4 for TOAST column storage.
- `psql` has no line editing or command history, because readline is excluded.
- The Apache-only build of TimescaleDB omits features such as compression and continuous aggregates.
  See [how to prevent recurring job history errors](#timescaledb-workers).
- pg_partman has no background worker.
  Call `partman.run_maintenance_proc()` yourself, for example from a pg_cron job.
- pg_textsearch ranks with statistics over all indexed rows, including rows that row-level security hides.
  A user who knows a term can learn how often it occurs in rows they cannot read.
  A superuser can set `pg_textsearch.allow_rls = off` to refuse creating or rebuilding BM25 indexes on tables with row-level security,
  and enabling row-level security on tables that have them.
  The setting is checked only when these commands run, so indexes created while it was on keep working.
  On a partitioned table, each partition keeps its own statistics, so scores from different partitions are not comparable.
- pgTAP comes without the `pg_prove` command-line runner.
  Run the test SQL with `psql` and read the TAP output.

## <a name="usage"></a>Usage

### <a name="usage-archive"></a>From a native archive

Download the archive for your platform from [GitHub Releases](https://github.com/vegardit/portable-postgres/releases)
and verify its SHA-256 against a trusted digest before extracting it.
The commands below run from the extracted directory.
Keep the database and its log outside that directory, so that it holds only the archive's files and can be replaced.
On Linux and macOS, `initdb` creates the data directory, and any missing parent, readable only by you.
On Windows, the directory below lies in your own profile.
`--pwprompt` asks for the password of the `postgres` user, so the password is never written to a file or the shell history.

On macOS the programs are ad-hoc signed.
In the macOS 15.8.2 runner test, the stock `tar` preserved the download quarantine on the executables
and `bin/initdb --version` ran with Gatekeeper enabled.

Create a data directory:

```sh
pgwork="$HOME/portable-postgres"
bin/initdb -D "$pgwork/data" -U postgres --pwprompt --auth=scram-sha-256 --encoding=UTF8 --no-locale
```

On Windows, in `cmd.exe`:

```bat
set "pgwork=%LOCALAPPDATA%\portable-postgres"
bin\initdb.exe -D "%pgwork%\data" -U postgres --pwprompt --auth=scram-sha-256 --encoding=UTF8 --no-locale
```

For an ICU default locale, replace `--no-locale` in the initialization command with
`--locale-provider=icu --icu-locale=de-DE`, using the locale you need.
An existing database can also use individual ICU collations.

```sql
CREATE COLLATION german (provider = icu, locale = 'de-DE');
```

An ICU update can change sort order.
Rebuild affected indexes before refreshing their recorded collation versions.
See the [PostgreSQL collation maintenance guidance](https://www.postgresql.org/docs/18/sql-altercollation.html).

TimescaleDB, pg_textsearch, pg_cron, and pg_stat_statements must be loaded when the server starts.
If you use any of them, add this line to `postgresql.conf` in the data directory first, listing only the ones you need:

```ini
shared_preload_libraries = 'timescaledb,pg_textsearch,pg_cron,pg_stat_statements'
```

pg_cron keeps its jobs in one database and by default runs each job over a new client connection,
which the password authentication above refuses without a stored password.
If you use pg_cron, add these lines as well, so that jobs run in background workers instead:

```ini
cron.database_name = 'postgres'
cron.use_background_workers = on
max_worker_processes = 16
```

`max_worker_processes` limits all background workers, including those of pg_cron and TimescaleDB.
The archives' native tests run with these settings.

<a name="timescaledb-workers"></a>**TimescaleDB job history.**
The [job that clears old job history](https://github.com/timescale/timescaledb/issues/11367) can repeatedly log
`functionality not supported under the current "apache" license` after `CREATE EXTENSION timescaledb`.

- **Node.js wrapper.** No action is needed.
  The [wrapper](wrappers/node/README.md#extensions) disables TimescaleDB background workers by default.
- **Direct startup with `pg_ctl`.** To prevent the error, add this line to `postgresql.conf` before starting the server.

  ```ini
  timescaledb.max_background_workers = 0
  ```

Both approaches disable TimescaleDB jobs in all databases.
Hypertables and pg_cron still work.

Start the server, connect, and stop the server again:

```sh
bin/pg_ctl -D "$pgwork/data" -l "$pgwork/server.log" -o "-p 5432" -w start
bin/psql -h 127.0.0.1 -p 5432 -U postgres -d postgres
bin/pg_ctl -D "$pgwork/data" -m fast -w stop
```

On Windows:

```bat
bin\pg_ctl.exe -D "%pgwork%\data" -l "%pgwork%\server.log" -o "-p 5432" -w start
bin\psql.exe -h 127.0.0.1 -p 5432 -U postgres -d postgres
bin\pg_ctl.exe -D "%pgwork%\data" -m fast -w stop
```

To use TLS, place your server certificate and private key in the data directory as
`server.crt` and `server.key`, set `ssl = on` in `postgresql.conf`, and restart the server.
On Unix, restrict the server-owned key to mode `0600`.
Connect using the hostname in the certificate and your trusted CA file.

```sh
bin/psql "host=localhost dbname=postgres user=postgres sslmode=verify-full sslrootcert=/path/to/dev-ca.crt"
```

To require TLS, use `hostssl` for the applicable TCP rules in `pg_hba.conf`
and remove or restrict any matching `host` rules that allow plaintext.
See [PostgreSQL server TLS setup](https://www.postgresql.org/docs/18/ssl-tcp.html).

Enable the extensions you need with `CREATE EXTENSION` in each database:

```sql
CREATE EXTENSION vector;
```

Install pg_partman in the `partman` schema to use `partman.run_maintenance_proc()`.

```sql
CREATE SCHEMA partman;
CREATE EXTENSION pg_partman SCHEMA partman;
```

pg_cron can only be created in the database that `cron.database_name` names.
To run a job in another database, schedule it with `cron.schedule_in_database()`, which takes that database's name.

For archive layout and platform requirements, see the [native artifact format](docs/native-artifact.md).

### <a name="usage-npm"></a>From npm

Install the wrapper, the binaries package and a PostgreSQL client such as [`pg`](https://www.npmjs.com/package/pg):

```sh
npm install --save-dev @vegardit/portable-postgres @vegardit/portable-postgres-binaries pg
```

The wrapper and the binaries package need Node.js 26.13.0 or newer.
In a TypeScript project, also install `@types/pg`.

You add two packages because the wrapper contains no PostgreSQL and does not fix its version.
The binaries package brings PostgreSQL, so you update PostgreSQL and the wrapper independently.
The wrapper declares the binaries package only as an optional peer dependency, so your package manager installs it only when you list it.

```ts
import pg from "pg";
import { startPostgres } from "@vegardit/portable-postgres";

await using server = await startPostgres();
const client = new pg.Client(server.connectionConfig());
await client.connect();
console.log((await client.query("select version()")).rows[0]);
await client.end();
// The server stops and its directory is deleted when the scope ends.
```

Save it as `example.mjs` and run `node example.mjs`.
The ending `.mjs` matters, because a new npm project does not use ES modules by default.

The wrapper takes the archive for your platform from the binaries package, extracts it into a cache, and starts a disposable server.
To extract the archive yourself, `archivePath(target)` of the binaries package returns its path in `node_modules`.
Keep the extracted installation where only you or root can write:
the wrapper runs its programs with your account's rights and does not check who may change them.

The [wrapper's README](wrappers/node/README.md) describes its options, how to stop a server, the cache, its errors,
and how to keep tests apart.

#### <a name="usage-npm-vitest"></a>One server for all Vitest tests

A start takes about one second on Linux and several seconds on Windows.
So start one server for the whole test run, prepare a database on it once, and let each test file work on a copy.

With [Vitest](https://vitest.dev/), start the server in a [global setup](https://vitest.dev/config/globalsetup) file:

```ts
// vitest.global-setup.ts, named by `test.globalSetup` in vitest.config.ts
import pg from "pg";
import type { TestProject } from "vitest/node";
import { type ConnectionConfig, startPostgres } from "@vegardit/portable-postgres";

declare module "vitest" {
  export interface ProvidedContext {
    postgres: ConnectionConfig;
  }
}

export default async function setup(project: TestProject) {
  // With `supervise`, the server also stops when Vitest is killed, but not when its supervisor is killed too.
  const server = await startPostgres({ database: "app", supervise: true });
  try {
    await prepare(server.connectionConfig());
  } catch (error) {
    // Vitest calls the function returned below only when the setup succeeds.
    await server.stop();
    throw error;
  }
  project.provide("postgres", server.connectionConfig("postgres"));
  return () => server.stop();
}

async function prepare(config: ConnectionConfig) {
  const client = new pg.Client(config);
  await client.connect();
  try {
    // Create your roles and your schema here.
    await client.query("CREATE TABLE item (name text NOT NULL)");
  } finally {
    await client.end();
  }
}
```

A test file copies the prepared database and connects to the copy:

```ts
// item.test.ts
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, inject, test } from "vitest";

const server = inject("postgres");
// Without this check, pg would connect to the server that PGHOST names.
if (!server) throw new Error("The global setup did not run.");
const database = `test_${randomUUID()}`;
const db = new pg.Client({ ...server, database });

beforeAll(async () => {
  const admin = new pg.Client(server);
  await admin.connect();
  await admin.query(`CREATE DATABASE "${database}" TEMPLATE app`);
  await admin.end();
  await db.connect();
});

afterAll(() => db.end());

test("stores an item", async () => {
  await db.query("INSERT INTO item VALUES ('first')");
  const { rows } = await db.query("SELECT name FROM item");
  expect(rows).toEqual([{ name: "first" }]);
});
```

- Let no test connect to the prepared database itself.
  PostgreSQL refuses to copy a database while another session uses it.
- Create roles only in the global setup.
  They belong to the server, so all its databases share them.
- A copy does not include what belongs to the database itself,
  such as settings from `ALTER DATABASE ... SET` and rights from `GRANT ... ON DATABASE`.
  Apply these to each copy if your tests need them.
- You need not drop the copies.
  They are deleted with the server, in watch mode only when you end Vitest.
  Each copy takes at least 8 MB.

## <a name="versions"></a>Versions

| Part                                   | Version                                    | Example                                       |
| -------------------------------------- | ------------------------------------------ | --------------------------------------------- |
| Native archives                        | PostgreSQL version and packaging revision  | `18.7-r2`, with the Git tag `native-v18.7-r2` |
| Binaries package and platform packages | The same, in npm form                      | `18.7.2`                                      |
| Node.js wrapper                        | Its own version, independent of PostgreSQL |                                               |

The packaging revision starts at 1 for each PostgreSQL version.
It goes up when the same PostgreSQL version is released again, for example with an updated extension.

In a Node.js project, the version of the binaries package selects the PostgreSQL version.

Within PostgreSQL 18, a new minor version or packaging revision never:

- removes an extension,
- raises a host requirement under [Platforms](#platforms), or
- adds a Windows system DLL to the [host requirements](docs/native-artifact.md#identity-and-compatibility).

Such changes wait for the next major version of PostgreSQL.

## <a name="alternatives"></a>Alternatives

portable-postgres is a native PostgreSQL server with a fixed set of extensions that runs without a container runtime or an installation.
The table compares it with other ways to run PostgreSQL locally, as of December 2026.

|                                                 | portable-postgres          | [Docker image](https://hub.docker.com/_/postgres)                                     | [PGlite](https://pglite.dev)                                                                     | [Zonky Embedded Postgres Binaries](https://github.com/zonkyio/embedded-postgres-binaries)                                              | [EDB installers](https://www.enterprisedb.com/downloads/postgres-postgresql-downloads)                                          |
| ----------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Runs as                                         | Native server              | Server in a container                                                                 | WebAssembly in a JavaScript runtime                                                              | Native server                                                                                                                          | Installed native server                                                                                                         |
| Intended for                                    | Development and tests      | Any use, including production                                                         | Embedding in applications, tests                                                                 | Tests                                                                                                                                  | Any use, including production                                                                                                   |
| PostgreSQL versions                             | 18                         | 18, 19 and older                                                                      | 19 (PGlite 0.6)                                                                                  | 18, 19 and older                                                                                                                       | 18, 19 and older                                                                                                                |
| **Features:**                                   |                            |                                                                                       |                                                                                                  |                                                                                                                                        |                                                                                                                                 |
| Works without a container runtime               | ✅                         | ❌                                                                                    | ✅                                                                                               | ✅                                                                                                                                     | ✅                                                                                                                              |
| Logical backup tools                            | `pg_dump` and `pg_restore` | `pg_dump` and `pg_restore` inside the container                                       | `pgDump` via a [separate package](https://pglite.dev/docs/pglite-tools), restore via `pg.exec()` | ❌ Neither tool in the [reduced bundles](https://github.com/zonkyio/embedded-postgres-binaries/blob/master/scripts/repack-postgres.sh) | Both available with [Command Line Tools](https://www.enterprisedb.com/docs/supported-open-source/postgresql/installing/windows) |
| `pg_dump` compression                           | gzip, LZ4                  | gzip, LZ4, Zstandard ([Alpine][docker-alpine-codecs], [Debian][debian-client-codecs]) | ❌ [`pgDump()`][pglite-dump] returns uncompressed SQL text                                       | `pg_dump` omitted                                                                                                                      | gzip, LZ4, Zstandard ([Windows][edb-windows-codecs], [macOS][edb-macos-codecs])                                                 |
| ICU collations                                  | ✅                         | ✅                                                                                    | ✅ Language-specific rules need a [separate package][pglite-icu]                                 | ✅                                                                                                                                     | ✅                                                                                                                              |
| Multiple connections                            | ✅                         | ✅                                                                                    | ❌ One connection, which [`pglite-socket`][pglite-socket] can share between clients              | ✅                                                                                                                                     | ✅                                                                                                                              |
| TLS                                             | ✅                         | ✅                                                                                    | Not needed inside the process, ❌ with `pglite-socket`                                           | ✅                                                                                                                                     | ✅                                                                                                                              |
| **Extensions:**                                 |                            |                                                                                       |                                                                                                  |                                                                                                                                        |                                                                                                                                 |
| pgvector, pg_textsearch, pgTAP, PGMQ            | ✅ Included                | ❌ Not included                                                                       | ✅ Separate npm packages                                                                         | ❌ Not included                                                                                                                        | ❌ Not included                                                                                                                 |
| HypoPG, plpgsql_check, pg_partman               | ✅ Included                | ❌ Not included                                                                       | ✅ Separate npm packages                                                                         | ❌ Not included                                                                                                                        | ❌ Not included                                                                                                                 |
| TimescaleDB, pg_cron                            | ✅ Included                | ❌ Not included                                                                       | ❌ Not available                                                                                 | ❌ Not included                                                                                                                        | ❌ Not included                                                                                                                 |
| btree_gist, citext, hstore, ltree               | ✅ Included                | ✅ Included                                                                           | ✅ Included                                                                                      | ✅ Included                                                                                                                            | ✅ Included                                                                                                                     |
| pg_stat_statements, pg_trgm, pgcrypto, unaccent | ✅ Included                | ✅ Included                                                                           | ✅ Included                                                                                      | ✅ Included                                                                                                                            | ✅ Included                                                                                                                     |
| **Platforms:**                                  |                            |                                                                                       |                                                                                                  |                                                                                                                                        |                                                                                                                                 |
| Linux x64 (glibc)                               | ✅                         | ✅                                                                                    | ✅                                                                                               | ✅                                                                                                                                     | ❌                                                                                                                              |
| Linux arm64 (glibc)                             | ✅                         | ✅                                                                                    | ✅ via WebAssembly                                                                               | ✅ [ARM64 bundle][zonky-arm64]                                                                                                         | ❌                                                                                                                              |
| Linux x64 (musl)                                | ✅                         | ✅                                                                                    | ✅                                                                                               | ✅                                                                                                                                     | ❌                                                                                                                              |
| Linux arm64 (musl)                              | ✅                         | ✅                                                                                    | ✅ via WebAssembly                                                                               | ✅                                                                                                                                     | ❌                                                                                                                              |
| Windows x64                                     | ✅                         | In a Linux VM                                                                         | ✅                                                                                               | ✅                                                                                                                                     | ✅                                                                                                                              |
| macOS arm64                                     | ✅                         | In a Linux VM                                                                         | ✅                                                                                               | ✅                                                                                                                                     | ✅                                                                                                                              |

For PostgreSQL 18, Zonky builds its Linux bundles from PostgreSQL source and repackages EDB binaries for Windows and macOS.
See [Zonky's platform selection][zonky-platforms] and [Linux build script][zonky-linux-build].
The EDB column covers its downloadable installers.
For Linux, [EDB directs users to distribution packages][edb-downloads].

You can add extensions to the Docker image by building your own image on top of it.

The npm package [embedded-postgres](https://github.com/leinelissen/embedded-postgres) brings Zonky's binaries to Node.js.
[postgresql-binaries](https://github.com/theseus-rs/postgresql-binaries) by theseus-rs also has native archives for all platforms in this table.

[zonky-platforms]: https://github.com/zonkyio/embedded-postgres-binaries/blob/1505e3c756468d90df061b25b94e3942015fd31e/build.gradle#L76-L110
[zonky-linux-build]: https://github.com/zonkyio/embedded-postgres-binaries/blob/1505e3c756468d90df061b25b94e3942015fd31e/scripts/build-postgres-debian.sh#L76-L96
[edb-downloads]: https://www.enterprisedb.com/downloads/postgres-postgresql-downloads
[zonky-arm64]: https://central.sonatype.com/artifact/io.zonky.test.postgres/embedded-postgres-binaries-linux-arm64v8/18.7.0
[docker-alpine-codecs]: https://github.com/docker-library/postgres/blob/master/Dockerfile-alpine.template
[debian-client-codecs]: https://packages.debian.org/sid/postgresql-client-18
[pglite-icu]: https://pglite.dev/docs/localesupport
[pglite-socket]: https://pglite.dev/docs/pglite-socket#limitations-and-tips
[pglite-dump]: https://github.com/electric-sql/pglite/blob/main/packages/pglite-tools/src/pg_dump.ts
[edb-windows-codecs]: https://github.com/EnterpriseDB/edb-installers/blob/REL-18/server/scripts/windows/meson.bat
[edb-macos-codecs]: https://github.com/EnterpriseDB/edb-installers/blob/REL-18/server/scripts/osx/compile.sh

## <a name="contributing"></a>Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for build and test instructions.

## <a name="license"></a>License

All files are released under the [Apache License 2.0](LICENSE.txt).

Individual files contain the following tag instead of the full license text:

```
SPDX-License-Identifier: Apache-2.0
```

This enables machine processing of license information based on the SPDX License Identifiers that are available here: https://spdx.org/licenses/.

PostgreSQL, extensions, and their dependencies retain their own licenses and notices.
The archives include those notices in their `notices/` directory.
The npm platform packages contain the archives unchanged and list their components' licenses in `LICENSE.md`.
If you redistribute an archive, downloaded or in an npm package, follow the applicable license terms for each component.
These include the following conditions.

- PostgreSQL's genetic query optimizer contains code by Darrell L. Whitley, granted "for free distribution" on condition that his name and notice are included in any copy (`notices/postgresql-src-backend-optimizer-geqo-geqo_cx.c`).
- pg_cron contains Paul Vixie's cron code, which "May be sold if buildable source is provided to buyer" (`notices/pg_cron-src-entry.c`).
  Every release attaches `portable-postgres-<version>-sources.tar.gz` for this: this repository at the release commit, with the source archives that its archives were built from.

pg_cron includes software developed by the University of California, Berkeley (`notices/pg_cron-include-bitstring.h.txt`).
