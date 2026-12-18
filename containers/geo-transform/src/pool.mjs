// The op workers: a few processes that each run one op at a time, so that an op
// which computes for a minute holds up one worker and not the service. Before this every op ran
// on the service's one thread: a buffer on a 25 MB layer ran past two minutes, and for that
// time every other session's call waited or failed as "geo runtime unavailable".
//
// A worker is a process and not a thread so that it can be ended whatever it is doing, and so
// that one which runs out of memory takes only its own op with it. An op is ended when it runs
// past its time, and when its caller has gone (the host gave up, or its connection closed):
// before, it ran on to the end with nobody to answer.
//
// Workers are started as they are needed, up to `size`, and kept. An op that finds them all
// busy waits its turn, and is told the service is busy if the wait is long.
//
// An op run as a job (jobs.mjs) has no time limit and no limit on its wait, reports
// its progress as it goes, and is ended when the user stops it. At most half the workers (one at
// least) hold jobs at once, so the rest are kept for the quick calls.

import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

const WORKER = fileURLToPath(new URL("./op-worker.mjs", import.meta.url));
const envInt = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 && process.env[name] !== undefined && process.env[name] !== "" ? Math.floor(v) : fallback;
};

/** How many ops run at once. 0 runs every op in the service's own process, as before. */
export const poolSize = () => envInt("HYDRO_GEO_WORKERS", 4);
/** How long one op may run. Under the host's own wait (GEO_OP_TIMEOUT_MS, 120 s) and over GDAL's
 *  (HYDRO_GDAL_TIMEOUT_MS, 110 s), so the nearer limit's words are the ones a caller reads. */
export const opTimeoutMs = () => envInt("HYDRO_GEO_OP_TIMEOUT_MS", 115_000) || 115_000;
/** How long an op waits for a free worker before it is told the service is busy. */
export const queueWaitMs = () => envInt("HYDRO_GEO_QUEUE_WAIT_MS", 60_000) || 60_000;
/** A worker holding more memory than this after an op is not kept. */
export const workerMaxRssBytes = () => (envInt("HYDRO_GEO_WORKER_MAX_RSS_MB", 512) || 512) * 2 ** 20;
/** How many of the workers may hold jobs at once: half, and one at least. */
export const jobWorkers = (size) => Math.max(1, Math.floor(size / 2));

const refusal = (op, message, kind = "refusal") => ({ status: 400, body: { error: { message, op, kind } } });

/** What to make smaller, by what the op reads. */
export function smaller(op) {
  // Points or polygons made a grid: the grid asked for is what is large.
  if (op.startsWith("gdal.vector.grid.") || op === "gdal.vector.rasterize") return "a smaller or coarser grid (size, resolution, extent), or fewer features";
  const ns = op.startsWith("gdal.") ? op.split(".")[1] : op.split(".")[0];
  if (ns === "vector") return "a layer with fewer vertices (gdal.vector.simplify) or of a smaller area (vector.clip-to-bbox)";
  if (ns === "table") return "fewer rows (table.filter, table.head)";
  return "larger cells (gdal.raster.resize) or a smaller area (raster.clipToPolygon, gdal.raster.clip)";
}

export function createPool({ size = poolSize(), timeoutMs = opTimeoutMs(), waitMs = queueWaitMs(), maxRss = workerMaxRssBytes() } = {}) {
  /** @type {Set<any>} */
  const workers = new Set();
  const idle = [];
  const queue = [];
  let seq = 0;

  function endWorker(worker) {
    // Its whole process group: an op of GDAL's has a `gdal` process of its own under the worker.
    try {
      process.kill(-worker.child.pid, "SIGKILL");
    } catch {
      worker.child.kill("SIGKILL");
    }
  }

  function settle(job, reply) {
    if (job.done) return;
    job.done = true;
    clearTimeout(job.timer);
    clearTimeout(job.waitTimer);
    job.resolve(reply);
  }

  const jobsRunning = () => [...workers].filter((w) => w.job?.background).length;
  /** The op a free worker may take: the one that has waited longest, a job only while fewer than
   *  half the workers hold jobs. */
  const nextFor = () => {
    const at = queue.findIndex((j) => !j.background || jobsRunning() < jobWorkers(size));
    return at < 0 ? undefined : queue.splice(at, 1)[0];
  };

  function start(job, worker) {
    clearTimeout(job.waitTimer);
    job.worker = worker;
    worker.job = job;
    if (!job.background) {
      job.timer = setTimeout(() => {
        job.stopped = "time";
        endWorker(worker);
      }, timeoutMs);
    }
    job.started?.();
    worker.child.send({ id: job.id, payload: job.payload, background: job.background });
  }

  /** A free worker takes the op that has waited longest, or waits itself. */
  function free(worker) {
    const next = nextFor();
    if (next) start(next, worker);
    else idle.push(worker);
  }

  function spawn() {
    // A process group of its own (detached), so that ending it ends what it started.
    const child = fork(WORKER, [], { detached: process.platform !== "win32", stdio: ["ignore", "inherit", "inherit", "ipc"] });
    const worker = { child, job: null, ready: false };
    workers.add(worker);
    child.on("message", (m) => {
      if (m?.ready) {
        worker.ready = true;
        return free(worker);
      }
      const job = worker.job;
      if (!job || m?.id !== job.id) return;
      if (m.progress) return void job.progress?.(m.progress);
      worker.job = null;
      settle(job, m.reply);
      // A worker grown large by its op keeps that memory (890 MB after one grid of 36 million
      // cells, 154 MB before it): it is ended, and the next op that needs one starts another.
      if (m.rss > maxRss) endWorker(worker);
      else free(worker);
    });
    child.once("exit", (code, signal) => {
      workers.delete(worker);
      const at = idle.indexOf(worker);
      if (at >= 0) idle.splice(at, 1);
      const job = worker.job;
      worker.job = null;
      if (job) {
        const op = job.payload.op;
        if (job.stopped === "time") {
          settle(job, refusal(op, `${op} was stopped after ${Math.round(timeoutMs / 1000)} s without finishing. Nothing was stored. Give it less to do: ${smaller(op)}.`));
        } else if (job.stopped === "caller") {
          settle(job, refusal(op, `${op} was stopped: its caller had gone.`));
        } else if (job.stopped === "user") {
          settle(job, refusal(op, `${op} was stopped by the user before it finished, and gave nothing.`));
        } else {
          settle(job, refusal(op, `${op} ended without an answer (its process stopped${signal ? `, ${signal}` : code !== null ? `, code ${code}` : ""}), as an op that runs out of memory does. Nothing was stored. Give it less to do: ${smaller(op)}.`, "resources"));
        }
      }
      // Ops still waiting get a new worker in its place.
      if (queue.length && workers.size < size) spawn();
    });
    return worker;
  }

  /**
   * Run one op in a worker. Resolves to the reply ({ status, body }) and never rejects.
   * `gone` is a promise that resolves if the caller goes away before the reply: the op is then
   * taken out of the queue, or its worker ended. A job (`background`) is told when it starts and
   * how far it is, and `cancelled` stops it, waiting or running.
   */
  function run(payload, gone, { background = false, started, progress, cancelled } = {}) {
    return new Promise((resolve) => {
      const job = { id: ++seq, payload, resolve, done: false, background, started, progress };
      const stop = (why, unstarted) => {
        if (job.done) return;
        const at = queue.indexOf(job);
        if (at >= 0) {
          queue.splice(at, 1);
          return settle(job, refusal(payload.op, unstarted));
        }
        job.stopped = why;
        if (job.worker) endWorker(job.worker);
      };
      gone?.then(() => stop("caller", `${payload.op} was not run: its caller had gone.`));
      cancelled?.then(() => stop("user", `${payload.op} was stopped by the user before it started.`));
      if (!background || jobsRunning() < jobWorkers(size)) {
        const worker = idle.shift();
        if (worker) return start(job, worker);
      }
      queue.push(job);
      // A job waits as long as it takes; an ordinary op is told when the service is busy.
      if (!background) job.waitTimer = setTimeout(() => {
        const at = queue.indexOf(job);
        if (at < 0) return;
        queue.splice(at, 1);
        const running = [...workers].filter((w) => w.job).length;
        settle(job, refusal(payload.op, `The geo service is busy: ${running} op(s) running and ${at} waiting ahead of this one for ${Math.round(waitMs / 1000)} s. ${payload.op} was not run; call it again.`));
      }, waitMs);
      // A worker being started takes the op when it is ready (free()).
      if (workers.size < size) spawn();
    });
  }

  return {
    run,
    /** Start `n` workers ahead of the first op, which would otherwise wait for one to load. */
    warm(n = 1) {
      while (workers.size < Math.min(n, size)) spawn();
    },
    stats: () => ({ workers: workers.size, size, running: [...workers].filter((w) => w.job).length, waiting: queue.length }),
    close() {
      for (const w of workers) endWorker(w);
    },
  };
}
