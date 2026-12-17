/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks the line splitting that the server log, error tails and onLog share, and the repeated deletion. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { deletePatiently, LineSplitter, maxLineLength, TextTail } from "../src/util.ts";

function split(chunks: readonly Uint8Array[]): string[] {
  const lines: string[] = [];
  const splitter = new LineSplitter(line => lines.push(line));
  for (const chunk of chunks) splitter.write(chunk);
  splitter.end();
  return lines;
}

test("splits lines across chunks, drops line ends, and decodes characters split between chunks", () => {
  const umlaut = Buffer.from("é");
  assert.deepEqual(
    split([
      Buffer.from("a\r\nb"),
      Buffer.from("c\nd"),
      umlaut.subarray(0, 1),
      umlaut.subarray(1),
      Buffer.from("\n\nlast"),
    ]),
    ["a", "bc", "dé", "", "last"],
  );
});

test("cuts a long line and passes the next one whole", () => {
  // A failed statement that the server logs in full can be one line of many megabytes.
  const chunk = Buffer.from("x".repeat(64 * 1024));
  const [long = "", next] = split([chunk, chunk, Buffer.from("\nnext\n")]);
  assert.ok(long.startsWith("x".repeat(maxLineLength)));
  assert.ok(long.length < maxLineLength + 100, `a line of ${long.length} characters`);
  assert.match(long.slice(maxLineLength), /^ \[cut\]$/);
  assert.equal(next, "next");
});

test("keeps the last characters of a growing text", () => {
  const tail = new TextTail(10);
  assert.equal(tail.toString(), "");
  for (let index = 0; index < 25; index++) tail.append(String(index % 10));
  assert.equal(tail.toString(), "5678901234");
  tail.append("x".repeat(30));
  assert.equal(tail.toString(), "x".repeat(10));
});

test("repeats a deletion only while another program is in its way, and only for a while", async () => {
  let calls = 0;
  const failing = (code: string, times: number) => (): Promise<void> => {
    calls++;
    return calls > times
      ? Promise.resolve()
      : Promise.reject(Object.assign(new Error(code), { code }));
  };
  await deletePatiently([failing("EBUSY", 2)]);
  assert.equal(calls, 3);
  // Without the right to delete something, waiting does not help.
  calls = 0;
  await assert.rejects(deletePatiently([failing("EACCES", 1)]), { code: "EACCES" });
  assert.equal(calls, 1);
  // The first one needs 100 ms of the 150, so the second one gets the rest. With 150 ms of its own, it would run three
  // times.
  calls = 0;
  let later = 0;
  const second = (): Promise<void> => {
    later++;
    return Promise.reject(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));
  };
  await assert.rejects(deletePatiently([failing("EBUSY", 1), second], 150), { code: "EBUSY" });
  assert.equal(calls, 2);
  assert.ok(later <= 2, `The second deletion ran ${later} times.`);
});
