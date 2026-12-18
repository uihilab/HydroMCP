// A function whose run may outlast its call: the run is started in the geo
// service's background and waited for. Done within the wait, the call gives its result as it
// always has; not, the call hands back a job, which check_job follows and stores the result of
// (./stored.ts, with the function's finisher, ./finishers.ts).

import { outcome } from "../gateway/outcome.ts";
import type { GatewayResult } from "../gateway/types.ts";
import type { OpResponse } from "../geo/remote.ts";
import { clock } from "./jobs.ts";
import { serviceJob, serviceJobResult, startServiceJob, type ServiceJob } from "./service.ts";

/** Seconds a call waits for its run before handing back a job, when the call gives none
 *  (2): HYDRO_JOB_WAIT_S, else 30 (the user's choice on 2026-10-23; 45 before),
 *  well under the 60 s the MCP SDK's client waits for a reply unless told otherwise. Read at
 *  each call, so a .env read after the server started is heeded. */
export const DEFAULT_JOB_WAIT_S = 30;
export function jobWaitS(): number {
  const set = process.env.HYDRO_JOB_WAIT_S;
  const n = Number(set);
  return set !== undefined && set.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : DEFAULT_JOB_WAIT_S;
}

/** What the descriptions say of the default. */
export const WAIT_DEFAULT = `the server's, ${DEFAULT_JOB_WAIT_S} unless its HYDRO_JOB_WAIT_S sets another`;

/** How to follow a job, in the reply that hands it back. A client that draws views (MCP Apps)
 *  shows check_job's card, which keeps itself current: Claude, told only to follow it, called
 *  check_job again and again and set itself reminders, each call a card more (2026-10-23). */
/** The seconds a model is told to wait on a job in one check_job call: under the 60 s the MCP
 *  SDK's client waits for a reply. A suggestion in the replies' words, not a limit; a call may
 *  wait as long as its client allows. */
export const FOLLOW_WAIT_S = 50;

/** How to carry on when a run ends, in the same turn: wait on it with check_job. */
export const waitWords = (call: string): string =>
  `To carry on when it ends, in this turn, call ${call} and wait: ${FOLLOW_WAIT_S}: it answers as soon as the run ends, or after ${FOLLOW_WAIT_S} s if it has not, so call it again until it has ended.`;

export function followWords(job: string, views: boolean): string {
  return (
    (views ? "Its card follows the run and keeps itself current. " : "") +
    waitWords(`check_job with job '${job}'`) +
    " Its result is stored when it ends whether or not anyone asks, and check_job gives it."
  );
}

/** What the runs before it say a run should take, for the reply that hands back its job. */
export function estimateWords(s: ServiceJob | null | undefined): string {
  const e = s?.estimate;
  return e ? ` From ${e.runs} earlier run(s) of it on this machine, it should take about ${clock(e.seconds)} in all.` : "";
}

/** args.wait, read: the seconds to wait, the server's default when not given. */
export function waitOf(fail: (m: string) => Error, v: unknown): number {
  if (v === undefined || v === null || v === "") return jobWaitS();
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw fail(`args.wait is ${JSON.stringify(v)}: the seconds this call waits for the run, 0 or more`);
  return n;
}

export interface JobRun {
  op: string;
  params: unknown;
  wait: number;
  /** The service not answering, in the function's words. */
  unanswered(e: unknown): Error;
  /** The op's refusal, in the function's words. */
  refused(reply: OpResponse): Error;
  /** The service lost the run as it started (it was restarted). */
  lost(): Error;
  /** The result, from the op's summary. */
  finish(summary: Record<string, unknown>): GatewayResult;
  /** The job handed back when the run outlasts the wait: the reply's words and what is kept to finish it. */
  job: { note: string; plan: unknown; label: string; unit: string; total: number };
}

const ENDED = new Set(["done", "failed", "cancelled"]);
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function runOrJob(r: JobRun): Promise<GatewayResult> {
  let started: Awaited<ReturnType<typeof startServiceJob>>;
  try {
    started = await startServiceJob(r.op, r.params);
  } catch (e) {
    throw r.unanswered(e);
  }
  // A service whose image predates jobs ran it as one call; or the request was refused.
  if ("reply" in started) {
    if (started.reply.error || !started.reply.summary) throw r.refused(started.reply);
    return r.finish(started.reply.summary);
  }
  const until = Date.now() + r.wait * 1000;
  let last: ServiceJob | undefined;
  for (;;) {
    const s = await serviceJob(started.job).catch(() => undefined);
    if (s) last = s;
    if (s === null) throw r.lost();
    if (s && ENDED.has(s.state)) {
      const reply = await serviceJobResult(started.job);
      if (reply.error || !reply.summary) throw r.refused(reply);
      return r.finish(reply.summary);
    }
    const left = until - Date.now();
    if (left <= 0) break;
    await pause(Math.min(1000, left));
  }
  const { note, ...job } = r.job;
  return outcome(null, { note: note + estimateWords(last), job: { serviceJob: started.job, ...job } });
}
