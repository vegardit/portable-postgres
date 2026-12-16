/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * `startPostgres` and `withPostgres`: the start sequence of a disposable instance.
 * Every step has a deadline; a failure or an abort stops what was started before the promise rejects, and deletes the
 * instance directory unless it is kept: for `keepDirectory`, for diagnosis of a server that ended on its own, or
 * because processes that the wrapper could not end may still use it.
 */
import { randomInt } from "node:crypto";
import { appendFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type BootstrapClient,
  bootstrapClient,
  identityProblem,
  runSql,
  SqlError,
} from "./bootstrap.ts";
import { childEnvironment, run } from "./child.ts";
import {
  authenticationMethod,
  configurationFileName,
  hbaConfiguration,
  includeLine,
  invariantArguments,
  passwordFileLine,
  quoteIdentifier,
  wrapperConfiguration,
} from "./configuration.ts";
import { cleanupFailed, StartError, type StartPhase } from "./errors.ts";
import { checkHost, type HostLibrary, missingLibraryProblem } from "./host.ts";
import { provision } from "./install.ts";
import {
  createInstanceDirectory,
  deleteInstanceDirectory,
  type InstanceDirectory,
  writePrivateFile,
} from "./instance-directory.ts";
import { createInstance, describeExit, type PostgresInstance } from "./instance.ts";
import {
  type Installation,
  installationPathProblem,
  type OpenedInstallation,
  openWithManifest,
} from "./installation.ts";
import { type StartConfig, startConfig, type StartOptions } from "./options.ts";
import {
  closeLogOnExit,
  readPostmasterStatus,
  type ServerExit,
  ServerLog,
  type ServerProcess,
  spawnServer,
} from "./server.ts";
import { cutMarker, describeError, unlessAborted } from "./util.ts";
import { startSupervised } from "./supervised.ts";
import { startWindowsServer } from "./windows-server.ts";
import { ansiCodePage, windowsPathProblem } from "./windows.ts";

const windows = process.platform === "win32";

/** How often the start looks at `postmaster.pid` while the server comes up. */
const pollInterval = 50;

/** How many ports the start tries when the caller chose none. */
const portAttempts = 4;

/**
 * Changes to the start sequence that only the wrapper's tests use, to bring about rare conditions at a chosen moment.
 * `startPostgres` runs without them, and the package does not export them.
 */
export interface StartHooks {
  /** The port of the first attempt when the caller chose none, instead of a random one. */
  readonly firstPort?: number | undefined;
  /**
   * Runs when the server is ready and its identity confirmed, before the bootstrap phase; the start waits for it. Not
   * with `supervise`, whose start runs in another process.
   */
  readonly beforeBootstrap?:
    | ((context: { directory: string; serverExit: Promise<ServerExit> }) => Promise<void>)
    | undefined;
  /**
   * Receives what a failed start leaves when its cleanup sent the server no stop signal and released it, which happens
   * on Windows only: the supervisor, which has time, takes the server over and stops it once it can.
   */
  readonly released?: ((leftover: Leftover) => void) | undefined;
  /**
   * Receives the instance directory once the start has created it: the supervisor reports it, so that the caller can
   * name it should the supervisor end before the start does.
   */
  readonly created?: ((directory: InstanceDirectory) => void) | undefined;
}

/** A server that a failed start released, with what it takes to reach it. */
export interface Leftover {
  readonly directory: InstanceDirectory;
  readonly port: number;
  readonly client: BootstrapClient;
}

/** Starts one disposable instance and resolves once it answers an authenticated query. */
export function startPostgres(options?: StartOptions): Promise<PostgresInstance> {
  return startWithHooks(options, {});
}

/** `startPostgres` with test hooks. */
export async function startWithHooks(
  options: StartOptions | undefined,
  hooks: StartHooks,
): Promise<PostgresInstance> {
  return startFromConfig(startConfig(options), hooks);
}

/** The start with checked options; the supervisor's, which gets them over its IPC channel, too. */
export async function startFromConfig(
  config: StartConfig,
  hooks: StartHooks,
): Promise<PostgresInstance> {
  config.signal?.throwIfAborted();
  // Before anything is installed, because it would be of no use.
  if (process.getuid?.() === 0) {
    throw new StartError(
      "PostgreSQL refuses to run as root. Start it as an unprivileged user.",
      { phase: "preflight" },
    );
  }
  const opened = await openOrInstall(config);
  const { installation } = opened;
  const pathProblem = await installationPathProblem(installation.root);
  config.signal?.throwIfAborted();
  // In the caller's process also under supervision, so that a start that cannot succeed starts no supervisor.
  checkHost(installation.target, opened.hostLibraries);
  if (pathProblem !== undefined) {
    throw new StartError(
      `The installation path ${installation.root} ${pathProblem}. Move the installation to another directory.`,
      { phase: "preflight" },
    );
  }
  if (config.supervise) return startSupervised(config, installation, hooks.firstPort);
  return new StartSequence(config, opened, hooks).run();
}

/**
 * Opens the caller's installation, or the one from the npm packages. An `Installation` object proves nothing about the
 * directory now; the start checks it again from its root. An abort in the meantime wins over a failure to open it, as in
 * every later step; the installer sees to that itself.
 */
function openOrInstall({ installation, signal }: StartConfig): Promise<OpenedInstallation> {
  return typeof installation === "string"
    ? unlessAborted(openWithManifest(installation), signal)
    : provision(installation, signal);
}

/** Starts an instance, runs `use`, always stops the instance, and returns `use`'s result. */
export function withPostgres<T>(use: (instance: PostgresInstance) => Promise<T>): Promise<T>;
export function withPostgres<T>(
  options: StartOptions,
  use: (instance: PostgresInstance) => Promise<T>,
): Promise<T>;
export async function withPostgres<T>(
  first: StartOptions | ((instance: PostgresInstance) => Promise<T>),
  second?: (instance: PostgresInstance) => Promise<T>,
): Promise<T> {
  const [options, use] = typeof first === "function" ? [undefined, first] : [first, second];
  if (typeof use !== "function") throw new TypeError("withPostgres needs a function to run.");
  const instance = await startPostgres(options);
  let result: T;
  try {
    result = await use(instance);
  } catch (error) {
    try {
      await instance.stop();
    } catch (stopError) {
      throw new AggregateError([error, stopError],
        "The function failed, and stopping the server failed too.", { cause: stopError });
    }
    throw error;
  }
  await instance.stop();
  return result;
}

/**
 * Hides the password in a line of initdb's output. initdb sets it with `ALTER USER … WITH PASSWORD E'…'`, and
 * PostgreSQL prints that statement when it fails for any reason. Everything after the opening quote goes, to the end
 * of the line: the password may contain doubled quotes, and a cut line has no closing quote.
 */
export function hideInitdbPassword(line: string): string {
  const statement = /\bPASSWORD\s+E?'/.exec(line);
  if (statement === null) return line;
  return line.slice(0, statement.index + statement[0].length) + "[hidden]"
    + (line.endsWith(cutMarker) ? cutMarker : "");
}

/** A step that failed, with the details that its `StartError` reports. */
class StepError extends Error {
  override readonly name = "StepError";
  readonly details: {
    readonly exitCode?: number | undefined;
    readonly signal?: string | undefined;
    readonly log?: string | undefined;
  };

  constructor(message: string, details: StepError["details"] = {}, options?: ErrorOptions) {
    super(message, options);
    this.details = details;
  }
}

class StartSequence {
  readonly #config: StartConfig;
  readonly #installation: Installation;
  /** What the installation needs from the host, for the error of a program that Windows cannot load. */
  readonly #hostLibraries: readonly HostLibrary[];
  #environment: Record<string, string> = {};
  #phase: StartPhase = "preflight";
  #directory: InstanceDirectory | undefined;
  #log: ServerLog | undefined;
  #server: ServerProcess | undefined;
  /** `postmaster.pid` of the current server has reported "ready". */
  #serverReady = false;
  #port = 0;
  /** The client of the current port. */
  #client: BootstrapClient | undefined;
  /** Set when processes that the wrapper cannot end may still use the directory. */
  #preserve = false;
  readonly #hooks: StartHooks;

  constructor(config: StartConfig, opened: OpenedInstallation, hooks: StartHooks) {
    this.#config = config;
    this.#installation = opened.installation;
    this.#hostLibraries = opened.hostLibraries;
    this.#hooks = hooks;
  }

  async run(): Promise<PostgresInstance> {
    try {
      return await this.#steps();
    } catch (error) {
      throw await this.#fail(error);
    }
  }

  async #steps(): Promise<PostgresInstance> {
    const config = this.#config;
    const directory = await createInstanceDirectory(config.directory);
    this.#directory = directory;
    this.#hooks.created?.(directory);
    const pathProblem = windows
      ? windowsPathProblem(directory.path, await ansiCodePage())
      : undefined;
    if (pathProblem !== undefined) {
      throw new StepError(
        `The instance directory path ${directory.path} ${pathProblem}. Use another directory.`,
      );
    }
    this.#environment = childEnvironment(
      dirname(this.#installation.executables.postgres),
      directory.opensslConfiguration,
    );
    this.#checkAbort();

    this.#phase = "initdb";
    await this.#initdb(directory);
    this.#checkAbort();

    this.#phase = "start";
    await writeFile(join(directory.data, "pg_hba.conf"), hbaConfiguration(config.host), {
      mode: 0o600,
    });
    await writePrivateFile(join(directory.data, configurationFileName),
      wrapperConfiguration(config));
    await appendFile(join(directory.data, "postgresql.conf"), includeLine);
    this.#log = new ServerLog(directory.serverLog, config.onLog === undefined
      ? undefined
      : line => config.onLog?.(line, "server"), { follow: windows });
    const { client, server } = await this.#startServer(directory, this.#log);
    // On Windows the server writes its log itself, which the wrapper reads at intervals: the caller sees the lines
    // up to the start before the promise resolves, as it does on Linux and macOS.
    await this.#log.refresh();

    this.#phase = "bootstrap";
    await this.#hooks.beforeBootstrap?.({ directory: directory.path, serverExit: server.exit });
    if (config.database !== "postgres") {
      try {
        await runSql(client, `CREATE DATABASE ${quoteIdentifier(config.database)};\n`,
          config.timeouts.bootstrap, config.signal);
      } catch (error) {
        this.#checkAbort();
        throw this.#sqlFailure(`Could not create the database ${JSON.stringify(config.database)}.`,
          error);
      }
    }
    this.#checkAbort();

    return createInstance({
      host: config.host,
      port: this.#port,
      user: config.user,
      password: config.password,
      database: config.database,
      installation: this.#installation,
      directory,
      server,
      log: this.#log,
      client,
      keepDirectory: config.keepDirectory,
      bootstrapTimeout: config.timeouts.bootstrap,
      stopTimeout: config.timeouts.stop,
    });
  }

  async #initdb(directory: InstanceDirectory): Promise<void> {
    const config = this.#config;
    const { locale } = config;
    // initdb reads only the first line of the file, which is why a password must not contain a line break.
    await writePrivateFile(directory.initdbPasswordFile, config.password + "\n");
    const args = [
      "-D",
      directory.data,
      "-U",
      config.user,
      "--pwfile=" + directory.initdbPasswordFile,
      "--auth-host=" + authenticationMethod,
      "--auth-local=" + authenticationMethod,
      "--encoding=" + locale.encoding,
      "--locale=" + locale.locale,
      "--locale-provider=" + locale.provider,
      ...locale.builtinLocale === undefined ? [] : ["--builtin-locale=" + locale.builtinLocale],
      ...locale.icuLocale === undefined ? [] : ["--icu-locale=" + locale.icuLocale],
      "--no-instructions",
      // Waiting until the new cluster has reached the disk takes about half of a start on Windows. It guards mainly
      // against a crash of the host, against which this server does not protect its data anyway.
      ...config.durability === "disposable" ? ["--no-sync"] : [],
    ];
    let result;
    try {
      // An abort that came while the password file was written: on Windows it would wait for all of initdb.
      this.#checkAbort();
      result = await run(this.#installation.executables.initdb, args, {
        environment: this.#environment,
        timeout: config.timeouts.initdb,
        // Windows ends only initdb itself, not the postgres processes that it runs, which would keep using the
        // directory. An abort there waits for initdb to finish, within its deadline, and the cleanup then deletes
        // the directory as on Linux and macOS.
        signal: windows ? undefined : config.signal,
        redactLine: hideInitdbPassword,
        onLine: config.onLog === undefined ? undefined : line => config.onLog?.(line, "initdb"),
      });
      if (result.timedOut && windows) {
        // Windows ends only initdb itself: the copy that it starts with a restricted token under an administrator's
        // token, and the postgres processes that it runs, may go on writing to the directory. It is kept, also when
        // removing the password file fails.
        this.#preserve = true;
      }
    } finally {
      await rm(directory.initdbPasswordFile, { force: true });
    }
    if (result.timedOut && windows) {
      // An abort, which Windows does not pass to initdb, changes nothing about that, so this comes before the abort
      // check.
      throw new StepError(
        `initdb did not finish within ${config.timeouts.initdb} ms and was killed. Programs that it started may `
          + `still run in the directory, so it is kept: ${directory.path}`,
        { log: result.output },
      );
    }
    this.#checkAbort();
    if (result.timedOut) {
      // initdb waits for every program that it runs, so it still ran at the deadline, and killing its process
      // group ended them all: nothing writes to the directory any more, and the cleanup deletes it as after any
      // other failure.
      throw new StepError(
        `initdb did not finish within ${config.timeouts.initdb} ms and was killed.`,
        { log: result.output },
      );
    }
    if (result.code !== 0) {
      // initdb is the first program of every start, so a library that Windows does not find shows here.
      const library = missingLibraryProblem(result.code, this.#hostLibraries);
      const reason = library === undefined ? "" : " " + library;
      throw new StepError(`initdb failed with ${describeExit(result)}.${reason}`, {
        exitCode: result.code ?? undefined,
        signal: result.signal ?? undefined,
        log: result.output,
      });
    }
  }

  /** Starts the server, on another port when the chosen one is taken, and waits until it is ready. */
  async #startServer(
    directory: InstanceDirectory,
    log: ServerLog,
  ): Promise<{ client: BootstrapClient; server: ServerProcess }> {
    const config = this.#config;
    const deadline = Date.now() + config.timeouts.startup;
    for (let attempt = 1;; attempt++) {
      this.#phase = "start";
      this.#port = config.port
        ?? (attempt === 1 ? this.#hooks.firstPort : undefined)
        ?? randomInt(16_384, 49_152);
      // Written for each port, before the server can accept the first connection.
      await writeFile(directory.passwordFile,
        passwordFileLine(config.host, this.#port, config.user, config.password), { mode: 0o600 });
      const client = bootstrapClient(this.#installation.executables.psql, this.#environment, {
        host: config.host,
        port: this.#port,
        user: config.user,
        passwordFile: directory.passwordFile,
      });
      this.#client = client;
      // An abort during the file writes above must not start a server: on Windows, the start's cleanup could stop it
      // only once it is ready and its identity confirmed, which may take longer than the stop's first step.
      this.#checkAbort();
      const server = windows
        ? startWindowsServer({
          pgCtl: this.#installation.executables.pg_ctl,
          dataDirectory: directory.data,
          invariants: invariantArguments(config.host, this.#port),
          environment: this.#environment,
          log,
          // A stop must still confirm the identity after the start was aborted, so it ignores the abort signal, and
          // after the start ran out of time, so its deadline is the stop's.
          confirmIdentity: timeout => identityProblem(client, directory.data, timeout),
        })
        : spawnServer(
          this.#installation.executables.postgres,
          directory.data,
          invariantArguments(config.host, this.#port),
          this.#environment,
          log,
        );
      this.#server = server;
      this.#serverReady = false;
      const outcome = await this.#waitUntilReady(directory, server, client, deadline);
      if (outcome === "ready") return { client, server };
      if (config.port !== undefined || attempt === portAttempts) {
        throw new StepError(
          config.port === undefined
            ? `${portAttempts} random ports were taken.`
            : `Port ${config.port} is taken.`,
          { log: log.tail() },
        );
      }
    }
  }

  async #waitUntilReady(
    directory: InstanceDirectory,
    server: ServerProcess,
    client: BootstrapClient,
    deadline: number,
  ): Promise<"ready" | "port taken"> {
    const config = this.#config;
    let lastProblem = "the server did not report that it is ready";
    for (;;) {
      this.#checkAbort();
      if (server.exited()) {
        const spawnError = server.spawnError();
        if (spawnError !== undefined) {
          throw new StepError(`Could not start postgres: ${describeError(spawnError)}`, {}, {
            cause: spawnError,
          });
        }
        const exit = await server.exit;
        if (server.portTaken()) return "port taken";
        throw new StepError(`The server exited with ${describeExit(exit)} before it was ready.`, {
          exitCode: exit.code ?? undefined,
          signal: exit.signal ?? undefined,
          log: this.#log?.tail(),
        });
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new StepError(
          `The server was not ready within ${config.timeouts.startup} ms: ${lastProblem}.`,
          { log: this.#log?.tail() },
        );
      }
      const status = await readPostmasterStatus(directory.data);
      if (status !== undefined && server.ownsPid(status.pid) && status.status === "ready") {
        this.#phase = "ready";
        this.#serverReady = true;
        const problem = await identityProblem(client, directory.data,
          Math.min(remaining, config.timeouts.bootstrap), config.signal);
        this.#checkAbort();
        if (problem === undefined) return "ready";
        lastProblem = problem;
      }
      try {
        await delay(pollInterval, undefined, { signal: config.signal });
      } catch {
        this.#checkAbort();
      }
    }
  }

  #checkAbort(): void {
    this.#config.signal?.throwIfAborted();
  }

  #sqlFailure(message: string, error: unknown): StepError {
    return new StepError(`${message} ${describeError(error)}`, {
      exitCode: error instanceof SqlError ? error.exitCode : undefined,
      log: error instanceof SqlError ? error.output : undefined,
    }, { cause: error });
  }

  /**
   * Stops the server and deletes the directory unless it is kept, then returns the error to reject with: the abort
   * reason, or a `StartError` for the failed phase. A failed cleanup, or one that keeps the directory of a server that
   * ended on its own after an abort, turns it into an `AggregateError` with the original first.
   */
  async #fail(error: unknown): Promise<unknown> {
    const config = this.#config;
    const aborted = config.signal?.aborted === true;
    const failure = error instanceof StepError ? error : undefined;
    let keep = config.keepDirectory || this.#preserve;
    let cleanupError: unknown;
    try {
      const server = this.#server;
      /** The server ended otherwise than through this cleanup's stop. */
      let endedOnItsOwn = false;
      if (server !== undefined) {
        let stoppedHere = false;
        if (!server.exited()) {
          let exit: ServerExit | undefined;
          try {
            // A server that has not been ready yet may still come up: on Windows the stop waits for that as long as the
            // start would have, because it can confirm the identity only of a ready server.
            exit = await server.stop(config.timeouts.stop, {
              startupTimeout: this.#serverReady ? undefined : config.timeouts.startup,
            });
          } catch (problem) {
            // Nothing was sent, and the server may write to its log until it ends.
            if (this.#log !== undefined) void closeLogOnExit(server, this.#log);
            if (this.#directory !== undefined && this.#client !== undefined) {
              this.#hooks.released?.({
                directory: this.#directory,
                port: this.#port,
                client: this.#client,
              });
            }
            throw new Error(
              `${describeError(problem)} Its directory is kept: ${
                this.#directory?.path ?? "unknown"
              }`,
              { cause: problem },
            );
          }
          if (exit === undefined) {
            if (this.#log !== undefined) void closeLogOnExit(server, this.#log);
            // An aborted start rejects with the abort reason, so this message is where the caller finds the directory.
            throw new Error(
              `The server did not stop within two steps of ${config.timeouts.stop} ms; `
                + `its directory is kept: ${this.#directory?.path ?? "unknown"}`,
            );
          }
          if (!server.processesEnded()) {
            await this.#log?.close();
            throw new Error(
              "The server stopped, but another process kept its output pipe open and may still use its directory, "
                + `which is kept: ${this.#directory?.path ?? "unknown"}`,
            );
          }
          // Both shutdowns end the server with exit code 0, and an exit by the stop's own signal ended a postmaster
          // before it had started anything (see ServerProcess.stop). A shutdown that something else started and that
          // ends with exit code 0 while this stop runs counts as the stop's too: the postmaster reaped its children
          // first, so nothing uses the directory any more.
          stoppedHere = exit.code === 0 || exit.signal === "SIGINT" || exit.signal === "SIGQUIT";
        }
        // Decided after the stop, whose end can also be one of these: a taken port, which the start retries or
        // reports, and a server program that could not be started leave nothing worth keeping. Any other end on its
        // own keeps the directory for diagnosis, as the handle keeps it after the start, and because processes of a
        // postmaster that crashed may still use it.
        endedOnItsOwn = !stoppedHere && !server.portTaken() && server.spawnError() === undefined;
      }
      await this.#log?.close();
      // An aborted start rejects with the abort reason, so an error that names the kept directory goes with it: the
      // step's own, or one for the failure that came instead, such as a password file that could not be removed.
      if (aborted && this.#preserve) {
        throw failure ?? new Error(
          `${describeError(error)} The directory is kept: ${this.#directory?.path ?? "unknown"}`,
          { cause: error },
        );
      }
      if (aborted && endedOnItsOwn) {
        throw new Error(
          `The server ended on its own during the start; its directory is kept: ${
            this.#directory?.path ?? "unknown"
          }`,
          { cause: failure ?? error },
        );
      }
      if (endedOnItsOwn) keep = true;
      if (this.#directory !== undefined && !keep) await deleteInstanceDirectory(this.#directory);
    } catch (problem) {
      keep = true;
      cleanupError = problem;
    }
    const original = aborted
      ? config.signal.reason
      : new StartError(
        failure?.message ?? `Could not start PostgreSQL: ${describeError(error)}`,
        {
          phase: this.#phase,
          exitCode: failure?.details.exitCode,
          signal: failure?.details.signal,
          log: failure?.details.log ?? this.#log?.tail() ?? "",
          directory: keep ? this.#directory?.path : undefined,
        },
        { cause: failure === undefined ? error : failure.cause },
      );
    if (cleanupError === undefined) return original;
    return cleanupFailed(original, cleanupError);
  }
}
