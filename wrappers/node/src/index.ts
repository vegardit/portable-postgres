/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Public API of `@vegardit/portable-postgres`. Importing it has no side effects: it starts no process, opens no
 * handle or connection, installs no signal or exit handler, and writes no file.
 */
export {
  type HostRequirement,
  InstallError,
  StartError,
  type StartPhase,
  StopError,
  UnsupportedPlatformError,
} from "./errors.ts";
export { installPostgres } from "./install.ts";
export {
  type Installation,
  openInstallation,
  type OpenInstallationOptions,
} from "./installation.ts";
export type { ConnectionConfig, PostgresInstance } from "./instance.ts";
export type {
  InstallOptions,
  InstallSource,
  LocaleOptions,
  LoopbackHost,
  PreloadLibrary,
  SettingValue,
  StartOptions,
  StartTimeouts,
} from "./options.ts";
export { type Target, targets } from "./platform.ts";
export type { ServerExit } from "./server.ts";
export { startPostgres, withPostgres } from "./start.ts";
