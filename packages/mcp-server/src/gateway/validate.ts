// What the gateway checks before and after it calls an analysis function (rubric
// item 17): a missing or wrong input is refused with its name, and a result that is not what
// the function gives for good inputs is refused, never passed on as a value. The checks read
// the descriptor, so they hold for every function at once. They never refuse a call that
// would work: a field the description calls required is only named once a call has failed.
//
// They are loose on purpose (inputs are tolerated quietly where their meaning is plain): a
// number may come as numeric text, a list as a single number, and a field typed as a list is
// not checked element by element, since a stored series arrives there as [time, value] pairs.

import type { FnDescriptor, FnField } from "./types.ts";
import { parseOutType, mismatch } from "./output-type.ts";

const numeric = (v: unknown): boolean =>
  (typeof v === "number" && !Number.isNaN(v)) || (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v)));

/** A field typed as numbers alone: "number", "Array<number>", "number|Array<number>". */
function numberish(type: string): "number" | "list" | "either" | undefined {
  const alts = type.replace(/\s/g, "").split("|").filter((a) => a !== "null");
  if (!alts.length || !alts.every((a) => /^(number|Number|Array<(number|Number|Array<number>|number\|null)>|number\[\]|number\[\]\[\])$/.test(a))) return undefined;
  const lists = alts.filter((a) => a !== "number" && a !== "Number").length;
  return lists === 0 ? "number" : lists === alts.length ? "list" : "either";
}

function fieldProblem(where: string, f: FnField, v: unknown): string | undefined {
  const kind = numberish(f.type ?? "");
  if (!kind || v === undefined || v === null) return undefined;
  const ok = Array.isArray(v) || numeric(v);
  if (ok) return undefined;
  const what = kind === "number" ? "a number" : kind === "list" ? "a list of numbers" : "a number or a list of numbers";
  return `${where} must be ${what}, not ${JSON.stringify(v)?.slice(0, 40)}`;
}

/** What is wrong with a call's inputs before it is made, each naming its input or field:
 *  a `data` the function needs that was not sent, and text where a number goes. A missing
 *  field is not refused here, since a function may take it from a stored series or under
 *  another name; it is named if the call then fails (`missingFields`). */
export function inputProblems(d: FnDescriptor, inputs: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const input of d.inputs) {
    const v = inputs[input.name];
    if (v === undefined || v === null) {
      // The problems are joined and end in ". describe_analysis_function …": a description's own
      // full stop made it "..".
      if (input.required && !input.fields) problems.push(`'${input.name}' is required${input.description ? `: ${input.description.replace(/\.\s*$/, "")}` : ""}`);
      continue;
    }
    if (!input.fields || typeof v !== "object" || Array.isArray(v)) continue;
    for (const f of input.fields) {
      const p = fieldProblem(`${input.name}.${f.name}`, f, (v as Record<string, unknown>)[f.name]);
      if (p) problems.push(p);
    }
  }
  return problems;
}

/** The fields a description says are always required that the call left out: the likely
 *  reason a call failed. */
export function missingFields(d: FnDescriptor, inputs: Record<string, unknown>): string[] {
  const missing: string[] = [];
  for (const input of d.inputs) {
    const v = inputs[input.name];
    const o = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    for (const f of input.fields ?? []) {
      if (f.required && !f.requiredWhen && (o[f.name] === undefined || o[f.name] === null)) missing.push(`${input.name}.${f.name}`);
    }
  }
  return missing;
}

/** Why a result cannot be passed on as the function's answer, or undefined when it can. It is
 *  read as the caller would get it, through JSON, where NaN becomes null. */
export function resultProblem(d: FnDescriptor, value: unknown, stored: boolean): string | undefined {
  if (value && typeof value === "object" && !Array.isArray(value) && typeof (value as { error?: unknown }).error === "string") {
    return (value as { error: string }).error;
  }
  let type;
  try {
    type = parseOutType(d.output.kind);
  } catch {
    return undefined; // a delisted function still typed as HydroLang's JSDoc has it
  }
  if (stored) return mismatch(type, { stored: true }) ?? undefined;
  const received = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const why = mismatch(type, { stored: false, value: received });
  return why ? `it returned something other than its output (${d.output.kind}): ${why}` : undefined;
}

/** The handles a call sent where the description does not say a stored series is taken: a
 *  stored series there was misread, as a list of pairs where numbers go. `paths` are where the
 *  gateway read handles: "data", "data.temperature", "params.netRadiation", "data.0",
 *  "data.X.1". */
export function storedWhereNotTaken(d: FnDescriptor, paths: string[]): string[] {
  const takes = (text: string | undefined): boolean => !!text && /stored|handle/i.test(text);
  return paths.filter((path) => {
    const [name, field] = path.split(".");
    const input = d.inputs.find((i) => i.name === name);
    if (!input) return false;
    const named = field !== undefined && !/^\d+$/.test(field);
    const f = named ? input.fields?.find((x) => x.name === field) : undefined;
    // A field the description does not name may be an old name the function still reads.
    if (named && input.fields && !f) return false;
    return !(takes(f?.description) || takes(input.description));
  });
}
