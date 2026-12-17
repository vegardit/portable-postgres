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
