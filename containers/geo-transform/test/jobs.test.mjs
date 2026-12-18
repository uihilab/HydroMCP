// Jobs (src/jobs.mjs): an op run past the call that started it, asked after, and
// stopped. Runs the real server.mjs with a stand-in for Python that trains nothing: it takes an
// epoch every 0.3 s, writes progress.json as nn.py does, reads the cancel file between epochs,
// and leaves a result of the shape nn.py's. The network's own runs are in nn.test.mjs.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const PORT = 19_000 + Math.floor(Math.random() * 1_000);
const BASE = `http://127.0.0.1:${PORT}`;

let dir;
let child;

// The stand-in: epochs from job.json, one every 0.3 s, as long as no cancel file is there.
const STAND_IN = `#!/bin/sh
d="$2"
n=$(sed -n 's/.*"epochs":\\([0-9]*\\).*/\\1/p' "$d/job.json")
e=0
stopped=null
while [ $e -lt $n ]; do
  if [ -f "$d/cancel" ]; then stopped='"cancelled"'; break; fi
  sleep 0.3
  e=$((e+1))
  echo "{\\"phase\\":\\"training\\",\\"epochsDone\\":$e,\\"epochs\\":$n,\\"epoch\\":$((e+1)),\\"batch\\":0,\\"batches\\":3,\\"loss\\":[],\\"validationLoss\\":[],\\"trainingSeconds\\":$e,\\"seconds\\":$e}" > "$d/p.tmp"
  mv "$d/p.tmp" "$d/progress.json"
done
if [ $e -eq 0 ]; then echo '{"error": "the run was stopped before one batch was trained, and there is no model to keep"}' > "$d/result.json"; exit 0; fi
printf '\\0\\0\\0\\0' > "$d/weights.f32"
echo "{\\"device\\":\\"cpu\\",\\"deviceWhy\\":\\"\\",\\"threads\\":1,\\"torch\\":\\"stand-in\\",\\"epochs\\":$e,\\"epochBatches\\":null,\\"keptEpoch\\":$e,\\"stopped\\":$stopped,\\"seconds\\":1,\\"samples\\":{\\"training\\":90,\\"validation\\":20,\\"withGaps\\":0,\\"first\\":4,\\"lastTraining\\":93,\\"last\\":113},\\"history\\":{\\"loss\\":[1],\\"validationLoss\\":[1]},\\"scaling\\":{\\"inputs\\":[{\\"mean\\":0,\\"std\\":1,\\"min\\":0,\\"max\\":1}],\\"target\\":{\\"mean\\":0,\\"std\\":1,\\"min\\":0,\\"max\\":1,\\"transform\\":\\"none\\"}},\\"constantInputs\\":[],\\"constantValues\\":[],\\"weights\\":{\\"layout\\":[{\\"name\\":\\"head.bias\\",\\"shape\\":[1]}],\\"count\\":1},\\"scores\\":{\\"training\\":{\\"nse\\":0.9,\\"rmse\\":1,\\"bias\\":0,\\"n\\":90}}}" > "$d/result.json"
`;

const series = {
  start: "2010-01-01T00:00:00Z",
  step: 86400,
  inputs: { rain: Array.from({ length: 120 }, (_, i) => i % 7) },
  target: Array.from({ length: 120 }, (_, i) => (i % 7) * 2),
  targetName: "flow",
};
const settings = (epochs) => ({
  kind: "lstm", hidden: 4, layers: 1, dropout: 0, lookback: 5, epochs, batchSize: 16, learningRate: 0.01, gradientClip: 1,
  validationFraction: 0.2, seed: 1, weightDecay: 0, device: "cpu", targetTransform: "none",
});

const post = async (path, body) => {
  const r = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const get = async (path) => {
  const r = await fetch(BASE + path);
  return { status: r.status, body: await r.json() };
};
const start = async (epochs) => {
  const r = await post("/op", { op: "model.nnTrain", params: { series, settings: settings(epochs) }, background: true });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return r.body.job;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Asks after a job until `ok` holds of it, or fails after `ms`. */
async function until(id, ok, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const { body } = await get(`/job/${id}`);
    if (ok(body)) return body;
    if (Date.now() > end) throw new Error(`job ${id} never got there: ${JSON.stringify(body)}`);
    await sleep(100);
  }
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "geo-jobs-"));
  await writeFile(join(dir, "BUILD"), "cpu 0\n");
  await writeFile(join(dir, "python"), STAND_IN);
  await chmod(join(dir, "python"), 0o755);
  child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(PORT), HYDRO_BLOB_ROOT: dir, HYDRO_TORCH_DIR: dir, HYDRO_PYTHON: join(dir, "python"), HYDRO_GEO_WORKERS: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`server exited early (${code})`)));
    child.stdout.on("data", (d) => { if (String(d).includes("listening")) resolve(); });
  });
});

after(async () => {
  child?.kill();
  await rm(dir, { recursive: true, force: true });
});

test("a run in the background replies at once with its job, reports each epoch, and gives the op's reply when done", async () => {
  const began = Date.now();
  const id = await start(5);
  assert.ok(Date.now() - began < 1000, "the reply does not wait for the run");
  assert.match(id, /^[0-9a-f-]{36}$/);

  const midway = await until(id, (v) => v.state === "running" && v.progress?.epochsDone >= 2);
  assert.equal(midway.op, "model.nnTrain");
  assert.equal(midway.progress.epochs, 5);
  assert.equal((await get(`/job/${id}/result`)).status, 409, "no result while it runs");

  const done = await until(id, (v) => v.state === "done");
  assert.equal(done.progress, undefined);
  const result = await get(`/job/${id}/result`);
  assert.equal(result.status, 200);
  assert.equal(result.body.summary.run.epochs, 5);
  assert.equal(result.body.summary.run.stopped, null);
  assert.equal(result.body.summary.run.timeLimitS, null, "a job has no call's time limit");
  assert.equal(result.body.summary.model.format, "hydromcp-nn/1");
});

test("a cancelled run stops between epochs and its reply keeps the model it has, saying so", async () => {
  const id = await start(100);
  await until(id, (v) => v.progress?.epochsDone >= 2);
  const asked = await post(`/job/${id}/cancel`);
  assert.equal(asked.status, 200);
  assert.equal(asked.body.cancelling, true);
  const done = await until(id, (v) => v.state === "done");
  assert.ok(done.seconds < 10);
  const { run } = (await get(`/job/${id}/result`)).body.summary;
  assert.equal(run.stopped, "cancelled");
  assert.ok(run.epochs >= 2 && run.epochs < 100);
});

test("a run waiting its turn behind another says how many are ahead, and a cancel drops it unstarted", async () => {
  const first = await start(100);
  await until(first, (v) => v.state === "running");
  const second = await start(5);
  const waiting = await until(second, (v) => v.state === "waiting" && v.ahead !== undefined);
  assert.equal(waiting.ahead, 1);
  const dropped = await post(`/job/${second}/cancel`);
  assert.equal(dropped.status, 200);
  const cancelled = await until(second, (v) => v.state === "cancelled", 3000);
  assert.match(cancelled.error, /before the run's turn came; it was not started/);
  await post(`/job/${first}/cancel`);
  await until(first, (v) => v.state === "done");
});

test("a job's time is kept by its size, and the next job of the op is given an estimate from it", async () => {
  // The rates of earlier tests' runs are in this service's blob folder too: this one reads its own.
  const first = await start(4);
  const ran = await until(first, (v) => v.state === "done");
  assert.ok(ran.ranSeconds > 0);
  // Twice the epochs: about twice the time, from the runs measured so far.
  const second = await start(8);
  const seen = await until(second, (v) => v.estimate !== undefined, 5000);
  assert.ok(seen.estimate.runs >= 1);
  assert.ok(seen.estimate.seconds >= 1.5 * ran.ranSeconds * 0.5, `an estimate in proportion to the size: ${JSON.stringify(seen.estimate)}`);
  await post(`/job/${second}/cancel`);
  await until(second, (v) => v.state !== "running" && v.state !== "waiting");
  const kept = JSON.parse(await readFile(join(dir, "_jobs", "rates.json"), "utf8"));
  assert.equal(kept["model.nnTrain"].unit, "window-epochs");
  assert.ok(kept["model.nnTrain"].rates.length >= 1 && kept["model.nnTrain"].rates.length <= 5);
});

test("a run that refuses its input is a failed job with the op's words", async () => {
  const r = await post("/op", { op: "model.nnTrain", params: { series, settings: { ...settings(5), hidden: 0 } }, background: true });
  assert.equal(r.status, 202);
  const failed = await until(r.body.job, (v) => v.state === "failed", 3000);
  assert.match(failed.error, /settings\.hidden is 0, and it must be 1 or more/);
  const result = await get(`/job/${r.body.job}/result`);
  assert.equal(result.status, 400);
  assert.match(result.body.error.message, /settings\.hidden/);
});

test("only the ops that may run as jobs do; a job not known is said to be so", async () => {
  const r = await post("/op", { op: "raster.slope", params: {}, inputRefs: {}, background: true });
  assert.equal(r.status, 400);
  assert.match(r.body.error.message, /raster\.slope does not run as a job/);
  const id = "00000000-0000-0000-0000-000000000000";
  assert.equal((await get(`/job/${id}`)).status, 404);
  assert.equal((await get(`/job/${id}/result`)).status, 404);
  assert.equal((await post(`/job/${id}/cancel`)).status, 404);
});

// ── a geo op as a job, in the worker pool ─────────────────────────────────────────────────

/** A second service with two workers, so that one may hold a job (pool.mjs: half the workers),
 *  and the service's test ops, among them test.steps, a job's op that takes its steps slowly. */
async function poolService() {
  const port = 20_000 + Math.floor(Math.random() * 1_000);
  const blobs = await mkdtemp(join(tmpdir(), "geo-pool-jobs-"));
  const proc = spawn(process.execPath, [SERVER], { env: { ...process.env, PORT: String(port), HYDRO_BLOB_ROOT: blobs, HYDRO_GEO_WORKERS: "2", HYDRO_GEO_TEST_OPS: "1" }, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve, reject) => {
    proc.once("exit", (code) => reject(new Error(`server exited early (${code})`)));
    proc.stdout.on("data", (d) => { if (String(d).includes("listening")) resolve(); });
  });
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  return { call, close: async () => { proc.kill(); await rm(blobs, { recursive: true, force: true }); } };
}

test("a geo op runs as a job in the pool: its progress as it goes, one job a worker of two, the quick calls still served, and a cancel ends it", async () => {
  const svc = await poolService();
  try {
    const steps = (n, ms) => ({ op: "test.steps", params: { n, ms }, background: true });
    const watch = async (job, ok, ms = 30_000) => {
      const end = Date.now() + ms;
      for (;;) {
        const { body } = await svc.call("GET", `/job/${job}`);
        if (ok(body)) return body;
        if (Date.now() > end) throw new Error(`job ${job} never got there: ${JSON.stringify(body)}`);
        await sleep(100);
      }
    };
    const first = await svc.call("POST", "/op", steps(200, 100));
    assert.equal(first.status, 202, JSON.stringify(first.body));
    const id = first.body.job;
    const going = await watch(id, (v) => v.state === "running" && v.progress?.done >= 3);
    assert.deepEqual([going.progress.total, going.progress.unit], [200, "steps"]);
    assert.ok(going.progress.seconds > 0.2, "with the seconds it has run");
    // The second job waits for the first: one of the two workers may hold a job.
    const second = (await svc.call("POST", "/op", steps(3, 10))).body.job;
    await sleep(500);
    assert.equal((await svc.call("GET", `/job/${second}`)).body.state, "waiting");
    // An ordinary op is still served, by the other worker, and has its time limit as before.
    const quick = await svc.call("POST", "/op", { op: "test.spin", params: { ms: 10 } });
    assert.equal(quick.status, 200, JSON.stringify(quick.body));
    // Stopped by the user: its worker is ended, and the waiting job takes the place.
    await svc.call("POST", `/job/${id}/cancel`);
    const stopped = await watch(id, (v) => v.state === "cancelled", 10_000);
    assert.match(stopped.error, /test\.steps was stopped by the user before it finished, and gave nothing/);
    await watch(second, (v) => v.state === "done");
    assert.equal((await svc.call("GET", `/job/${second}/result`)).body.summary.steps, 3);
    // A job stopped before its turn is dropped unstarted.
    const long = (await svc.call("POST", "/op", steps(200, 100))).body.job;
    await watch(long, (v) => v.state === "running");
    const unstarted = (await svc.call("POST", "/op", steps(3, 10))).body.job;
    await svc.call("POST", `/job/${unstarted}/cancel`);
    assert.match((await watch(unstarted, (v) => v.state === "cancelled", 5_000)).error, /stopped by the user before it started/);
    await svc.call("POST", `/job/${long}/cancel`);
  } finally {
    await svc.close();
  }
});

test("GDAL's progress marks reach a job as per cent as GDAL writes them", async () => {
  const blobs = await mkdtemp(join(tmpdir(), "geo-gdal-progress-"));
  process.env.HYDRO_BLOB_ROOT = blobs;
  try {
    const features = Array.from({ length: 500 }, (_, i) => ({ type: "Feature", properties: { v: i % 97 }, geometry: { type: "Point", coordinates: [(i * 7919) % 1000 / 10, (i * 104729) % 1000 / 10] } }));
    await writeFile(join(blobs, "points.geojson"), JSON.stringify({ type: "FeatureCollection", features }));
    const { runOp } = await import("../src/run-op.mjs");
    const seen = [];
    const reply = await runOp({ op: "gdal.vector.grid.invdist", params: { zfield: "v", size: [200, 200] }, inputRefs: { data: "points.geojson" } }, undefined, { progress: (p) => seen.push(p) });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    // As they come: marks that arrive together are reported as the latest of them.
    const done = seen.map((p) => p.done);
    assert.ok(done.length >= 1 && done.every((d, i) => d <= 100 && (i === 0 || d > done[i - 1])), `rising to 100: ${done}`);
    assert.equal(done.at(-1), 100);
    assert.deepEqual([seen[0].total, seen[0].unit], [100, "%"]);
  } finally {
    await rm(blobs, { recursive: true, force: true });
  }
});
