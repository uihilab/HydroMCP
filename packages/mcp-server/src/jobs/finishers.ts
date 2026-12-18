// What a call that may run as a job does with its run: how far it is, from the
// run's own account, and how its result is stored when it is done, from the op's reply and the
// plan the call saved when it started the job. Each registers one under the name its jobs are
// kept by: a gateway function under its id (hydromcp/nn.ts, hydromcp/noahmp.ts), the geo ops
// under "run_geo_op" (geo/remote.ts). So a job can be finished by a later call, in a later
// process if the server was restarted.

import type { ArtifactKind } from "@hydromcp/workspace-store";
import { canonicalId } from "../gateway/registry.ts";
import type { ServerContext } from "../context.ts";
import { storeResult } from "../gateway/store-result.ts";
import type { GatewayResult } from "../gateway/types.ts";
import type { OpResponse } from "../geo/remote.ts";

export interface JobProgress {
  /** Steps done, in the job's unit. */
  done: number;
  /** The steps in all, and what a step is, where the run says and the job did not know. */
  total?: number;
  unit?: string;
  /** Seconds left at the rate so far; null until it can be told. */
  secondsLeft: number | null;
  /** A line on where it is inside a step, for the view. */
  detail?: string;
}

/** The job a finisher completes: what the call saved when it started it. */
export interface FinishedJob {
  id: string;
  session: string;
  plan: any;
  call: { logged: unknown; inputHandles: string[]; kind: ArtifactKind };
  /** When the call that started it began, in ms. */
  began: number;
  total: number;
}

/** What came of a run: its result stored and said, or why it could not be. */
export interface Completed {
  /** A short line of what was made, for the view. */
  brief?: string;
  /** The reply's words, for the model. */
  note?: string;
  /** The reply's structured content, as the call would have given it (scores, history, settings). */
  structured?: Record<string, unknown>;
  handle?: string;
  /** Steps done when it ended. */
  done?: number;
  /** The user stopped the run, and it kept what it had. */
  stoppedByUser?: boolean;
  /** The result could not be stored or was refused: why. */
  failed?: string;
}

export interface JobFinisher {
  /** Stores what the run gave, as the call would have, and says what it was. */
  complete(ctx: ServerContext, job: FinishedJob, reply: OpResponse): Promise<Completed>;
  /** The op's refusal, in the call's words. */
  refused(plan: any, error: { message: string; kind?: string }): string;
  /** Where the run is, from what the service says of it. */
  progress(progress: unknown, total: number): JobProgress | undefined;
  /** The job has ended, however: what the call left for the run is cleared. */
  ended?(ctx: ServerContext, plan: any): Promise<void>;
}

const FINISHERS = new Map<string, JobFinisher>();

export const registerFinisher = (name: string, finisher: JobFinisher): void => void FINISHERS.set(name, finisher);

/** The finisher of a job kept under `fn`: a gateway function's id, or a geo op's. */
// A job stored under the server's earlier name (hydroagent:nn.train) finds its finisher too.
export const finisherOf = (fn: string): JobFinisher | undefined => FINISHERS.get(canonicalId(fn)) ?? (fn.includes(":") ? undefined : FINISHERS.get("run_geo_op"));

/** A gateway function's finisher: its result made as the call would have made it, and stored and
 *  logged as invoke_analysis_function stores it. */
export function gatewayFinisher(f: {
  finish(plan: any, summary: Record<string, unknown>): GatewayResult;
  refused(plan: any, message: string): string;
  brief(plan: any, result: GatewayResult, handle: string | undefined): string;
  doneOf(result: GatewayResult): number;
  stoppedByUser(result: GatewayResult): boolean;
  progress(progress: unknown, total: number): JobProgress | undefined;
}, fn: string): JobFinisher {
  return {
    async complete(ctx, job, reply) {
      if (!reply.summary) return { failed: "the run gave no result" };
      const result = f.finish(job.plan, reply.summary);
      const res = await storeResult(ctx, {
        session: job.session,
        fn,
        kind: job.call.kind,
        result,
        inputHandles: job.call.inputHandles,
        logged: { ...(job.call.logged as Record<string, unknown>), job: job.id },
        began: job.began,
      });
      const handle = res.kind === "handle" ? res.descriptor.handle : undefined;
      return { brief: f.brief(job.plan, result, handle), note: result.note, ...(result.structured ? { structured: result.structured } : {}), handle, done: f.doneOf(result), stoppedByUser: f.stoppedByUser(result) };
    },
    refused: (plan, error) => f.refused(plan, error.message),
    progress: f.progress,
  };
}
