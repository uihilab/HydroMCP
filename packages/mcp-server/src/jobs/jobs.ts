// Jobs: calls that run past the call that started them. A job counts its own steps
// (epochs, model steps, chunks read), and check_job reads where it is, the time it has run and
// an estimate of the time left from the rate of the steps done so far.
//
// Two kinds. A job of this process (the test job, hydromcp:job.demo) is held here, in memory.
// A job of the geo service (nn.train's run) is held in Postgres (./stored.ts), so a restart of
// this process does not lose it; its progress is the service's. Both are seen as a JobView.

import { randomBytes } from "node:crypto";

/** `waiting`: for its turn in the service. `lost`: the service no longer knows it (restarted). A
 *  cancelled job may have a result: a run the user stopped keeps what it had learned. */
export type JobStateName = "waiting" | "running" | "done" | "failed" | "cancelled" | "lost";

/** What check_job gives of a job, and what its view draws. */
export interface JobView {
  job: string;
  /** The function or op the job runs, as its caller named it. */
  function: string;
  /** A line saying what it does. */
  label: string;
  state: JobStateName;
  done: number;
  total: number;
  /** What a step is: "epochs", "steps", "chunks". */
  unit: string;
  startedAt: string;
  /** Seconds since it started, or that it ran for when it has ended. */
  seconds: number;
  /** Seconds left at the rate of the steps done so far: null until a step is done, 0 once ended. */
  secondsLeft: number | null;
  /** While it waits: the runs that were ahead of it. */
  ahead?: number;
  /** A cancel was asked for and has not yet taken effect. */
  cancelling?: boolean;
  /** The time it should take in all, from the runs before it on this machine. */
  estimate?: { seconds: number; runs: number };
  /** secondsLeft is from that estimate, not from the run's own steps (none counted, or none done yet). */
  estimated?: boolean;
  /** How many cards check_job has drawn of the job (each call of the model's a card): a card
   *  whose own number is lower folds away, as a newer one follows the job. */
  views?: number;
  /** False for a job that cannot be stopped partway (a retrieval run in the server's process). */
  stoppable?: boolean;
  /** Where it is inside a step: "epoch 3: batch 40 of 120 · held-out loss 0.21". */
  detail?: string;
  /** What it gave, once ended: a line for the view, the stored result's handle, and the reply's
   *  full words (`note`) for the model. */
  result?: { text: string; handle?: string; note?: string; structured?: Record<string, unknown> };
  error?: string;
}

export interface JobWork {
  function: string;
  label: string;
  total: number;
  unit: string;
  /** Does the work, calling `progress` with the steps done so far, and stops when `signal` is aborted. */
  run(progress: (done: number) => void, signal: AbortSignal): Promise<{ text: string; structured?: Record<string, unknown> }>;
}

interface Job {
  id: string;
  work: JobWork;
  state: JobStateName;
  done: number;
  started: number;
  ended?: number;
  result?: JobView["result"];
  error?: string;
  abort: AbortController;
}

// Crockford's base 32 in lower case, as handles are written.
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
export const newId = (): string => `job-${[...randomBytes(8)].map((b) => ALPHABET[b & 31]).join("")}`;

export class Jobs {
  private readonly jobs = new Map<string, Job>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  start(work: JobWork): JobView {
    if (!(work.total > 0)) throw new Error(`A job needs a number of ${work.unit} above 0.`);
    let id = newId();
    while (this.jobs.has(id)) id = newId();
    const job: Job = { id, work, state: "running", done: 0, started: this.now(), abort: new AbortController() };
    this.jobs.set(id, job);
    const progress = (done: number): void => {
      if (job.state === "running") job.done = Math.max(0, Math.min(work.total, done));
    };
    // Started on the next turn, so the call that starts it replies first.
    queueMicrotask(() => {
      work.run(progress, job.abort.signal).then(
        (result) => {
          if (job.state !== "running") return;
          Object.assign(job, { state: "done", done: work.total, ended: this.now(), result });
        },
        (e) => {
          if (job.state !== "running") return;
          Object.assign(job, { state: "failed", ended: this.now(), error: e instanceof Error ? e.message : String(e) });
        },
      );
    });
    return this.view(id)!;
  }

  view(id: string): JobView | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    const seconds = ((job.ended ?? this.now()) - job.started) / 1000;
    const { work } = job;
    const secondsLeft = job.state !== "running" ? 0 : job.done > 0 ? (seconds * (work.total - job.done)) / job.done : null;
    return {
      job: job.id,
      function: work.function,
      label: work.label,
      state: job.state,
      done: job.done,
      total: work.total,
      unit: work.unit,
      startedAt: new Date(job.started).toISOString(),
      seconds: Math.round(seconds),
      secondsLeft: secondsLeft === null ? null : Math.round(secondsLeft),
      ...(job.result ? { result: job.result } : {}),
      ...(job.error ? { error: job.error } : {}),
    };
  }

  /** Stops a running job; one that has ended is left as it is. */
  cancel(id: string): JobView | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    if (job.state === "running") {
      Object.assign(job, { state: "cancelled", ended: this.now() });
      job.abort.abort();
    }
    return this.view(id);
  }

  /** Every job, the latest started first. */
  list(): JobView[] {
    return [...this.jobs.values()].sort((a, b) => b.started - a.started).map((j) => this.view(j.id)!);
  }
}

/** The process's jobs. */
export const JOBS = new Jobs();

export const clock = (s: number): string => {
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min ${s % 60} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

/** A job in a sentence, for a reply's text. */
export function describeJob(v: JobView): string {
  const head = `Job ${v.job} (${v.function}): ${v.label}.`;
  const said = v.result?.note ?? v.result?.text ?? "";
  const stored = v.result?.handle && !said.includes(v.result.handle) ? ` Stored as ${v.result.handle}.` : "";
  if (v.state === "waiting") return `${head} Waiting for its turn${v.ahead ? `, behind ${v.ahead} run(s)` : ""}, ${clock(v.seconds)} so far. Runs take turns, one at a time.`;
  // An op that does not count its steps (a hydrology op of HydroLang's): its time alone.
  if (v.state === "running" && !(v.total > 0)) {
    const left =
      v.secondsLeft !== null && v.estimate
        ? `It does not count its steps: from ${v.estimate.runs} earlier run(s) of it on this machine, about ${clock(v.secondsLeft)} left (an estimate).`
        : "It does not count its steps, so no time left can be given.";
    return `${head} Running, ${clock(v.seconds)} so far. ${left}${v.cancelling ? " Stopping." : ""}${v.stoppable === false ? " It cannot be stopped partway: it ends on its own." : ""}`;
  }
  if (v.state === "running") {
    const left = v.secondsLeft === null ? `the time left is known once a step is done` : `about ${clock(v.secondsLeft)} left${v.estimated ? " (from earlier runs, until its own steps give a rate)" : ""}`;
    const stopping = v.cancelling ? " Stopping: it ends after the step it is in, keeping what it has." : "";
    return `${head} Running: ${v.done} of ${v.total} ${v.unit} (${Math.floor((100 * v.done) / v.total)}%) in ${clock(v.seconds)}, ${left}.${v.detail ? ` Now: ${v.detail}.` : ""}${stopping}`;
  }
  if (v.state === "done") return `${head} Done in ${clock(v.seconds)}. ${said}${stored}`.trim();
  if (v.state === "failed") return `${head} Failed after ${clock(v.seconds)}: ${v.error}`;
  if (v.state === "lost") return `${head} Lost: ${v.error ?? "the service no longer knows it."}`;
  if (v.result) return `${head} Stopped by the user after ${v.done} of ${v.total} ${v.unit}, ${clock(v.seconds)} in, keeping what it had. ${said}${stored}`.trim();
  return `${head} Stopped ${v.total > 0 ? `after ${v.done} of ${v.total} ${v.unit}, ` : "after "}${clock(v.seconds)}${v.total > 0 ? " in" : ""}, before it finished: nothing was kept.${v.error ? ` ${v.error}` : ""}`;
}
