// Jobs: an op that runs past the call that started it. POST /op with
// `background: true` starts it and replies with the job's id at once; the host then asks where
// it is (GET /job/<id>), takes its reply when it is done (GET /job/<id>/result), or stops it
// (POST /job/<id>/cancel). Only the ops whose description allows it run so (OP_META's
// `background`, and the relay's for GDAL's): those whose size grows with what was asked and that
// a user expects to take a while. A model runs in this process, in its turn; a
// geo op in the worker pool, as a job of the pool (pool.mjs), reporting its progress as it goes.
//
// A job is held in this process's memory and its run's folder: a restart of the service loses
// it, and the host reports it as lost. A job's result is kept until the host has taken it, and
// at most HYDRO_JOB_KEEP_HOURS (24) after it ended if it never does.

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runOp } from "./run-op.mjs";
import { OP_META } from "./ops/meta.mjs";
import { canonicalId } from "./ops/index.mjs";
import { RELAY_BACKGROUND } from "./ops/gdal-relay.mjs";
import { estimate, record, sizeOf } from "./rates.mjs";

const jobs = new Map();

/** How long a result nobody took is kept, and one taken (a second check of the same job). */
const keepMs = () => (Number(process.env.HYDRO_JOB_KEEP_HOURS) || 24) * 3_600_000;
const TAKEN_KEEP_MS = 10 * 60_000;

/** Whether an op may run as a job. */
export const runsInBackground = (op) =>
  OP_META[canonicalId(op)]?.background === true || RELAY_BACKGROUND.has(op) || (process.env.HYDRO_GEO_TEST_OPS === "1" && op === "test.steps");

/** Starts an op as a job and gives its id. Its input is checked as the op runs: a refusal ends the
 *  job at once, as failed, with the op's words. `pool`: the service's workers, where a geo op runs. */
export function startJob(body, pool) {
  sweep();
  const id = randomUUID();
  let leave;
  let stop;
  const job = {
    id,
    op: body.op,
    state: "waiting",
    // Known once the run is in the queue: before, its input is still being checked.
    ahead: null,
    dir: null,
    began: Date.now(),
    ran: null,
    ended: null,
    taken: null,
    reply: null,
    cancelAsked: false,
    // The caller "gone" while the run waits for its turn gives the turn up; once it runs, a
    // cancel is the file the script reads between batches, so it keeps what it has learned.
    gone: new Promise((resolve) => (leave = resolve)),
    cancelled: new Promise((resolve) => (stop = resolve)),
  };
  job.leave = leave;
  job.stop = stop;
  jobs.set(id, job);
  // Its size, and the time it should take from the runs before it on this machine (rates.mjs).
  job.sized = null;
  job.estimate = null;
  void sizeOf(body)
    .then(async (sized) => Object.assign(job, { sized, estimate: await estimate(body.op, sized) }))
    .catch(() => {});
  const running = (dir = null) => Object.assign(job, { dir, state: "running", ran: Date.now() });
  const progress = (p) => (job.progress = p);
  const ended = OP_META[canonicalId(body.op)]?.internal || !pool
    ? runOp(body, job.gone, { waiting: (ahead) => (job.ahead = ahead), started: running, cancelled: job.cancelled, progress })
    : pool.run(body, undefined, { background: true, started: () => running(), progress, cancelled: job.cancelled });
  // A geo op run here, with no pool, starts at once.
  if (!OP_META[canonicalId(body.op)]?.internal && !pool) running();
  ended.then((reply) => {
    job.reply = reply;
    job.ended = Date.now();
    job.dir = null;
    job.state = reply.status === 200 ? "done" : job.cancelAsked ? "cancelled" : "failed";
    // A whole run's time, for the next estimate; not one stopped short.
    const stopped = reply.body?.summary?.run?.stopped;
    if (job.state === "done" && job.ran && !stopped) void record(body.op, job.sized, (job.ended - job.ran) / 1000);
  });
  return id;
}

/** The run's own account of where it is (progress.json, written by the script), or null. */
async function progressOf(job) {
  if (!job.dir) return null;
  try {
    return JSON.parse(await readFile(join(job.dir, "progress.json"), "utf8"));
  } catch {
    return null;
  }
}

/** Where a job is, or null for one this service does not know. */
export async function jobView(id) {
  const job = jobs.get(id);
  if (!job) return null;
  const now = job.ended ?? Date.now();
  const view = { job: id, op: job.op, state: job.state, seconds: Math.round((now - job.began) / 100) / 10 };
  // From the runs before it on this machine: the time the run should take, and how long it has run.
  if (job.estimate) view.estimate = job.estimate;
  if (job.ran) view.ranSeconds = Math.round(((job.ended ?? Date.now()) - job.ran) / 100) / 10;
  if (job.state === "waiting" && job.ahead !== null) view.ahead = job.ahead;
  if (job.state === "running") {
    // A geo op's progress as its worker reported it, with the seconds it has run; a model's from its folder.
    view.progress = job.progress ? { ...job.progress, seconds: Math.round((Date.now() - job.ran) / 100) / 10 } : await progressOf(job);
    if (job.cancelAsked) view.cancelling = true;
  }
  if ((job.state === "failed" || job.state === "cancelled") && job.reply) view.error = job.reply.body?.error?.message ?? null;
  return view;
}

/** A job's reply, as POST /op would have given it, once it has ended; null while it runs or
 *  for a job not known. */
export function jobResult(id) {
  const job = jobs.get(id);
  if (!job || !job.reply) return null;
  job.taken ??= Date.now();
  return job.reply;
}

/** Asks a job to stop: one waiting for its turn is dropped, one running stops after the batch it
 *  is in with the best weights it has. One that has ended is left as it is. */
export async function cancelJob(id) {
  const job = jobs.get(id);
  if (!job) return null;
  if (job.state === "waiting" || job.state === "running") {
    job.cancelAsked = true;
    // A model waiting its turn gives it up; a running one reads its cancel; a geo op is ended.
    if (job.state === "waiting") job.leave();
    job.stop();
  }
  return jobView(id);
}

/** Drops the jobs whose result was taken a while ago, or never taken in the time kept. */
function sweep(now = Date.now()) {
  for (const [id, job] of jobs) {
    if (!job.ended) continue;
    if ((job.taken && now - job.taken > TAKEN_KEEP_MS) || now - job.ended > keepMs()) jobs.delete(id);
  }
}
