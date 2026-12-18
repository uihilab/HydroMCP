// Preloaded by `npm test` and `npm run sweep` (`node --import`): run against the throwaway
// test database (workspace-store/scripts/use-test-db.ts), and make sure it holds the schema
// and a catalog seeded from the current definitions before the file's tests start.
//
// `node --test` loads this in each test file's process, not in the runner (Node 24), and the
// files run in parallel. So the seed is made once per run, under an advisory lock: the first
// file to get here seeds, and records the run in test_catalog_seed; the others wait for the
// lock, find the run recorded, and go on. No file reads the catalog while it is seeded, and
// none seeds it again while others read it. A run is the runner process, the parent of every
// file of the run; a script started without the runner (chart-gallery) is a run of its own.
//
// It then sets HYDRO_TEST_CATALOG_SEEDED, so the harness (sweep/lib/harness.ts) reads that
// catalog as it is instead of seeding it again. A test that changes catalog rows does so in a
// database of its own (workspace-store/scripts/own-test-db.ts).

import "../../workspace-store/scripts/use-test-db.ts";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";

/** Any constant, the same in every process; not the schema's own lock (workspace-store db.ts). */
const SEED_LOCK = 4991001002;
const run = process.env.NODE_TEST_CONTEXT ? `test-run ${process.ppid}` : `process ${process.pid}`;

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await client.query("SELECT pg_advisory_lock($1)", [SEED_LOCK]);
  await client.query(
    "CREATE TABLE IF NOT EXISTS test_catalog_seed (id int PRIMARY KEY, run text NOT NULL, seeded_at timestamptz NOT NULL DEFAULT now())"
  );
  // A run recorded long ago is an earlier run whose runner had the same process id.
  const { rows } = await client.query<{ run: string }>(
    "SELECT run FROM test_catalog_seed WHERE id = 1 AND seeded_at > now() - interval '6 hours'"
  );
  if (rows[0]?.run !== run) {
    const { createPool, migrate } = await import("@hydromcp/workspace-store");
    const pool = createPool(process.env.DATABASE_URL);
    try {
      await migrate(pool);
    } finally {
      await pool.end();
    }
    // In a process of its own: the catalog modules pull in HydroLang, which replaces console
    // output, and loaded in a test file's process it breaks how that process reports its
    // results to the runner.
    execFileSync(process.execPath, [fileURLToPath(new URL("./seed-catalog.ts", import.meta.url))], {
      env: process.env,
      stdio: ["ignore", "ignore", "inherit"],
    });
    await client.query(
      `INSERT INTO test_catalog_seed (id, run) VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET run = excluded.run, seeded_at = now()`,
      [run]
    );
  }
} finally {
  await client.query("SELECT pg_advisory_unlock($1)", [SEED_LOCK]).catch(() => {});
  await client.end();
}
process.env.HYDRO_TEST_CATALOG_SEEDED = "1";
