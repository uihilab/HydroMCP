// retryTransient (db.ts): a statement ended by a deadlock or another transient lock error runs
// again, and any other error is thrown at once. The deadlock here is a real one, made by two
// connections taking two tables' locks in opposite orders.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createPool, retryTransient, isTransientDbError, type Pool } from "../src/index.ts";

let pool: Pool;
const A = `retry_test_a_${process.pid}`;
const B = `retry_test_b_${process.pid}`;

before(async () => {
  pool = createPool();
  await pool.query(`CREATE TABLE ${A} (n int)`);
  await pool.query(`CREATE TABLE ${B} (n int)`);
});

after(async () => {
  await pool.query(`DROP TABLE IF EXISTS ${A}, ${B}`);
  await pool.end();
});

const pgError = (code: string) => Object.assign(new Error(`pg ${code}`), { code });

test("a deadlock, a serialization failure and a lock timeout are transient; other errors are not", () => {
  for (const code of ["40P01", "40001", "55P03"]) assert.equal(isTransientDbError(pgError(code)), true, code);
  for (const e of [pgError("23505"), pgError("42P01"), new Error("plain"), null, undefined, "40P01"]) assert.equal(isTransientDbError(e), false, String(e));
});

test("a step ended by a transient error runs again until it succeeds", async () => {
  let calls = 0;
  const retries: number[] = [];
  const value = await retryTransient(
    async () => {
      if (++calls < 3) throw pgError("40P01");
      return "done";
    },
    { baseMs: 5, onRetry: (_e, attempt) => retries.push(attempt) }
  );
  assert.deepEqual([value, calls, retries], ["done", 3, [1, 2]]);
});

test("any other error is thrown at once, without a second attempt", async () => {
  let calls = 0;
  await assert.rejects(
    retryTransient(async () => {
      calls++;
      throw pgError("23505");
    }, { baseMs: 5 }),
    /pg 23505/
  );
  assert.equal(calls, 1);
});

test("a transient error on the last attempt is thrown", async () => {
  let calls = 0;
  await assert.rejects(
    retryTransient(async () => {
      calls++;
      throw pgError("40001");
    }, { tries: 3, baseMs: 5 }),
    /pg 40001/
  );
  assert.equal(calls, 3);
});

test("two transactions that deadlock both complete when each is retried", async () => {
  // Each takes one table's lock, waits until the other has its own, then asks for the other's:
  // Postgres ends one of them with 40P01, and the retry runs it again once the other is done.
  let held = 0;
  const bothHeld = async () => {
    held++;
    while (held < 2) await new Promise((r) => setTimeout(r, 10));
  };
  let deadlocks = 0;
  const transaction = (first: string, second: string) =>
    retryTransient(
      async () => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(`LOCK TABLE ${first} IN ACCESS EXCLUSIVE MODE`);
          await bothHeld();
          await client.query(`LOCK TABLE ${second} IN ACCESS EXCLUSIVE MODE`);
          await client.query(`INSERT INTO ${second} VALUES (1)`);
          await client.query("COMMIT");
        } catch (e) {
          await client.query("ROLLBACK").catch(() => {});
          throw e;
        } finally {
          client.release();
        }
      },
      { baseMs: 20, onRetry: (e) => (assert.equal((e as { code: string }).code, "40P01"), deadlocks++) }
    );
  await Promise.all([transaction(A, B), transaction(B, A)]);
  assert.equal(deadlocks, 1, "exactly one of the two was ended as a deadlock");
  const rows = await pool.query(`SELECT (SELECT count(*) FROM ${A})::int AS a, (SELECT count(*) FROM ${B})::int AS b`);
  assert.deepEqual(rows.rows[0], { a: 1, b: 1 });
});
