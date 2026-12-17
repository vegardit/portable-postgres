import { startPostgres } from "@vegardit/portable-postgres";

/** Starts a server, stops it, and returns its address. */
export async function startAndStop() {
  await using server = await startPostgres({ supervise: true });
  return server.connectionString;
}
