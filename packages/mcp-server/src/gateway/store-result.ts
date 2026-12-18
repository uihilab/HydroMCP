// A gateway function's result stored, and its call logged: by invoke_analysis_function, and by
// check_job for a job's result when its run is done.

import type { ArtifactKind, PutResult } from "@hydromcp/workspace-store";
import type { ServerContext } from "../context.ts";
import type { GatewayResult } from "./types.ts";

export interface StoredCall {
  session: string;
  /** The function's id. */
  fn: string;
  /** The artifact kind of its declared output, for a result that does not say its own. */
  kind: ArtifactKind;
  result: GatewayResult;
  inputHandles: string[];
  /** What the call asked for, as the log keeps it. */
  logged: unknown;
  /** When the call began, in ms. */
  began: number;
}

/** A function that knows what its result is says so (`meta`): a cleaned series keeps the units
 *  and time axis of the one it came from. Otherwise the declared kind is used. */
export async function storeResult(ctx: ServerContext, c: StoredCall): Promise<PutResult> {
  const res = await ctx.put(c.session, c.result.value, {
    kind: c.kind,
    method: c.fn,
    ...c.result.meta,
    derived_from: c.inputHandles,
  });
  const outHandle = res.kind === "handle" ? res.descriptor.handle : undefined;
  await ctx.log(c.session, {
    tool: "invoke_analysis_function",
    params: c.logged as Record<string, unknown>,
    inputHandles: c.inputHandles,
    outputHandles: outHandle ? [outHandle] : [],
    // A result given inline is stored nowhere else: the log is its record.
    ...(res.kind === "inline" ? { result: res.value } : {}),
    durationMs: Date.now() - c.began,
    status: "ok",
  });
  return res;
}
