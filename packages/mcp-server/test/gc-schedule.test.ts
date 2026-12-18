// Scheduled cleanup (scripts/gc-schedule.ts, started by containers/start.sh): gc --apply once a
// day, or every hour when HYDRO_GC_IDLE_DAYS is under one day, the first run one interval after
// the start; 0, a negative value or a non-number turns it off. The loop itself is run here with a
// short interval, so its runs come within the test; the script is run as the container runs it,
// for its settings.
//
// gc deletes job records and blob folders across its whole database, so these tests give it a
// database of their own, beside the test database and dropped at the end (own-test-db.ts), and
// the other test files running in parallel keep theirs.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkspaceStore } from "@hydromcp/workspace-store";
import { idleDaysOf, intervalFor, runSchedule } from "../scripts/gc-schedule.ts";
import { createOwnTestDatabase, type OwnTestDatabase } from "../../workspace-store/scripts/own-test-db.ts";

const SCHEDULE = fileURLToPath(new URL("../scripts/gc-schedule.ts", import.meta.url));
const GC = fileURLToPath(new URL("../scripts/gc.ts", import.meta.url));
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

let store: WorkspaceStore;
let blobRoot: string;
let gcEnv: Record<string, string>;
let db: OwnTestDatabase;

before(async () => {
  db = await createOwnTestDatabase("gc");
  blobRoot = await mkdtemp(join(tmpdir(), "gc-schedule-"));
  store = new WorkspaceStore({ connectionString: db.url, blobRoot });
  await store.init();
  // What gc reads, in this process too: runSchedule's gc runs inherit it.
  gcEnv = { DATABASE_URL: db.url, HYDRO_BLOB_ROOT: blobRoot, HYDRO_ENV_FILE: join(blobRoot, "no-such.env") };
  Object.assign(process.env, gcEnv);
});

after(async () => {
  await store?.close();
  await rm(blobRoot, { recursive: true, force: true });
  await db?.drop();
});

/** A session with one stored blob, its activity moved `daysAgo` days (a fraction allowed) into the past. */
async function sessionWithBlob(daysAgo: number): Promise<string> {
  const id = await store.createSession();
  await store.put(id, Array.from({ length: 500 }, (_, i) => ({ i, value: i * 1.5 })), { kind: "table", forceHandle: true });
  await store.pool.query(`UPDATE session SET created_at = now() - $2 * interval '1 day' WHERE session_id = $1`, [id, daysAgo]);
  await store.pool.query(`UPDATE artifact SET created_at = now() - $2 * interval '1 day' WHERE session_id = $1`, [id, daysAgo]);
  return id;
}

const sessionExists = async (id: string): Promise<boolean> =>
  ((await store.pool.query("SELECT 1 FROM session WHERE session_id = $1", [id])).rowCount ?? 0) > 0;

async function waitUntilGone(id: string, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (await sessionExists(id)) {
    if (Date.now() > until) throw new Error(`session ${id} was still there after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** A script run on this test's database and blob folder, with its output collected. */
function start(script: string, args: string[], env: Record<string, string | undefined>): { child: ChildProcess; output: () => string; exited: Promise<number | null> } {
  let out = "";
  const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, ...gcEnv, HYDRO_GC_IDLE_DAYS: undefined, ...env } });
  child.stdout!.on("data", (d) => (out += d));
  child.stderr!.on("data", (d) => (out += d));
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  return { child, output: () => out, exited };
}

async function exitWithin(run: ReturnType<typeof start>, ms: number): Promise<number | null | "still running"> {
  const code = await Promise.race([run.exited, new Promise<"still running">((r) => setTimeout(() => r("still running"), ms))]);
  if (code === "still running") run.child.kill();
  return code;
}

// ── the rule: a day between runs, an hour under a one-day cutoff, off at 0 or below ──────────

test("the cutoff sets the interval: a day from one day up, an hour under one day, off at 0 or below", () => {
  assert.equal(intervalFor(30), DAY_MS);
  assert.equal(intervalFor(1), DAY_MS);
  assert.equal(intervalFor(0.5), HOUR_MS);
  assert.equal(intervalFor(0.01), HOUR_MS);
  assert.equal(intervalFor(0), 0);
  assert.equal(intervalFor(-2), 0);
  assert.equal(intervalFor(NaN), 0);
});

test("the setting is read as a number of days, 30 when unset", () => {
  assert.equal(idleDaysOf(undefined), 30);
  assert.equal(idleDaysOf(""), 30);
  assert.equal(idleDaysOf(" 7 "), 7);
  assert.equal(idleDaysOf("0.5"), 0.5);
  assert.ok(Number.isNaN(idleDaysOf("abc")));
});

// ── the loop, with a short interval ─────────────────────────────────────────────────────────

test("the schedule waits one interval, then deletes idle sessions and their blobs at each run", async () => {
  const idle = await sessionWithBlob(40);
  const active = await sessionWithBlob(2);
  assert.ok(existsSync(join(blobRoot, idle)), "the idle session has a blob folder");

  const stop = new AbortController();
  const started = Date.now();
  const running = runSchedule(30, 3000, stop.signal);
  try {
    // Nothing runs at start: a second in, the idle session is still there.
    await new Promise((r) => setTimeout(r, 1000));
    assert.ok(await sessionExists(idle), "gc does not run when the schedule starts");

    await waitUntilGone(idle);
    assert.ok(Date.now() - started >= 3000, "the first run comes one interval after the start");
    assert.ok(!existsSync(join(blobRoot, idle)), "the idle session's blobs are deleted with it");

    // A session that passes the cutoff after the first run is deleted by the next one.
    const later = await sessionWithBlob(35);
    await waitUntilGone(later);
    assert.ok(!existsSync(join(blobRoot, later)), "the later session's blobs are deleted too");

    assert.ok(await sessionExists(active), "a session active within the cutoff stays");
    assert.ok(existsSync(join(blobRoot, active)), "and so do its blobs");
  } finally {
    stop.abort();
    await running;
  }
});

test("a cutoff under one day deletes by the hour: a day-old session goes, a two-hour-old one stays", async () => {
  const dayOld = await sessionWithBlob(1);
  const recent = await sessionWithBlob(2 / 24);
  const stop = new AbortController();
  const running = runSchedule(0.5, 1500, stop.signal);
  try {
    await waitUntilGone(dayOld);
    assert.ok(await sessionExists(recent), "a session idle for less than half a day stays");
  } finally {
    stop.abort();
    await running;
  }
});

// ── the script, as containers/start.sh runs it ──────────────────────────────────────────────

for (const value of ["0", "-3", "abc"]) {
  test(`HYDRO_GC_IDLE_DAYS=${value} turns scheduled cleanup off`, async () => {
    const old = await sessionWithBlob(40);
    const run = start(SCHEDULE, [], { HYDRO_GC_IDLE_DAYS: value });
    assert.equal(await exitWithin(run, 15_000), 0, run.output());
    assert.match(run.output(), /scheduled cleanup is off/);
    assert.ok(await sessionExists(old), "an idle session stays when cleanup is off");
  });
}

/** Waits until the script has started its schedule, then a few seconds more. */
async function settle(run: ReturnType<typeof start>): Promise<void> {
  const until = Date.now() + 15_000;
  while (!/scheduled cleanup|removing sessions/.test(run.output())) {
    if (Date.now() > until) throw new Error(`the script printed nothing:\n${run.output()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 3000));
}

test("left unset, the script schedules gc every day with a 30-day cutoff, and runs nothing at start", async () => {
  const idle = await sessionWithBlob(40);
  const run = start(SCHEDULE, [], {});
  try {
    await settle(run);
    assert.match(run.output(), /idle for 30 days, with their blobs, every day \(first run in one day\)/);
    assert.ok(await sessionExists(idle), "an idle session stays until the first daily run");
    assert.doesNotMatch(run.output(), /Deleted/);
  } finally {
    run.child.kill();
    await run.exited;
  }
});

test("a cutoff under one day makes the script run every hour, and nothing at start", async () => {
  const dayOld = await sessionWithBlob(1);
  const run = start(SCHEDULE, [], { HYDRO_GC_IDLE_DAYS: "0.5" });
  try {
    await settle(run);
    assert.match(run.output(), /idle for 0\.5 days, with their blobs, every hour \(first run in one hour\)/);
    assert.ok(await sessionExists(dayOld), "an idle session stays until the first hourly run");
  } finally {
    run.child.kill();
    await run.exited;
  }
});

test("gc takes a fractional cutoff and refuses one of 0", async () => {
  const preview = start(GC, ["--idle-days", "0.5"], {});
  assert.equal(await exitWithin(preview, 30_000), 0, preview.output());
  assert.match(preview.output(), /\(0\.5 days\)/);

  const zero = start(GC, ["--idle-days", "0"], {});
  assert.notEqual(await exitWithin(zero, 30_000), 0);
  assert.match(zero.output(), /--idle-days must be a number of days above 0/);
});
