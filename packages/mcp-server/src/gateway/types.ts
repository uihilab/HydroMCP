// Frozen gateway contracts. The three meta-tools speak these; each
// provider adapter maps its library's native metadata/calling-convention into them.

import type { HandleDescriptor, PutMeta } from "@hydromcp/workspace-store";

/** One indexed, callable function, agent-facing. What describe_analysis_function returns. */
export interface FnDescriptor {
  id: string; // "hydrolang:analyze.stats.MK"
  provider: string; // "hydrolang"
  summary: string; // one line
  inputs: FnInput[];
  /** kind: the type, in the vocabulary of output-type.ts. units: where the formula fixes them. */
  output: { kind: string; handleEligible: boolean; description?: string; units?: OutUnits };
  runtime: "in-process" | "native" | "client-artifact" | "remote";
  topic?: string;
  examples?: string[];
  /** What the function refuses or gets wrong: a minimum length, values it can't take, a known fault. */
  limits?: string;
  /** Why list leaves the function out, when it does. It can still be described and called by id. */
  delisted?: string;
  /** The provider computes this with its own code, in place of the library's function. */
  replaced?: boolean;
  /** "broken": no usable result comes back. "fault": the result is wrong in a case `limits` states. */
  caution?: "broken" | "fault";
  /** Old names and places of fields the provider moves to the ones described ("args.type" →
   *  "params.type"): fields a call may send that `inputs` don't list. */
  aliases?: Record<string, string>;
  /** The function names the fields it doesn't read itself, so the gateway doesn't (Noah-MP). */
  checksNames?: boolean;
  /** False when the function is indexed for discovery but not safe to invoke (audit). */
  invokable: boolean;
  /** Provider-internal notes (e.g. why not invokable). */
  note?: string;
}

export interface FnInput {
  name: string; // "params" | "args" | "data" (HydroLang), or a positional name elsewhere
  role: "config" | "data"; // "data" = handle-eligible large payload; "config" = scalar/options
  type: string; // JSON-Schema-ish, from JSDoc
  required: boolean;
  description?: string;
  /** What the input holds when it is an object: one entry per field the function reads. */
  fields?: FnField[];
  /** Other names the function reads in it, not described: a distribution's parameters beside
   *  `parameters`. The gateway doesn't call them unused. */
  alsoReads?: string[];
  /** The function names the fields of this input it doesn't read itself (nn's settings). */
  namesChecked?: boolean;
}

export interface FnField {
  name: string;
  type?: string;
  required?: boolean;
  /** When an optional field is required after all: "for 'SCS'", "for plain values". */
  requiredWhen?: string;
  default?: string;
  units?: string;
  description?: string;
}

/** Args keyed by descriptor input name; the gateway core's one normalized format. */
export type NormalizedArgs = Record<string, unknown>;

/** What the gateway core knows about a call beyond its arguments. */
export interface InvokeContext {
  /** The descriptor of each stored input the call named, keyed by where the handle sat:
   *  "data" for an input given as a handle, "data.rainfall" or "data.0" for one inside it.
   *  The data itself is already in the arguments, in the handle's place. */
  handles: Record<string, HandleDescriptor>;
}

/** The units of a result: one for the whole, or one per field. */
export type OutUnits = string | Record<string, string>;

export interface GatewayResult {
  value: unknown;
  /** How to store the result, when the function knows more than its declared output kind:
   *  a cleaned series keeps the units and time axis of the one it came from. */
  meta?: Partial<PutMeta>;
  /** A sentence or two for the reply: what was done, and what its reader should know. */
  note?: string;
  /** Facts to add to the reply's structured content. */
  structured?: Record<string, unknown>;
  /** The work goes on past the call, as a job of the geo service: the gateway records
   *  it, and check_job follows it and stores the result when it is done, by the function's
   *  finisher (jobs/finishers.ts) and this plan. `value` is not stored. */
  job?: { serviceJob: string; plan: unknown; label: string; unit: string; total: number };
}

export interface CapabilityProvider {
  id: string;
  index(): Promise<FnDescriptor[]>;
  describe(id: string): Promise<FnDescriptor>;
  invoke(id: string, args: NormalizedArgs, context?: InvokeContext): Promise<GatewayResult>;
}
