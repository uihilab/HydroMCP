// The geo service's jobs, from the host (containers/geo-transform/src/jobs.mjs): an
// op started in the background, asked after, its reply taken when it ends, and stopped.

import { containerUrl, opTimeoutMs, type OpResponse } from "../geo/remote.ts";

/** Where a training run is, as nn.py writes it. */
export interface TrainProgress {
  phase: "training" | "scoring";
  epochsDone: number;
  epochs: number;
  /** The epoch under way, and how far into it. */
  epoch: number;
  batch: number;
  batches: number;
  loss: (number | null)[];
  validationLoss: (number | null)[];
  /** Seconds since training began, the start of the script (PyTorch, the data) left out. */
  trainingSeconds: number;
  seconds: number;
}

export interface ServiceJob {
  job: string;
  op: string;
  state: "waiting" | "running" | "done" | "failed" | "cancelled";
  seconds: number;
  /** While it waits: the runs that were ahead of it when it was started. */
  ahead?: number;
  /** The run's own account: a model's from its folder, a geo op's as its worker reported it. */
  progress?: unknown;
  /** A cancel was asked for, and the run stops after the batch it is in. */
  cancelling?: boolean;
  /** The time the run should take, from the runs before it on this machine (the service's rates). */
  estimate?: { seconds: number; runs: number };
  /** How long it has run, its wait for a turn left out. */
  ranSeconds?: number;
  error?: string | null;
}

/** A question to the service, quick: these calls answer at once. */
const ASK_MS = 10_000;

async function ask(path: string, init: RequestInit = {}, ms = ASK_MS): Promise<{ status: number; body: any }> {
  const r = await fetch(new URL(path, containerUrl()), { ...init, signal: AbortSignal.timeout(ms) });
  return { status: r.status, body: await r.json().catch(() => null) };
}

/** Starts an op as a job and gives its id; or the op's reply, from a service whose image predates
 *  jobs and runs it at once, or a refusal of the request. */
export async function startServiceJob(op: string, params: unknown, inputRefs: Record<string, string> = {}): Promise<{ job: string } | { reply: OpResponse }> {
  // An image from before jobs reads the call as an ordinary one and runs it: as long as an op.
  const r = await ask("/op", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op, params, inputRefs, background: true }) }, opTimeoutMs());
  if (r.status === 202 && typeof r.body?.job === "string") return { job: r.body.job };
  return { reply: (r.body ?? { descriptor: null, summary: null, error: { message: `the geo service answered ${r.status} with nothing` } }) as OpResponse };
}

/** Where a job is; null for one the service does not know (it was restarted since). */
export async function serviceJob(id: string): Promise<ServiceJob | null> {
  const r = await ask(`/job/${id}`);
  if (r.status === 404) return null;
  if (r.status !== 200) throw new Error(`the geo service answered ${r.status} for job ${id}`);
  return r.body as ServiceJob;
}

/** A job's reply, as the op would have given it, once the job has ended. */
export async function serviceJobResult(id: string): Promise<OpResponse> {
  const r = await ask(`/job/${id}/result`);
  if (r.status === 404) throw new Error("the geo service no longer has the run's result: it was restarted, or the result was taken long ago");
  if (r.status === 409) throw new Error("the run has not ended");
  return r.body as OpResponse;
}

/** Asks a job to stop; null for one the service does not know. */
export async function cancelServiceJob(id: string): Promise<ServiceJob | null> {
  const r = await ask(`/job/${id}/cancel`, { method: "POST" });
  if (r.status === 404) return null;
  if (r.status !== 200) throw new Error(`the geo service answered ${r.status} to the cancel of job ${id}`);
  return r.body as ServiceJob;
}
