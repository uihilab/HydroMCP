// HydrolangProvider — the functions of HydroLang's Analyze module.
// It owns HydroLang's specifics: the JSDoc-built index, and the { params, args, data }
// calling convention. It is pure — no store/ctx — so reading stored inputs and storing the
// output stay in the gateway core (the meta-tools).

import { hydroStats, hydroHydro } from "../runtime.ts";
import { buildHydrolangIndex } from "./hydrolang-index.ts";
import { fixFor } from "../hydrolang-fixes/index.ts";
import { HYDROLANG_NOTES, type FnNotes } from "./hydrolang-notes.ts";
import { asResult } from "./outcome.ts";
import { seedFrom, withSeed } from "../lib/random.ts";
import { collecting } from "../hydrolang-fixes/warnings.ts";
import type { CapabilityProvider, FnDescriptor, InvokeContext, NormalizedArgs, GatewayResult } from "./types.ts";

const COMPONENT_LOADER: Record<string, () => Promise<any>> = {
  stats: hydroStats,
  hydro: hydroHydro,
};

const isPairs = (v: unknown): boolean => Array.isArray(v) && v.length > 0 && v.every((p) => Array.isArray(p) && p.length === 2);

export class HydrolangProvider implements CapabilityProvider {
  readonly id = "hydrolang";
  private cache: Map<string, FnDescriptor> | null = null;

  private async ensure(): Promise<Map<string, FnDescriptor>> {
    if (!this.cache) {
      const { descriptors } = await buildHydrolangIndex();
      this.cache = new Map(descriptors.map((d) => [d.id, d]));
    }
    return this.cache;
  }

  async index(): Promise<FnDescriptor[]> {
    return [...(await this.ensure()).values()];
  }

  async describe(id: string): Promise<FnDescriptor> {
    const d = (await this.ensure()).get(id);
    if (!d) throw new Error(`Unknown function: ${id}`);
    return d;
  }

  async invoke(id: string, args: NormalizedArgs, context: InvokeContext = { handles: {} }): Promise<GatewayResult> {
    const d = await this.describe(id);
    if (!d.invokable) throw new Error(`Function ${id} is not invokable — ${d.note ?? "non-conforming"}`);

    // id: "hydrolang:analyze.<component>.<method>"
    const path = id.slice(id.indexOf(":") + 1); // "analyze.stats.MK"
    const [, component, method] = path.split(".");
    const loader = COMPONENT_LOADER[component];
    if (!loader) throw new Error(`No runtime loader for component '${component}'.`);
    const cls = await loader();
    const fn = cls?.[method];
    if (typeof fn !== "function") throw new Error(`Method ${method} not found on analyze.${component}.`);

    // The normalized args are already keyed params/args/data (HydroLang's convention), and
    // the gateway core has put the stored data in the place of each handle.
    const call = { params: { ...(args.params ?? {}) } as Record<string, any>, args: { ...(args.args ?? {}) } as Record<string, any>, data: args.data };
    aliased(call, context, HYDROLANG_NOTES[`${component}.${method}`]?.aliases);
    // A stored series is [time, value] pairs. A function that takes plain numbers and would
    // misread pairs is given the values of a series named by handle, without the missing ones.
    if (HYDROLANG_NOTES[`${component}.${method}`]?.handleAs === "values" && context.handles.data && isPairs(call.data)) {
      call.data = (call.data as unknown[][]).map((p) => p[1]).filter((v) => typeof v === "number" && Number.isFinite(v));
    }
    // Where HydroLang's function does not work, or is not the method it is named for, ours is
    // called in its place (../hydrolang-fixes). `this` stays HydroLang's class.
    const fix = fixFor(component, method);
    const run = (): any => (fix ? fix.call(cls, call, context) : fn.call(cls, call));
    // A function that draws random numbers draws them from a seed, so its result can be had
    // again: the caller's, or one chosen here and stated in the reply. HydroLang's functions
    // call Math.random, which is seeded for the length of the call.
    if (HYDROLANG_NOTES[`${component}.${method}`]?.random) {
      const seed = seedFrom(call.params.seed);
      const { value: { result, draws }, warnings } = await collecting(() => withSeed(seed, run));
      const outcome = withWarnings(asResult(result), warnings);
      if (draws === 0) return outcome;
      return {
        ...outcome,
        note: `${outcome.note ? `${outcome.note} ` : ""}The random draws used seed ${seed}; send params.seed: ${seed} to repeat them.`,
        structured: { ...outcome.structured, seed },
      };
    }
    // A fix warns of what it used as given (a stored input in other units): said with the result.
    const { value: returned, warnings } = await collecting(async () => {
      const r = run();
      return r && typeof r.then === "function" ? await r : r;
    });
    const notes = HYDROLANG_NOTES[`${component}.${method}`];
    return withWarnings(withUnits(described(asResult(returned), notes?.statistic, args.data, context), notes?.outputUnits, call), warnings);
  }
}

/** The warnings a call gave, first in its note and in the structured notes. */
function withWarnings(result: GatewayResult, warnings: string[]): GatewayResult {
  if (!warnings.length) return result;
  const own = result.structured?.notes;
  return {
    ...result,
    note: [...warnings, result.note].filter(Boolean).join(" "),
    structured: { ...result.structured, notes: [...warnings, ...(Array.isArray(own) ? own : own ? [own] : [])] },
  };
}

/** Moves an input sent under an old name or in an old place to the one the description gives,
 *  with the stored series read for it, unless the new one was sent too. */
function aliased(call: { params: Record<string, any>; args: Record<string, any>; data: unknown }, context: InvokeContext, aliases: Record<string, string> | undefined): void {
  if (!aliases) return;
  for (const [from, to] of Object.entries(aliases)) {
    const [fromBox, fromField] = from.split(".") as ["params" | "args" | "data", string];
    const [toBox, toField] = to.split(".") as ["params" | "args" | "data", string];
    const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
    if (!plain(call[fromBox]) || !(fromField in (call[fromBox] as Record<string, unknown>))) continue;
    if (call[toBox] === undefined || call[toBox] === null) call[toBox] = {};
    if (!plain(call[toBox]) || (call[toBox] as Record<string, unknown>)[toField] !== undefined) continue;
    // data is the caller's object: it is copied before it is changed (params and args are copies).
    if (fromBox === "data" || toBox === "data") call.data = { ...(call.data as Record<string, unknown>) };
    const source = call[fromBox] as Record<string, unknown>;
    (call[toBox] as Record<string, unknown>)[toField] = source[fromField];
    delete source[fromField];
    if (context.handles[from]) {
      context.handles[to] = context.handles[from];
      delete context.handles[from];
    }
  }
}

/** A result whose formula fixes its units says them. A per-field record keeps the fields the
 *  result has. A result stored with units of its own (a stored series) keeps those. */
function withUnits(result: GatewayResult, declared: FnNotes["outputUnits"], call: { params?: unknown; args?: unknown; data?: unknown }): GatewayResult {
  if (!declared || result.meta?.units || result.structured?.units !== undefined) return result;
  let units = typeof declared === "function" ? declared(call as never) : declared;
  const v = result.value;
  if (typeof units === "object" && v && typeof v === "object" && !Array.isArray(v)) {
    units = Object.fromEntries(Object.entries(units).filter(([k]) => k in v));
  }
  return { ...result, structured: { ...result.structured, units } };
}

/** A statistic of a stored series says what it is a statistic of: how many values went into
 *  it, how many were missing, and the units it is in. A bare number says none of that, and
 *  the series it came from is not in front of the caller. */
function described(result: GatewayResult, statistic: "same" | "squared" | "none" | undefined, data: unknown, context: InvokeContext): GatewayResult {
  const parent = context.handles.data;
  if (!statistic || !parent || !isPairs(data)) return result;
  const values = (data as unknown[][]).map((p) => p[1]);
  const n = values.filter((v) => typeof v === "number" && Number.isFinite(v)).length;
  const missing = values.length - n;
  const units = !parent.units || statistic === "none" ? undefined : statistic === "squared" ? `(${parent.units})²` : parent.units;
  const said = `From ${n} value(s)${missing ? ` (${missing} missing)` : ""}${units ? `, in ${units}` : ""}.`;
  return {
    ...result,
    note: result.note ? `${result.note} ${said}` : said,
    structured: { ...result.structured, n, missing, ...(units ? { units } : {}) },
  };
}
