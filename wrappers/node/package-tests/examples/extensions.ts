import pg from "pg";
import { startPostgres } from "@vegardit/portable-postgres";

await using server = await startPostgres({ preload: ["timescaledb", "pg_cron"] });
const client = new pg.Client(server.connectionConfig());
await client.connect();
for (const name of ["timescaledb", "pg_cron", "vector"]) {
  await client.query(`CREATE EXTENSION ${name}`);
}
const { rows } = await client.query(
  "SELECT extname FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY extname",
);
console.log(rows.map(row => row.extname).join(", "));
await client.end();
