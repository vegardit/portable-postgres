/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** The handle of a running instance: its connection details, its databases, and its stop. */
import type { inspect } from "node:util";
import { type BootstrapClient, runSql } from "./bootstrap.ts";
import { authenticationMethod, connectionUri, quoteIdentifier } from "./configuration.ts";
import { StopError } from "./errors.ts";
import { deleteInstanceDirectory, type InstanceDirectory } from "./instance-directory.ts";
import type { Installation } from "./installation.ts";
import { checkName, type LoopbackHost } from "./options.ts";
import {
  closeLogOnExit,
  type ServerExit,
  type ServerLog,
  type ServerProcess,
} from "./server.ts";
import { describeError, isRecord } from "./util.ts";

/** A disposable PostgreSQL server that `startPostgres` started. */
export interface PostgresInstance extends AsyncDisposable {
  readonly host: LoopbackHost;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  /** `postgres://user:password@host:port/database`, with the user, password and database percent-encoded. */
  readonly connectionString: string;
  readonly installation: Installation;
  /** The owned instance directory with `data/`, `server.log` and `pgpass`. */
  readonly directory: string;
  /**
   * `"ready"` until `stop()`, or `"exited"` when the server ends on its own. A `stop()` that cannot prove the end
   * leaves `"stopping"`, even when the server ends later, until another `stop()` succeeds (`"stopped"`) or finds
   * that the server failed (`"exited"`).
   */
  readonly state: "ready" | "stopping" | "stopped" | "exited";
  /** Settles when the server process ends, through `stop()` or on its own; never rejects. */
  readonly exited: Promise<ServerExit>;

  /** A plain object for node-postgres, postgres.js and similar clients. */
  readonly connectionConfig: (database?: string) => ConnectionConfig;
  readonly connectionUri: (database?: string) => string;
  /**
   * `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`, `PGPASSFILE` (the instance's private password file) and
   * `PGREQUIREAUTH=scram-sha-256`, with which libpq 16 or later refuses to hand the password to another program on
   * the port, for example after the server has ended. Older libpq ignores the variable. On Windows, programs such as
   * psql read the environment in the ANSI code page, and libpq sends those bytes unconverted, so they connect to a
   * database whose name is not ASCII only when that code page is UTF-8 (65001).
   */
  readonly clientEnvironment: (database?: string) => Record<string, string>;
  /** Names may contain any character except control characters. */
  readonly createDatabase: (
    name: string,
    options?: { owner?: string | undefined },
  ) => Promise<void>;
  readonly dropDatabase: (name: string, options?: { force?: boolean | undefined }) => Promise<void>;
  /**
   * Stops the server and deletes the instance directory. Concurrent calls share one promise; a call after a
   * rejection tries again. Resolves only after the server is proven stopped. Call it also after the server ended on
   * its own: it then rejects with how the server ended, keeps the directory for diagnosis, and closes the server
   * log. On Windows the stop first confirms the
   * server's identity with a query, and sends nothing while it cannot, for example while every connection slot is
   * taken or while a shutdown that something else started is under way.
   */
  readonly stop: () => Promise<void>;
}

/** The connection details of an instance as one object. */
export interface ConnectionConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

/** What a started instance consists of, handed over by the start sequence. */
export interface InstanceParts {
  readonly host: LoopbackHost;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  readonly installation: Installation;
  readonly directory: InstanceDirectory;
  readonly server: ServerProcess;
  readonly log: ServerLog;
  readonly client: BootstrapClient;
  readonly keepDirectory: boolean;
  readonly bootstrapTimeout: number;
  readonly stopTimeout: number;
}

const redacted = "[redacted]";

/**
 * The symbol of `util.inspect.custom`. Importing `node:util` as a module would open the standard output pipes, which
 * the import of the wrapper must not do.
 */
const inspectCustom = Symbol.for("nodejs.util.inspect.custom");

class Instance implements PostgresInstance {
  readonly host: LoopbackHost;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  readonly connectionString: string;
  readonly installation: Installation;
  readonly directory: string;
  readonly exited: Promise<ServerExit>;
  readonly #parts: InstanceParts;
  #state: PostgresInstance["state"] = "ready";
  #stopping: Promise<void> | undefined;
  #serverStopped = false;

  constructor(parts: InstanceParts) {
    this.#parts = parts;
    this.host = parts.host;
    this.port = parts.port;
    this.user = parts.user;
    this.password = parts.password;
    this.database = parts.database;
    this.connectionString = this.connectionUri();
    this.installation = parts.installation;
    this.directory = parts.directory.path;
    this.exited = parts.server.exit;
    // The log closes once the server ends, whatever the state: no stop() may follow an end on its own, or one during a
    // stop that failed or ran out of time, and on Windows the log is read at intervals until it closes. A later stop()
    // closes it again before it returns, which does no harm.
    void closeLogOnExit(parts.server, parts.log);
    void this.exited.then(() => {
      if (this.#state === "ready") this.#state = "exited";
    });
  }

  get state(): PostgresInstance["state"] {
    return this.#state;
  }

  connectionConfig(database: string = this.database): ConnectionConfig {
    return { host: this.host, port: this.port, user: this.user, password: this.password, database };
  }

  connectionUri(database: string = this.database): string {
    return connectionUri(this.host, this.port, this.user, this.password, database);
  }

  clientEnvironment(database: string = this.database): Record<string, string> {
    return {
      PGHOST: this.host,
      PGPORT: String(this.port),
      PGUSER: this.user,
      PGDATABASE: database,
      PGPASSFILE: this.#parts.directory.passwordFile,
      // The server accepts only this method, so requiring it costs a working connection nothing.
      PGREQUIREAUTH: authenticationMethod,
    };
  }

  async createDatabase(name: string, options: { owner?: string | undefined } = {}): Promise<void> {
    const database = checkName(name, "The database name");
    if (!isRecord(options)) throw new TypeError("The options of createDatabase must be an object.");
    const owner = options.owner === undefined ? undefined : checkName(options.owner, "owner");
    await this.#sql(
      `CREATE DATABASE ${quoteIdentifier(database)}`
        + (owner === undefined ? "" : ` OWNER ${quoteIdentifier(owner)}`),
      `create the database ${JSON.stringify(database)}`,
    );
  }

  async dropDatabase(name: string, options: { force?: boolean | undefined } = {}): Promise<void> {
    const database = checkName(name, "The database name");
    if (!isRecord(options)) throw new TypeError("The options of dropDatabase must be an object.");
    if (options.force !== undefined && typeof options.force !== "boolean") {
      throw new TypeError("force must be a boolean.");
    }
    await this.#sql(
      `DROP DATABASE ${quoteIdentifier(database)}`
        + (options.force === true ? " WITH (FORCE)" : ""),
      `drop the database ${JSON.stringify(database)}`,
    );
  }

  stop(): Promise<void> {
    this.#stopping ??= this.#stop().catch((error: unknown) => {
      // A later call tries again.
      this.#stopping = undefined;
      throw error;
    });
    return this.#stopping;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.stop();
  }

  async #sql(statement: string, purpose: string): Promise<void> {
    if (this.#state !== "ready") {
      throw new Error(`Cannot ${purpose}: the server is ${this.#state}.`);
    }
    try {
      await runSql(this.#parts.client, statement + ";\n", this.#parts.bootstrapTimeout);
    } catch (error) {
      // psql reads the password from the password file; neither the statement nor its errors contain it.
      throw new Error(`Could not ${purpose}: ${describeError(error)}`, { cause: error });
    }
  }

  async #stop(): Promise<void> {
    const { server, log, directory } = this.#parts;
    if (this.#state === "exited") {
      const exit = await server.exit;
      await log.close();
      throw new StopError(
        `The server had already exited on its own (${describeExit(exit)}); `
          + `its directory is kept for diagnosis: ${directory.path}`,
        { directory: directory.path, exit },
      );
    }
    if (!this.#serverStopped) {
      this.#state = "stopping";
      let exit;
      try {
        exit = await server.stop(this.#parts.stopTimeout);
      } catch (error) {
        // Nothing was sent, so a later stop() tries again, or reports the end if the server ended meanwhile.
        this.#state = server.exited() ? "exited" : "ready";
        throw new StopError(`${describeError(error)} Its directory is kept: ${directory.path}`, {
          directory: directory.path,
        }, { cause: error });
      }
      if (exit === undefined) {
        // The server may still write to its log, which closes once the server ends (see the constructor).
        throw new StopError(
          `The server did not stop within two steps of ${this.#parts.stopTimeout} ms; `
            + `its directory is kept: ${directory.path}`,
          { directory: directory.path },
        );
      }
      await log.close();
      if (exit.code !== 0) {
        this.#state = "exited";
        throw new StopError(
          `The server stopped with ${
            describeExit(exit)
          }; its directory is kept for diagnosis: ${directory.path}`,
          { directory: directory.path, exit },
        );
      }
      this.#serverStopped = true;
    }
    if (!this.#parts.keepDirectory) {
      try {
        await deleteInstanceDirectory(directory);
      } catch (error) {
        throw new StopError(
          `The server stopped, but its directory could not be deleted: ${describeError(error)}`,
          { directory: directory.path, exit: await server.exit },
          { cause: error },
        );
      }
    }
    this.#state = "stopped";
  }

  /** The handle without its secrets, for `util.inspect`, `console.log` and `JSON.stringify`. */
  toJSON(): Record<string, unknown> {
    return {
      host: this.host,
      port: this.port,
      user: this.user,
      password: redacted,
      database: this.database,
      connectionString: connectionUri(this.host, this.port, this.user, redacted, this.database),
      directory: this.directory,
      nativeVersion: this.installation.nativeVersion,
      state: this.#state,
    };
  }

  [inspectCustom](_depth: number, options: object, inspectValue: typeof inspect): string {
    return `PostgresInstance ${inspectValue(this.toJSON(), options)}`;
  }
}

/** Creates the handle of an instance that the start sequence has proven ready. */
export function createInstance(parts: InstanceParts): PostgresInstance {
  return new Instance(parts);
}

/** Describes how a process exited, for error messages. On Windows the wrapper learns no exit status of the server. */
export function describeExit(exit: ServerExit): string {
  if (exit.code !== null) return `exit code ${exit.code}`;
  return exit.signal === null ? "an unknown exit status" : `signal ${exit.signal}`;
}
