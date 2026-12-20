# @vegardit/portable-postgres

Starts a real PostgreSQL server from Node.js for local development and tests, without Docker and without installing PostgreSQL.
Each server is disposable: when you stop it, its data is deleted.
Do not use it for production databases.

- [Quick start](#quick-start)
- [Requirements](#requirements)
- [The two packages](#packages)
- [Starting a server](#start)
- [Using the server](#use)
- [Stopping a server](#stop)
- [Where PostgreSQL comes from](#source)
- [A guide for tests](#tests)
- [Errors](#errors)
- [License](#license)

## <a name="quick-start"></a>Quick start

Install the wrapper, the binaries package and a PostgreSQL client such as [`pg`](https://www.npmjs.com/package/pg):

```sh
npm install --save-dev @vegardit/portable-postgres @vegardit/portable-postgres-binaries pg
```

In a TypeScript project, also install `@types/pg`.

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

The first start extracts PostgreSQL into a cache, later starts use it from there.
A start then takes about one second on Linux and several seconds on Windows.

## <a name="requirements"></a>Requirements

- **Node.js 26.13.0 or newer.**
- **A supported platform.**

  | Platform                 | Requirement                                                                                              |
  | ------------------------ | -------------------------------------------------------------------------------------------------------- |
  | Linux x64, arm64 (glibc) | glibc 2.34 or newer. Tested on Ubuntu 22.04.                                                             |
  | Linux x64, arm64 (musl)  | Tested on Alpine 3.24 with musl 1.2.6.                                                                   |
  | macOS on Apple silicon   | macOS 15 or newer.                                                                                       |
  | Windows x64              | Needs the Windows Universal CRT. Tested on Windows Server 2025. No minimum version has been established. |

- **On Linux and macOS, a user other than root.**
  PostgreSQL refuses to run as root.
  In a container, the user ID also needs an account, for example in `/etc/passwd`, because PostgreSQL's `initdb` looks it up.

npm, pnpm, Bun and Yarn all work. With Yarn, note three things:

- Yarn does not install versions that are less than a day old, so a new release can take a day to become available.
  The setting `npmMinimalAgeGate` changes that.
- With Plug'n'Play, Yarn's default, `node` alone does not find your packages.
  Run the example with `yarn node example.mjs`, and use `yarn run portable-postgres` in place of `npx @vegardit/portable-postgres`.
- TypeScript 7 does not find packages through Plug'n'Play either.
  Use `nodeLinker: node-modules` or TypeScript 5.

## <a name="packages"></a>The two packages

| Package                                | What it decides                                                                    |
| -------------------------------------- | ---------------------------------------------------------------------------------- |
| `@vegardit/portable-postgres`          | The API. It contains no PostgreSQL, and its version says nothing about PostgreSQL. |
| `@vegardit/portable-postgres-binaries` | The PostgreSQL version: `18.7.2` is PostgreSQL 18.7, second packaging.             |

So you update PostgreSQL and the wrapper independently of each other.
This wrapper works with every version of the binaries package for PostgreSQL 18, from `18.7.1` on.
The [project's README](https://github.com/vegardit/portable-postgres#what-is-included) lists the extensions that come with it.

The binaries package is an optional peer dependency, so your package manager installs it only when you list it.
If you write a library that uses the wrapper, do the same, so that its users choose the PostgreSQL version:

```json
{
  "dependencies": {
    "@vegardit/portable-postgres": "..."
  },
  "peerDependencies": {
    "@vegardit/portable-postgres-binaries": ">=18.7.1 <19"
  },
  "peerDependenciesMeta": {
    "@vegardit/portable-postgres-binaries": {
      "optional": true
    }
  }
}
```

## <a name="start"></a>Starting a server

`startPostgres(options)` resolves once the server answers.
All options are optional. Your editor shows the details of each one.

| Option          | Default                | What it does                                                                                      |
| --------------- | ---------------------- | ------------------------------------------------------------------------------------------------- |
| `database`      | `"postgres"`           | Creates this database after the start.                                                            |
| `user`          | `"postgres"`           | Name of the superuser.                                                                            |
| `password`      | random                 | Password of the superuser.                                                                        |
| `host`          | `"127.0.0.1"`          | `"127.0.0.1"` or `"::1"`. The server is never reachable from other computers.                     |
| `port`          | random                 | Port of the server.                                                                               |
| `preload`       | none                   | Libraries that the server must load at its start, see [Extensions](#extensions).                  |
| `settings`      | none                   | Further PostgreSQL settings, for example `{ work_mem: "64MB" }`.                                  |
| `locale`        | UTF-8, `C.UTF-8`       | Encoding and locale of the cluster.                                                               |
| `durability`    | `"disposable"`         | `"durable"` makes PostgreSQL wait until data has reached the disk. Starts and writes get slower.  |
| `supervise`     | `false`                | Also stops the server when your process ends without `stop()`, see [Stopping](#stop).             |
| `directory`     | `os.tmpdir()`          | Where the server's own directory is created.                                                      |
| `keepDirectory` | `false`                | Keeps that directory after the stop, to look into a problem. It contains the password.            |
| `installation`  | none                   | Runs an extracted archive of your own instead of the binaries package.                            |
| `install`       | the installed package  | How to get PostgreSQL, see [Where PostgreSQL comes from](#source).                                |
| `timeouts`      | 60 s, 30 s, 10 s, 10 s | Limits for `initdb`, `startup`, each `bootstrap` statement and each `stop` step, in milliseconds. |
| `signal`        | none                   | An `AbortSignal` that cancels the start.                                                          |
| `onLog`         | none                   | Receives each line that PostgreSQL logs.                                                          |

Three options need care:

- **`settings`** are like SQL that runs as superuser. Never pass input that you do not trust.
- **`directory`** must be one that only you can write to, or one like `/tmp`, where users cannot rename each other's files.
  Otherwise, someone else could make the wrapper delete one of your directories.
  On Windows, other users must also have no rights to what is created in it.
- **`installation`** must be in a place where only you or root can write.
  Its programs run with your rights, and the wrapper does not check who can change them.

### <a name="extensions"></a>Extensions

Run `CREATE EXTENSION` in each database that uses one.
TimescaleDB, pg_textsearch, pg_cron and pg_stat_statements also need `preload`:

```ts
import pg from "pg";
import { startPostgres } from "@vegardit/portable-postgres";

await using server = await startPostgres({ preload: ["timescaledb", "pg_cron"] });
const client = new pg.Client(server.connectionConfig());
await client.connect();
for (const name of ["timescaledb", "pg_cron", "vector"]) {
  await client.query(`CREATE EXTENSION ${name}`);
}
const { rows } = await client.query(
  "SELECT extname FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY extname",
);
console.log(rows.map(row => row.extname).join(", "));
await client.end();
```

When you preload TimescaleDB, the wrapper sets `timescaledb.max_background_workers` to `0` by default.
This disables all TimescaleDB background jobs in every database to prevent
[a recurring job history cleanup error in the Apache-only build](https://github.com/timescale/timescaledb/issues/11367).
Hypertables and pg_cron still work.

To override this default, use `settings: { "timescaledb.max_background_workers": 4 }`.
Enabling background workers can cause the cleanup error to return.

pg_cron can only be created in one database, by default in that of the option `database`.
To run a job in another one, schedule it with `cron.schedule_in_database()`.

### <a name="tls"></a>TLS

The server runs without TLS, because it only listens on your own computer.
To test TLS, set `ssl: true`, `ssl_cert_file` and `ssl_key_file` in `settings`, with absolute paths of your own certificate and key.
On Linux and macOS the key file needs the mode `0600`.
The server then accepts connections with and without TLS.
Turn TLS on in your client, too: `connectionConfig()` contains no setting for it.
The wrapper's own connections do not use TLS.

## <a name="use"></a>Using the server

| Member                                         | What it is                                                                        |
| ---------------------------------------------- | --------------------------------------------------------------------------------- |
| `connectionConfig(database?)`                  | An object with `host`, `port`, `user`, `password` and `database` for your client. |
| `connectionString`, `connectionUri(database?)` | The same as `postgres://...`.                                                     |
| `createDatabase(name, { owner }?)`             | Creates a database.                                                               |
| `dropDatabase(name, { force }?)`               | Deletes a database, with `force` also while it is in use.                         |
| `clientEnvironment(database?)`                 | `PGHOST`, `PGPORT` and so on, for your own PostgreSQL programs.                   |
| `bundledClientEnvironment(database?)`          | The whole environment for the programs that come with the binaries package.       |
| `installation.executables`                     | The paths of the bundled `postgres`, `initdb`, `pg_ctl` and `psql`.               |
| `directory`                                    | The server's directory, with its data and `server.log`.                           |
| `state`, `exited`                              | Whether the server runs, and a promise that settles when it ends.                 |
| `stop()`                                       | Stops the server and deletes its directory.                                       |

To run the bundled `psql`, start it by its full path:

```js
import { execFileSync } from "node:child_process";

execFileSync(server.installation.executables.psql, ["--no-psqlrc", "--command", "SELECT 1"], {
  env: server.bundledClientEnvironment(),
  stdio: "inherit",
});
```

## <a name="stop"></a>Stopping a server

A server belongs to the process that started it. There are three ways to stop it:

- `await using`, as in the [quick start](#quick-start), stops it at the end of the scope.
- `withPostgres(options, async server => { ... })` stops it when your function ends, also after an error, which it then passes on.
- `await server.stop()` stops it whenever you want.

On Windows, the wrapper logs in to the server before it stops it.
So keep the superuser's password and the database `postgres`: without them, the stop fails and the server keeps running.

**When your process ends without `stop()`, the server keeps running** and its directory stays.
That happens, for example, after Ctrl+C, `process.exit()` or an uncaught error.
Ctrl+C never reaches the server, so your own `SIGINT` handler can still use the database before it calls `stop()`.
A server that still runs also keeps your process alive, so a script that forgets `stop()` does not end.

**With `supervise: true`, the server also stops when your process ends without `stop()`**, even when it is killed.
A small second Node.js process watches yours, stops the server and deletes its directory.
Use it for test runs and development servers. Three things to know:

- The server does not keep your process alive.
  A script that only waits for Ctrl+C has to stay alive by itself, for example with a timer.
- If the second process is killed together with yours, the server keeps running.
- The second process tries several times to stop the server.
  If it cannot, for example on Windows while every connection is in use, the server and its directory stay.

On Windows PowerShell 5.1, whatever waits for the end of a script's output also waits for a server that the script left running.
Stop the server, or use `supervise: true` or PowerShell 7.

## <a name="source"></a>Where PostgreSQL comes from

By default, the wrapper uses the archive that your package manager installed, and downloads nothing.
The option `install.source` selects another source:

| `install.source`         | PostgreSQL comes from                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `"package"`              | The platform package that was installed with the binaries package. The default.                              |
| `"download"`             | The same archive from GitHub. Needs the binaries package, but not its platform packages (`--omit=optional`). |
| `{ archive, sha256 }`    | An archive on your disk.                                                                                     |
| `{ url, sha256, size? }` | An archive from your own server.                                                                             |

`sha256` proves that the archive is the right one, so take it from a place that you trust.
For a proxy, set `NODE_USE_ENV_PROXY=1` beside `HTTPS_PROXY`; for a company's own certificates, `NODE_EXTRA_CA_CERTS`.

### <a name="cache"></a>The cache

Extracted releases stay in a cache, about 120 MB each:

| System  | Default                                                             |
| ------- | ------------------------------------------------------------------- |
| Linux   | `$XDG_CACHE_HOME/portable-postgres` or `~/.cache/portable-postgres` |
| macOS   | `~/Library/Caches/portable-postgres`                                |
| Windows | `%LOCALAPPDATA%\portable-postgres\cache`                            |

The variable `PORTABLE_POSTGRES_CACHE` or the option `install.cacheDirectory` selects another directory.

- **Who may write to it:** only people you trust. PostgreSQL runs from there with your rights.
  On Linux and macOS, the directory must belong to you or to root, and not everybody may write to it. The wrapper refuses it otherwise.
  On Windows it does not check this.
- **What you may delete:** nothing deletes old releases.
  Delete a directory in `installations` when no server runs from it, and `staging` when nothing is being installed.

### <a name="ahead"></a>Installing ahead of time

`installPostgres()` fills the cache without starting a server, and so does the command:

```sh
npx @vegardit/portable-postgres install
```

`npx @vegardit/portable-postgres info` shows the platform, the versions and the cache.

Install both packages before you use `npx`: it otherwise downloads the wrapper from npm.
On a computer that must never use the network, put the command into your `package.json` instead, and run it with `npm run postgres:install`:

```json
{
  "scripts": {
    "postgres:install": "portable-postgres install"
  }
}
```

Set `PORTABLE_POSTGRES_OFFLINE=1` to forbid every download by the wrapper.
The option `install.offline` takes priority over the variable, in both directions.

When you build a container image, root may fill the cache and another user may run the server.
Set `PORTABLE_POSTGRES_CACHE` to the same directory for both.

## <a name="tests"></a>A guide for tests

**Start one server for the whole test run**, not one for each test file.
Start it before all tests, with `supervise: true`, so that it also stops when the test run is killed.
Create your roles and your schema once, in a database of its own, and let no test connect to that database.

The project's README has the [complete example for Vitest](https://github.com/vegardit/portable-postgres#usage-npm-vitest).

Then choose how the tests stay apart:

| Your code under test                                         | Give each test file                             | Why                                                |
| ------------------------------------------------------------ | ----------------------------------------------- | -------------------------------------------------- |
| Opens transactions itself, or uses more than one connection  | A copy: `CREATE DATABASE test_1 TEMPLATE app`   | Each file has its own tables and data.             |
| Only runs queries on a connection that the test passes to it | One shared copy, and `ROLLBACK` after each test | Much faster with many files, above all on Windows. |

With a schema of 100 tables, a copy took about 0.7 seconds on Windows and 0.2 seconds on Linux.
In one trial, 48 test files took 9 seconds with a shared copy and 60 seconds with a copy each.

Keep in mind for copies:

- PostgreSQL refuses to copy a database while another session uses it.
  If you preload pg_cron, it stays connected to one database, by default that of the option `database`.
  To copy that database, add `"cron.database_name": "postgres"` to `settings`, and create pg_cron in `postgres`.
- Roles belong to the server, not to a database. Create them only once.
- You need not delete the copies. They are deleted with the server.

Keep in mind for a shared copy:

- Create it once, in the same setup as the schema. A second `CREATE DATABASE` with the same name fails.
- Run `BEGIN` before each test and `ROLLBACK` after it, on the same connection, also when the test fails.
- Sequences keep counting after a `ROLLBACK`, so do not expect certain IDs.
- Parallel tests that write the same key wait for each other.
- Tests that share a connection must not run at the same time.

## <a name="errors"></a>Errors

| Error                      | When                                                                                                   | Useful properties                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| `TypeError`                | An option or argument is wrong. The call itself did nothing.                                           |                                           |
| `UnsupportedPlatformError` | There is no archive for this system, or the system is too old.                                         | `platform`, `arch`, `libc`, `requirement` |
| `InstallError`             | PostgreSQL is missing, damaged or cannot be installed.                                                 | `location`, `problems`                    |
| `StartError`               | The server did not start in time or failed.                                                            | `phase`, `log`, `exitCode`, `directory`   |
| `StopError`                | The server had ended by itself, could not be stopped, or its directory could not be deleted.           | `directory`, `exit`                       |
| `AggregateError`           | A start or your `withPostgres` function failed or was cancelled, and the cleanup after it failed, too. | `errors`                                  |

A `StartError` shows the last lines that PostgreSQL logged, if there are any.
A start that you cancel rejects with the reason of your `AbortSignal`.
In an `AggregateError`, the first of the `errors` is the original error or that reason, the second says what is left.

After a `StopError`, the server's directory is kept, so that you can look into it. What you can do depends on `server.state`:

- `"exited"`: the server had ended by itself. Every further `stop()` fails the same way.
  Delete the directory yourself when you no longer need it. It contains the password.
- Otherwise, you can call `stop()` again.
  On Linux and macOS, that may not help if the second process of `supervise: true` was killed.
  The error then says which process may still run.
  Before you end it yourself, check that its command line names the server's directory.

## <a name="license"></a>License

The wrapper is released under the [Apache License 2.0](https://github.com/vegardit/portable-postgres/blob/main/LICENSE.txt).
PostgreSQL and the extensions in the binaries package have [their own licenses](https://github.com/vegardit/portable-postgres#license).
