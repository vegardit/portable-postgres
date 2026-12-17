import pg from "pg";
import { startPostgres } from "@vegardit/portable-postgres";

await using server = await startPostgres({ installation: process.env.INSTALLATION });
const client = new pg.Client(server.connectionConfig());
await client.connect();
console.log((await client.query("select version()")).rows[0]);
await client.end();
// The server stops and its directory is deleted when the scope ends.
