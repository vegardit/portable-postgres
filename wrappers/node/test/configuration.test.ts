/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks the text of the files that the wrapper writes, the quoting it uses, and how it reads `postmaster.pid`. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  connectionUri,
  hbaConfiguration,
  includeLine,
  invariantArguments,
  passwordFileLine,
  quoteConfigurationValue,
  quoteIdentifier,
  wrapperConfiguration,
} from "../src/configuration.ts";
import { parsePostmasterStatus } from "../src/server.ts";

test("quotes configuration values with backslashes and quotes doubled", () => {
  assert.equal(quoteConfigurationValue("C:\\foo"), "'C:\\\\foo'");
  assert.equal(quoteConfigurationValue("it's"), "'it''s'");
});

test("quotes identifiers with double quotes doubled", () => {
  assert.equal(quoteIdentifier("app"), '"app"');
  assert.equal(quoteIdentifier('a "b"; DROP'), '"a ""b""; DROP"');
});

test("escapes colons and backslashes in every field of the password file", () => {
  assert.equal(
    passwordFileLine("::1", 5432, "us:er\\", "p:a@s/s\\w"),
    "\\:\\:1:5432:*:us\\:er\\\\:p\\:a@s/s\\\\w\n",
  );
});

test("percent-encodes the URI and writes ::1 in brackets", () => {
  const uri = connectionUri("::1", 5432, "us=er é", "p:a@s/s\\w", "da ta/x");
  assert.equal(uri, "postgres://us%3Der%20%C3%A9:p%3Aa%40s%2Fs%5Cw@[::1]:5432/da%20ta%2Fx");
  const parsed = new URL(uri);
  assert.equal(decodeURIComponent(parsed.username), "us=er é");
  assert.equal(decodeURIComponent(parsed.password), "p:a@s/s\\w");
  assert.equal(parsed.hostname, "[::1]");
  assert.equal(decodeURIComponent(parsed.pathname.slice(1)), "da ta/x");
  assert.equal(connectionUri("127.0.0.1", 1, "u", "p", "d"), "postgres://u:p@127.0.0.1:1/d");
});

test("writes the server's files", () => {
  assert.deepEqual(invariantArguments("::1", 40_000), [
    "-c",
    "listen_addresses=::1",
    "-c",
    "port=40000",
    "-c",
    "unix_socket_directories=",
  ]);
  assert.equal(hbaConfiguration("127.0.0.1"), "host all all 127.0.0.1/32 scram-sha-256\n");
  assert.equal(hbaConfiguration("::1"), "host all all ::1/128 scram-sha-256\n");
  assert.match(wrapperConfiguration("disposable"), /^lc_messages = 'C'\nfsync = 'off'\n$/m);
  assert.doesNotMatch(wrapperConfiguration("durable"), /fsync/);
  assert.equal(includeLine, "\ninclude 'portable-postgres.conf'\n");
});

test("reads the process ID and the status of postmaster.pid", () => {
  const text = "29\n/tmp/data\n1796499579\n45432\n\n127.0.0.1\n112137172         4\nready   \n";
  assert.deepEqual(parsePostmasterStatus(text), { pid: 29, status: "ready" });
  assert.deepEqual(parsePostmasterStatus(text.replace("ready   ", "starting")), {
    pid: 29,
    status: "starting",
  });
  // The server writes the file in steps; an incomplete one has no status yet.
  assert.equal(parsePostmasterStatus("29\n/tmp/data\n"), undefined);
  assert.equal(parsePostmasterStatus(""), undefined);
});
