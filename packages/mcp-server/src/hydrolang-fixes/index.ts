// Our replacements for HydroLang Analyze functions that did not work or did not compute what
// they are named for. The vendored source is left as it is, so a later pull of
// HydroLang has nothing to merge: the gateway calls one of these where there is one for the
// function asked for, and HydroLang's own method otherwise.
//
// Only the gateway is rerouted. The sandbox (`run_hydrolang_code`) still reaches HydroLang's
// own methods, as do HydroLang's methods when they call one another.

import type { InvokeContext } from "../gateway/types.ts";
import { HYDRO_FIXES } from "./hydro.ts";
import { STATS_FIXES } from "./stats.ts";

/** The argument every HydroLang Analyze function takes. */
export interface Call {
  params?: any;
  args?: any;
  data?: any;
}

/** A replacement. `this` is HydroLang's class for the component, for the parts of it that work.
 *  `context` describes the stored inputs the call named. A replacement returns its value, or
 *  an `outcome` (../gateway/outcome.ts) when it also knows how the result should be stored. */
export type Fix = (this: any, call?: Call, context?: InvokeContext) => unknown;
export type Fixes = Record<string, Fix>;

const FIXES: Record<string, Fixes> = { stats: STATS_FIXES, hydro: HYDRO_FIXES };

/** Our replacement for `analyze.<component>.<method>`, when there is one. */
export const fixFor = (component: string, method: string): Fix | undefined => FIXES[component]?.[method];

/** The source of a replacement, for reading which fields it takes (../gateway/hydrolang-reads.ts). */
export const fixSource = (component: string, method: string): string | undefined => fixFor(component, method)?.toString();
