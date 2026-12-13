/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** The errors that cross the supervisor's IPC channel as JSON, and how the caller rebuilds them. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { InstallError, StartError, StopError } from "../src/errors.ts";
import { fromWire, toWire, type WireError } from "../src/supervision.ts";

/** An error as the caller rebuilds it after the supervisor sent it. */
function crossed(error: unknown, supervisorReason?: unknown, callerReason?: unknown): unknown {
  // As JSON, which the channel carries, and not as a structured clone, which would keep more.
  const json = JSON.stringify(toWire(error, supervisorReason));
  return fromWire(JSON.parse(json) as WireError, callerReason);
}

test("rebuilds a StartError with its fields and the code of its cause", () => {
  const cause = Object.assign(new Error("spawn postgres ENOENT"), { code: "ENOENT" });
  const error = new StartError("Could not start postgres.", {
    phase: "start",
    exitCode: 3,
    signal: "SIGTERM",
    log: "first\nlast\n",
    directory: "/tmp/instance",
  }, { cause });
  const rebuilt = crossed(error);
  assert.ok(rebuilt instanceof StartError);
  assert.equal(rebuilt.message, error.message);
  assert.equal(rebuilt.phase, "start");
  assert.equal(rebuilt.exitCode, 3);
  assert.equal(rebuilt.signal, "SIGTERM");
  assert.equal(rebuilt.log, "first\nlast\n");
  assert.equal(rebuilt.directory, "/tmp/instance");
  assert.ok(rebuilt.cause instanceof Error);
  assert.equal(rebuilt.cause.message, "spawn postgres ENOENT");
  assert.equal((rebuilt.cause as NodeJS.ErrnoException).code, "ENOENT");
});

test("rebuilds a StopError with how the server exited", () => {
  const rebuilt = crossed(
    new StopError("stopped badly", { directory: "/d", exit: { code: 1, signal: null } }),
  );
  assert.ok(rebuilt instanceof StopError);
  assert.equal(rebuilt.message, "stopped badly");
  assert.equal(rebuilt.directory, "/d");
  assert.deepEqual(rebuilt.exit, { code: 1, signal: null });
});

test("rebuilds an InstallError with its location and problems", () => {
  const error = new InstallError("The installation is damaged.", {
    location: "/opt/postgres",
    problems: ["bin/postgres is missing", "manifest.json is missing"],
  });
  const rebuilt = crossed(error);
  assert.ok(rebuilt instanceof InstallError);
  assert.equal(rebuilt.message, error.message);
  assert.equal(rebuilt.location, "/opt/postgres");
  assert.deepEqual(rebuilt.problems, ["bin/postgres is missing", "manifest.json is missing"]);
});

test("gives an aborted start the caller's own reason, also inside an AggregateError", () => {
  const supervisorReason = new Error("The caller aborted the start.");
  const callerReason = new Error("enough");
  assert.equal(crossed(supervisorReason, supervisorReason, callerReason), callerReason);
  const cleanup = new Error("cleanup failed");
  const rebuilt = crossed(
    new AggregateError([supervisorReason, cleanup], "both", { cause: cleanup }),
    supervisorReason,
    callerReason,
  );
  assert.ok(rebuilt instanceof AggregateError);
  assert.equal(rebuilt.message, "both");
  assert.equal(rebuilt.errors[0], callerReason);
  assert.ok(rebuilt.errors[1] instanceof Error);
  assert.equal(rebuilt.errors[1].message, "cleanup failed");
  assert.ok(rebuilt.cause instanceof Error);
  assert.equal(rebuilt.cause.message, "cleanup failed");
});

test("keeps the name of another error and describes a thrown value that is no error", () => {
  const named = Object.assign(new Error("psql exited with code 2"), { name: "SqlError" });
  const rebuilt = crossed(named);
  assert.ok(rebuilt instanceof Error);
  assert.equal(rebuilt.name, "SqlError");
  const thrown = crossed("a string");
  assert.ok(thrown instanceof Error);
  assert.match(thrown.message, /a string/);
});
