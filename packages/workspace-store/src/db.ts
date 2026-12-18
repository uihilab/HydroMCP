// PostgreSQL connection pool. Metadata (artifacts/sessions) and the provenance
// log live here. A single pool is shared across the store.

import pg from "pg";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const { Pool } = pg;
export type Pool = pg.Pool;

export const DEFAULT_DATABASE_URL = "postgres://postgres:postgres@localhost:5432/hydromcp";

export function createPool(connectionString?: string): Pool {
  return new Pool({
    connectionString: connectionString ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
  });
}

/** Postgres errors that end a statement through no fault of its own: a deadlock
 *  (40P01), a serialization failure (40001) and a lock not granted in time (55P03).
 *  Postgres rolls the statement's transaction back, so running it again is safe. */
const TRANSIENT_CODES = new Set(["40P01", "40001", "55P03"]);

export function isTransientDbError(e: unknown): boolean {
  return TRANSIENT_CODES.has((e as { code?: string } | null)?.code ?? "");
}

export interface RetryOptions {
  /** Attempts in all, the first included (default 5). */
  tries?: number;
  /** Wait before the second attempt, doubled for each one after it (default 200 ms). */
  baseMs?: number;
  /** Called before each new attempt, with the error that ended the last one. */
  onRetry?: (e: unknown, attempt: number) => void;
}

/**
 * Run `fn`, and run it again after a transient Postgres error (isTransientDbError), up to
 * `tries` attempts in all. The waits double from `baseMs`, each with up to half of it again
 * at random, so that two processes that deadlocked try again at different moments. Any other
 * error, and a transient one on the last attempt, is thrown. `fn` must be safe to run again,
 * which a single statement or a transaction rolled back by Postgres is.
 */
export async function retryTransient<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const tries = opts.tries ?? 5;
  const baseMs = opts.baseMs ?? 200;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= tries || !isTransientDbError(e)) throw e;
      opts.onRetry?.(e, attempt);
      const wait = baseMs * 2 ** (attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, wait + Math.random() * wait * 0.5));
    }
  }
}

/**
 * Advisory-lock key guarding all schema DDL. Any constant works; this one is
 * arbitrary and only has to be the same in every process touching this database.
 */
const DDL_LOCK_KEY = 4991001001;

/**
 * Run an idempotent DDL script under a session-wide advisory lock.
 *
 * Applying the schema concurrently deadlocks: each connection takes a SHARE lock
 * on a table at `CREATE INDEX IF NOT EXISTS`, then tries to upgrade to ACCESS
 * EXCLUSIVE at the next `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, and two of
 * them block each other holding the lock the other needs to release. Ordering the
 * statements doesn't help — the upgrade is the problem. Every process that starts
 * calls this (an MCP client spawns a server per connection, and the test runner
 * runs one process per file), so the lock serializes them: the first applies the
 * schema, the rest wait and then find the work already done.
 */
export async function applyDdl(pool: Pool, sql: string): Promise<void> {
  // The lock only orders migrations among themselves. `ALTER TABLE ... ADD COLUMN IF NOT
  // EXISTS` still takes an ACCESS EXCLUSIVE lock when the column is already there, and that
  // can deadlock against another process's inserts (seen with the test files running in
  // parallel). So a script already applied, recorded by its hash, is not run again.
  const hash = createHash("sha256").update(sql).digest("hex");
  if (await applied(pool, hash)) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Released on COMMIT/ROLLBACK, so a crashed migration can't wedge the others.
    await client.query("SELECT pg_advisory_xact_lock($1)", [DDL_LOCK_KEY]);
    await client.query(sql);
    await client.query("CREATE TABLE IF NOT EXISTS schema_applied (hash text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    await client.query("INSERT INTO schema_applied (hash) VALUES ($1) ON CONFLICT DO NOTHING", [hash]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Whether a DDL script with this hash has already been applied (no table yet: no). */
async function applied(pool: Pool, hash: string): Promise<boolean> {
  const r = await pool.query(
    "SELECT to_regclass('schema_applied') IS NOT NULL AS has_table"
  );
  if (!r.rows[0]?.has_table) return false;
  const hit = await pool.query("SELECT 1 FROM schema_applied WHERE hash = $1", [hash]);
  return (hit.rowCount ?? 0) > 0;
}

/** Apply src/schema.sql. Idempotent — safe to run on every startup. */
export async function migrate(pool: Pool): Promise<void> {
  const schemaPath = fileURLToPath(new URL("./schema.sql", import.meta.url));
  const sql = await readFile(schemaPath, "utf8");
  await applyDdl(pool, sql);
}
