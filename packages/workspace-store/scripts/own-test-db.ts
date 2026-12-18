// A database of one test file's own, for a test that writes rows other test files read (the
// datasource catalog, its vocabulary). The test files run in parallel processes against the
// shared test database (use-test-db.ts), whose catalog is seeded once per run; a file that
// reseeds the catalog or changes its rows there can make a search in another file find it
// half-replaced.
// Such a file creates its own database in before(), beside the shared one, and drops it in
// after(), so its writes reach no other file.
//
//   const db = await createOwnTestDatabase("catalog");   // hydromcp_test_catalog_<pid>
//   new ServerContext({ connectionString: db.url }) …
//   await db.drop();                                      // after every pool on it is closed

import pg from "pg";
import { DEFAULT_DATABASE_URL } from "../src/db.ts";

export interface OwnTestDatabase {
  /** Its connection string. */
  url: string;
  /** Drops it, closing any connection still open to it. */
  drop(): Promise<void>;
}

async function onServer(url: URL, sql: string): Promise<void> {
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

export async function createOwnTestDatabase(label: string): Promise<OwnTestDatabase> {
  const shared = new URL(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
  const name = `${decodeURIComponent(shared.pathname.slice(1)) || "hydromcp_test"}_${label}_${process.pid}`.toLowerCase();
  // Postgres identifiers are at most 63 bytes, and this one is quoted into SQL.
  if (!/^[a-z_][a-z0-9_]*$/.test(name) || name.length > 63) throw new Error(`test database name '${name}' is not a plain identifier of at most 63 characters`);
  const url = new URL(shared);
  url.pathname = `/${name}`;
  // One left by a run killed before its after() (the same pid, reused) is replaced.
  await onServer(url, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await onServer(url, `CREATE DATABASE "${name}"`);
  return {
    url: url.toString(),
    drop: () => onServer(url, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`),
  };
}
