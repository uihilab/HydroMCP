// HydromcpProvider — the analysis functions that are this server's own:
// ones HydroLang has no counterpart for. A function HydroLang does have, and gets wrong, is
// replaced under its HydroLang id instead (../hydrolang-fixes).

import { OWN_FUNCTIONS, type OwnFunction } from "../hydromcp/functions.ts";
import { JOB_DEMO } from "../hydromcp/job-demo.ts";
import type { CapabilityProvider, FnDescriptor, GatewayResult, InvokeContext, NormalizedArgs } from "./types.ts";

const HANDLE_KINDS = /Array|Object|timeseries|table|\[|\{|series/i;

function describe(fn: OwnFunction): FnDescriptor {
  return {
    id: `hydromcp:${fn.name}`,
    provider: "hydromcp",
    summary: fn.summary,
    inputs: fn.inputs,
    output: { kind: fn.output.kind, handleEligible: HANDLE_KINDS.test(fn.output.kind), description: fn.output.description },
    runtime: fn.remote ? "remote" : "in-process",
    topic: fn.topic,
    limits: fn.limits,
    examples: [`inputs: ${JSON.stringify(fn.example)}`],
    ...(fn.checksNames ? { checksNames: true } : {}),
    invokable: true,
  };
}

export class HydromcpProvider implements CapabilityProvider {
  readonly id = "hydromcp";
  // The test job is listed only when asked for (HYDRO_DEMO_JOBS=1), read when the server starts.
  private readonly listed = [...OWN_FUNCTIONS, ...(process.env.HYDRO_DEMO_JOBS === "1" ? [JOB_DEMO] : [])];
  private readonly functions = new Map(this.listed.map((fn) => [`hydromcp:${fn.name}`, fn]));

  async index(): Promise<FnDescriptor[]> {
    return this.listed.map(describe);
  }

  async describe(id: string): Promise<FnDescriptor> {
    const fn = this.functions.get(id);
    if (!fn) throw new Error(`Unknown function: ${id}`);
    return describe(fn);
  }

  async invoke(id: string, args: NormalizedArgs, context: InvokeContext = { handles: {} }): Promise<GatewayResult> {
    const fn = this.functions.get(id);
    if (!fn) throw new Error(`Unknown function: ${id}`);
    return fn.run({ params: args.params ?? {}, args: args.args ?? {}, data: args.data }, context);
  }
}
