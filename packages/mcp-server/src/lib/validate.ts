// Param validation shared by retrieve_data (against the datasource catalog) and run_geo_op
// (against the geo op descriptors): a call is checked before anything is
// sent, and every refusal says what to do. Callers add what only they know (a source's date
// spans, a geo op's input handle).

import { nearestParams, nearestValues, reshapeDate, type ParamLike } from "../catalog/suggest.ts";

export interface ParamRule extends ParamLike {
  name: string;
  required?: boolean;
  /** Value type to enforce: number, integer, boolean, string, object, array. Anything else
   *  (the catalog's loose value types) is not type-checked. */
  type?: string | null;
  allowed?: string[] | null;
  pattern?: string | null;
  example?: unknown;
  /** Inclusive numeric bounds. */
  min?: number;
  max?: number;
  /** For an object param: the key sets it may have, e.g. [["x","y"],["lon","lat"]]; each key a number. */
  keys?: string[][];
}

export interface Group {
  name: string;
  params: string[];
  /** false: several of the group may be given (default: exactly one). */
  exclusive?: boolean;
}

export interface ValidateOptions {
  /** How the target reads in a message, e.g. "(usgs, daily-values)" or "raster.watershed". */
  what: string;
  /** The call that lists the valid params, e.g. describe_datasource(usgs, daily-values). */
  describeCall: string;
  /** Either-or groups: a request must pick from each. */
  oneOf?: Group[];
  /** Params that must come together: [a, b] means a needs b (and b needs a). */
  together?: [string, string][];
  /** Extra names to suggest for an unknown key (the catalog's selector params). */
  selectors?: string[];
  /** The hint after a disallowed value; the default names the closest allowed values. */
  allowedHint?: (param: string, wrong: string, allowed: string[]) => string;
  /** Text that is not an allowed value and has commas is several values, each checked: data
   *  sources take a list of variables so ("TMP_2maboveground,APCP_surface"), and the retrievers
   *  split it. */
  commaLists?: boolean;
  /** Refuse values of the wrong type, out of range or the wrong shape (geo ops). The catalog
   *  leaves types to the vendor: its params are loosely typed strings. */
  strictTypes?: boolean;
}

/** An empty string or array counts as not provided. */
export const isEmpty = (v: unknown): boolean => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

const show = (v: unknown) => (typeof v === "string" ? `'${v}'` : JSON.stringify(v));

function typeProblem(rule: ParamRule, v: unknown): string | null {
  const t = rule.type;
  const isNum = typeof v === "number" && Number.isFinite(v);
  if (t === "number" && !isNum) return `must be a number, got ${show(v)}`;
  if (t === "integer" && !(isNum && Number.isInteger(v))) return `must be a whole number, got ${show(v)}`;
  if (t === "boolean" && typeof v !== "boolean") return `must be true or false, got ${show(v)}`;
  if (t === "string" && typeof v !== "string") return `must be text, got ${show(v)}`;
  if (t === "array" && !Array.isArray(v)) return `must be a list, got ${show(v)}`;
  // The list types the geo descriptors write: "string[]", "number[]", and a fixed-length list
  // such as "[number,number,number,number]" (a bbox).
  const list = /^(string|number)\[\]$/.exec(t ?? ""), fixed = /^\[((?:string|number)(?:,(?:string|number))*)\]$/.exec(t ?? "");
  if (list || fixed) {
    const kinds = fixed ? fixed[1].split(",") : null;
    const word = (k: string) => (k === "number" ? "numbers" : "text values");
    const want = kinds ? `a list of ${kinds.length} ${word(kinds[0])}` : `a list of ${word(list![1])}`;
    const fits = (x: unknown, k: string) => (k === "number" ? typeof x === "number" && Number.isFinite(x) : typeof x === "string");
    const ok = Array.isArray(v) && (kinds ? v.length === kinds.length && v.every((x, i) => fits(x, kinds[i])) : v.every((x) => fits(x, list![1])));
    if (!ok) return `must be ${want}, got ${show(v)}`;
  }
  if (t === "object" && (typeof v !== "object" || v === null || Array.isArray(v))) return `must be an object, got ${show(v)}`;
  if (rule.keys && typeof v === "object" && v !== null && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    const fits = rule.keys.some((set) => set.every((k) => typeof o[k] === "number" && Number.isFinite(o[k] as number)));
    if (!fits) return `must be ${rule.keys.map((set) => `{${set.join(", ")}}`).join(" or ")} with numbers, got ${show(v)}`;
  }
  if (isNum && rule.min !== undefined && (v as number) < rule.min) return `must be at least ${rule.min}, got ${v}`;
  if (isNum && rule.max !== undefined && (v as number) > rule.max) return `must be at most ${rule.max}, got ${v}`;
  return null;
}

/** Every problem with `params` against `rules`, as messages that say what to do. */
export function validateParams(rules: ParamRule[], params: Record<string, unknown>, opts: ValidateOptions): string[] {
  const known = new Set(rules.map((p) => p.name));
  const errors: string[] = [];

  for (const p of rules) {
    if (p.required && isEmpty(params[p.name])) {
      errors.push(`Missing required param '${p.name}'${p.example !== undefined && p.example !== null ? ` (e.g. ${typeof p.example === "string" ? p.example : JSON.stringify(p.example)})` : ""}.`);
    }
  }
  for (const key of Object.keys(params)) {
    if (known.has(key)) continue;
    // The param it most likely meant, then the rest (unless there are many).
    const near = nearestParams(key, rules, opts.selectors ?? []).filter((n) => !(n in params));
    const meant = near.length ? ` Did you mean ${near.map((n) => `'${n}'`).join(" or ")}?` : "";
    const valid = !rules.length
      ? " It takes no params."
      : rules.length <= 15 ? ` Valid: ${[...known].join(", ")}.` : ` Valid (${rules.length}): see ${opts.describeCall}.`;
    errors.push(`Unknown param '${key}' for ${opts.what}.${meant}${valid}`);
  }
  for (const p of rules) {
    const v = params[p.name];
    if (v === undefined) continue;
    // Enum check: every supplied value (each element, if an array) must be allowed.
    if (p.allowed && p.allowed.length) {
      const several = (x: string): string[] => (opts.commaLists && x.includes(",") && !p.allowed!.includes(x) ? x.split(",").map((s) => s.trim()).filter(Boolean) : [x]);
      const bad = (Array.isArray(v) ? v : [v]).map(String).flatMap(several).filter((x) => !p.allowed!.includes(x));
      if (bad.length) {
        const hint = opts.allowedHint?.(p.name, bad[0], p.allowed) ?? defaultAllowedHint(bad[0], p.allowed);
        errors.push(`Param '${p.name}'='${bad.join(",")}' not allowed. ${hint}`);
      }
    }
    // Pattern check: catches the common shape mistake (an ISO date where the source wants
    // YYYYMMDD) locally instead of a round trip to an upstream 422.
    if (p.pattern) {
      const re = new RegExp(p.pattern);
      const bad = (Array.isArray(v) ? v : [v]).map(String).filter((x) => !re.test(x));
      if (bad.length) {
        // A date in the wrong shape: the same date in the shape the source takes.
        const example = typeof p.example === "string" ? p.example : null;
        const fixed = reshapeDate(bad[0], example);
        const hint = fixed && re.test(fixed) ? ` — try '${fixed}'` : example ? ` — e.g. ${example}` : "";
        errors.push(`Param '${p.name}'='${bad.join(",")}' doesn't match the expected format (/${p.pattern}/)${hint}.`);
      }
    }
    if (opts.strictTypes) {
      const problem = typeProblem(p, v);
      if (problem) errors.push(`Param '${p.name}' ${problem}.${p.example !== undefined ? ` E.g. ${JSON.stringify(p.example)}.` : ""}`);
    }
  }
  errors.push(...groupErrors(opts.oneOf ?? [], params));
  for (const [a, b] of opts.together ?? []) {
    const hasA = !isEmpty(params[a]), hasB = !isEmpty(params[b]);
    if (hasA !== hasB) errors.push(`'${hasA ? a : b}' needs '${hasA ? b : a}' too.`);
  }
  return errors;
}

/** Either-or groups: a request must pick from each (exactly one, unless the group allows
 *  several). A member "a+b" counts as given when both are. */
export function groupErrors(groups: Group[], params: Record<string, unknown>): string[] {
  const errors: string[] = [];
  for (const g of groups) {
    const given = g.params.filter((m) => m.split("+").every((n) => !isEmpty(params[n])));
    if (given.length === 0) errors.push(`Provide one of: ${g.params.join(" | ")} (${g.name}).`);
    else if (given.length > 1 && g.exclusive !== false) errors.push(`Provide only one of ${g.params.join(" | ")} (${g.name}); got ${given.join(", ")}.`);
  }
  return errors;
}

/** Allowed values to show for a wrong one: all of a short list; of a long one, the few closest. */
const ALLOWED_SHOWN = 10;
function defaultAllowedHint(wrong: string, allowed: string[]): string {
  if (allowed.length <= ALLOWED_SHOWN) return `Allowed: ${allowed.join(", ")}.`;
  const near = nearestValues(wrong, allowed);
  return near.length ? `Closest allowed: ${near.join(", ")} (${allowed.length - near.length} more).` : `None of the ${allowed.length} allowed values is close.`;
}
