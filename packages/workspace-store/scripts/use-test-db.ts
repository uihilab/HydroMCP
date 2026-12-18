// Preloaded by the test and sweep scripts (`node --import`): points DATABASE_URL at a
// throwaway database beside the real one (hydromcp → hydromcp_test), creating it on
// first use, so a test run never writes sessions, artifacts or catalog rows into the
// store the MCP server uses. HYDRO_TEST_DATABASE_URL picks another database outright.
//
// The .env loader never overrides a variable that is already set, so a script that
// loads the .env afterwards (the sweep) keeps this database.

import pg from "pg";
import { DEFAULT_DATABASE_URL } from "../src/db.ts";

function testUrl(): URL {
  if (process.env.HYDRO_TEST_DATABASE_URL) return new URL(process.env.HYDRO_TEST_DATABASE_URL);
  const url = new URL(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
  const name = url.pathname.replace(/^\//, "") || "hydromcp";
  url.pathname = `/${name.endsWith("_test") ? name : `${name}_test`}`;
  return url;
}

const url = testUrl();
const database = decodeURIComponent(url.pathname.slice(1));
if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(database)) throw new Error(`test database name '${database}' is not a plain identifier`);

// Create it from the server's maintenance database when it doesn't exist yet. Test files
// run in parallel processes, each loading this: a lost CREATE race (42P04, or the unique
// violation on pg_database) just means another process made it first.
const admin = new URL(url);
admin.pathname = "/postgres";
const client = new pg.Client({ connectionString: admin.toString() });
await client.connect();
try {
  const exists = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
  if (!exists.rowCount) {
    await client.query(`CREATE DATABASE "${database}"`).catch((e: { code?: string }) => {
      if (e.code !== "42P04" && e.code !== "23505") throw e;
    });
  }
} finally {
  await client.end();
}

process.env.DATABASE_URL = url.toString();
