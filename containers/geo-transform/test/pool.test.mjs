// The op workers (src/pool.mjs): an op runs in a process of its own, so a long one
// holds up no other call, and is ended when it runs past its time or its caller goes. Run
// against the real server with two workers, short limits, and the two test ops of run-op.mjs:
// test.spin keeps its thread busy for a time, as a long fill or buffer does, and test.exit ends
// its process, as running out of memory does.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const PORT = 19_000 + Math.floor(Math.random() * 1_000);
const BASE = `http://127.0.0.1:${PORT}`;
const TIME_LIMIT = 3000, WAIT_LIMIT = 800;

let blobRoot;
let child;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "geo-pool-"));
  await mkdir(join(blobRoot, "_geo_in"), { recursive: true });
  await writeFile(join(blobRoot, "_geo_in", "rows"), JSON.stringify([{ q: 1 }, { q: 5 }, { q: 9 }]));
  child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env, PORT: String(PORT), HYDRO_BLOB_ROOT: blobRoot, HYDRO_GEO_TEST_OPS: "1",
      HYDRO_GEO_WORKERS: "2", HYDRO_GEO_OP_TIMEOUT_MS: String(TIME_LIMIT), HYDRO_GEO_QUEUE_WAIT_MS: String(WAIT_LIMIT), HYDRO_GEO_WORKER_MAX_RSS_MB: "400",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`server exited early (${code})`)));
    child.stdout.on("data", (d) => { if (String(d).includes("listening")) resolve(); });
  });
  // Both workers loaded, so the times below are the ops' and not a worker's start.
  await Promise.all([spin(1), spin(1)]);
});

after(async () => {
  child?.kill();
  await rm(blobRoot, { recursive: true, force: true });
});

const post = async (body, signal) => {
  const res = await fetch(`${BASE}/op`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  return { status: res.status, body: await res.json() };
};
const spin = (ms, signal) => post({ op: "test.spin", params: { ms } }, signal);
const quick = () => post({ op: "table.filter", params: { column: "q", op: ">", value: 2 }, inputRefs: { data: "_geo_in/rows" } });
const health = async () => (await (await fetch(`${BASE}/health`)).json()).pool;
const timed = async (promise) => { const t = Date.now(); const value = await promise; return { ms: Date.now() - t, value }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Waits until nothing is running or waiting, so one test's ops are not another's. */
const settled = async () => { for (let i = 0; i < 100; i++) { const p = await health(); if (!p.running && !p.waiting) return; await sleep(50); } throw new Error("the pool did not settle"); };

test("a long op holds up its worker and no other call", async () => {
  await settled();
  const long = spin(1500);
  await sleep(100);
  // While it computes: another op runs, and the service answers for itself.
  const other = await timed(quick());
  assert.equal(other.value.status, 200);
  assert.ok(other.ms < 700, `the quick op took ${other.ms} ms beside a 1500 ms one`);
  const pool = await timed(health());
  assert.ok(pool.ms < 300, `/health took ${pool.ms} ms`);
  assert.deepEqual([pool.value.size, pool.value.running], [2, 1]);
  const done = await long;
  assert.equal(done.status, 200);
  assert.equal(done.body.summary.spun, 1500);
});

test("more ops than workers wait their turn, each in one of the two workers", async () => {
  await settled();
  const all = await timed(Promise.all([spin(300), spin(300), spin(300), spin(300)]));
  assert.deepEqual(all.value.map((r) => r.status), [200, 200, 200, 200]);
  assert.equal(new Set(all.value.map((r) => r.body.summary.pid)).size, 2, "two processes ran the four");
  assert.ok(all.ms >= 590 && all.ms < 1500, `four 300 ms ops on two workers took ${all.ms} ms`);
});

test("an op that waits too long for a worker is told the service is busy, and is not run", async () => {
  await settled();
  const busy = [spin(1600), spin(1600)];
  await sleep(100);
  const third = await timed(spin(1));
  assert.equal(third.value.status, 400);
  assert.match(third.value.body.error.message, /The geo service is busy: 2 op\(s\) running and 0 waiting ahead of this one for 1 s\. test\.spin was not run; call it again\./);
  assert.equal(third.value.body.error.kind, "refusal");
  assert.ok(third.ms >= WAIT_LIMIT - 50 && third.ms < WAIT_LIMIT + 500, `told after ${third.ms} ms`);
  assert.deepEqual((await Promise.all(busy)).map((r) => r.status), [200, 200]);
});

test("an op past its time is stopped and says what to do, and the next op runs", async () => {
  await settled();
  const stopped = await timed(spin(60_000));
  assert.equal(stopped.value.status, 400);
  assert.match(stopped.value.body.error.message, /test\.spin was stopped after 3 s without finishing\. Nothing was stored\. Give it less to do: /);
  assert.ok(stopped.ms >= TIME_LIMIT - 50 && stopped.ms < TIME_LIMIT + 1000, `stopped after ${stopped.ms} ms`);
  // Its worker is gone and another takes its place.
  const next = await quick();
  assert.equal(next.status, 200);
});

test("an op whose caller has gone is ended, not left to run on", async () => {
  await settled();
  const gone = new AbortController();
  const abandoned = spin(2500, gone.signal).catch((e) => e.name);
  await sleep(200);
  assert.equal((await health()).running, 1);
  gone.abort();
  assert.equal(await abandoned, "AbortError");
  // Well before the op's own 2.5 s, and the limit's 3 s, nothing is running.
  await sleep(300);
  assert.equal((await health()).running, 0, "the abandoned op is still running");
  assert.equal((await quick()).status, 200);
});

test("an op whose process dies gives an error of its own, and the service goes on", async () => {
  await settled();
  const died = await post({ op: "test.exit", params: {} });
  assert.equal(died.status, 400);
  assert.match(died.body.error.message, /test\.exit ended without an answer \(its process stopped, SIGKILL\), as an op that runs out of memory does/);
  assert.equal(died.body.error.kind, "resources");
  assert.equal((await quick()).status, 200);
  assert.equal((await spin(1)).status, 200);
});

test("a worker left holding a lot of memory by its op is not kept", async () => {
  await settled();
  // 500 MB held, over the 400 MB a kept worker may hold here; its op's reply is not affected.
  const before = (await health()).workers;
  const grown = await post({ op: "test.grow", params: { mb: 500 } });
  assert.equal(grown.status, 200);
  const big = grown.body.summary.pid;
  await sleep(300);
  // The workers of the tests above that were ended are not all replaced yet: one fewer than there were.
  assert.equal((await health()).workers, Math.max(before, 1) - 1, "the grown worker is still there");
  const after = await Promise.all([spin(50), spin(50), spin(50), spin(50)]);
  assert.ok(after.every((r) => r.status === 200 && r.body.summary.pid !== big), "an op ran in the grown worker");
  // One that stays small is kept: the same two processes ran those four.
  assert.equal(new Set(after.map((r) => r.body.summary.pid)).size, 2);
});

test("what to make smaller follows what the op reads", async () => {
  assert.match((await import("../src/pool.mjs")).smaller("gdal.vector.grid.invdist"), /a smaller or coarser grid \(size, resolution, extent\)/);
  const { smaller } = await import("../src/pool.mjs");
  assert.match(smaller("vector.buffer"), /fewer vertices \(gdal\.vector\.simplify\)/);
  assert.match(smaller("gdal.vector.buffer"), /fewer vertices/);
  assert.match(smaller("table.join"), /fewer rows/);
  assert.match(smaller("raster.fillSinks"), /larger cells \(gdal\.raster\.resize\)/);
  assert.match(smaller("gdal.raster.viewshed"), /larger cells/);
});

test("the test ops are not ops of the service", async () => {
  const { ops } = await (await fetch(`${BASE}/ops?all=1`)).json();
  assert.deepEqual(ops.filter((o) => o.id.startsWith("test.")), []);
});
