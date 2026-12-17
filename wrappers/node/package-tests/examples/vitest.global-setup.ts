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
