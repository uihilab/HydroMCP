// A call's inputs as the function reads them, before the gateway reads their handles.
// Found by the client tests of 2026-10-15: an input sent as JSON text was walked one character
// at a time (nn.train and Noah-MP ran on their defaults), and a field the function doesn't read
// was dropped without a word (model.noaaLstm ran with an `epochs` it has no use for; a
// threshold sent in args left detectPrecipEvents on its default).
//
// Text that is JSON is read as what it holds, quietly. A field in another case or in another
// input than the description gives is read where it belongs, and the reply says so. A field the
// function doesn't read is named in the reply, with the one it most likely meant; the call still
// runs, since a name the description leaves out may be one the function reads after all.

import { isHandle } from "@hydromcp/workspace-store";
import { editDistance } from "../catalog/suggest.ts";
import type { FnDescriptor, FnInput } from "./types.ts";

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Inputs sent as JSON text, read as what the text holds. A text the function would read as an
 *  object and that isn't JSON is a problem, named. Handles and other text are left as they are. */
export function textInputs(d: FnDescriptor, inputs: Record<string, unknown>): { inputs: Record<string, unknown>; problems: string[] } {
  const out = { ...inputs };
  const problems: string[] = [];
  for (const input of d.inputs) {
    const v = out[input.name];
    if (typeof v !== "string" || isHandle(v as unknown)) continue;
    const t = (v as string).trim();
    if (t.startsWith("{") || t.startsWith("[")) {
      try {
        out[input.name] = JSON.parse(t);
        continue;
      } catch (e) {
        problems.push(`${input.name} is text that isn't JSON (${(e as Error).message}): send it as ${t.startsWith("{") ? "an object" : "a list"}`);
        continue;
      }
    }
    if (input.fields?.length) problems.push(`${input.name} must be an object such as {"${input.fields[0].name}": …}, not text`);
  }
  return { inputs: out, problems };
}

/** The names a call may send in an input: its fields, and the old names the provider moves. */
function namesIn(d: FnDescriptor, input: FnInput): Set<string> {
  const names = new Set([...(input.fields ?? []).map((f) => f.name), ...(input.alsoReads ?? [])]);
  for (const from of Object.keys(d.aliases ?? {})) {
    const [box, field] = from.split(".");
    if (box === input.name) names.add(field);
  }
  return names;
}

/**
 * The inputs with each field where the description puts it, and a note for each field moved or
 * not read. Only inputs whose fields are described are looked at: a `data` of series named by
 * the caller (nn.train's) has none. A function that checks its names itself is left to it.
 */
export function placeFields(d: FnDescriptor, inputs: Record<string, unknown>): { inputs: Record<string, unknown>; notes: string[] } {
  const notes: string[] = [];
  if (d.checksNames) return { inputs, notes };
  const described = d.inputs.filter((i) => i.fields?.length);
  const out: Record<string, unknown> = { ...inputs };
  for (const i of described) if (plain(out[i.name])) out[i.name] = { ...(out[i.name] as Record<string, unknown>) };
  const everyField = described.flatMap((i) => [...namesIn(d, i)].map((name) => ({ at: `${i.name}.${name}`, name })));
  const nearest = (k: string): string => {
    const lower = k.toLowerCase();
    // The closest spelling, or a name one starts ("precip" for precipitation).
    const [best] = everyField
      .map((c) => {
        const name = c.name.toLowerCase();
        const prefix = Math.min(lower.length, name.length) >= 4 && (name.startsWith(lower) || lower.startsWith(name));
        return { ...c, distance: prefix ? 0.5 : editDistance(lower, name) };
      })
      .filter((c) => c.distance <= Math.max(2, Math.floor(c.name.length / 3)))
      .sort((a, b) => a.distance - b.distance);
    return best ? ` Did you mean ${best.at}?` : "";
  };
  // A config input with no fields described (detectPrecipEvents' params, which nothing reads)
  // can still hold another input's field sent there: that is moved, and nothing else in it is
  // named. A data input without them holds series under the caller's own names, and is left.
  const scanned = d.inputs.filter((i) => i.fields?.length || i.role === "config");
  for (const input of scanned) {
    if (!input.fields?.length && plain(out[input.name])) out[input.name] = { ...(out[input.name] as Record<string, unknown>) };
    const fields = out[input.name];
    if (!plain(fields)) continue;
    const own = namesIn(d, input);
    for (const k of Object.keys(fields)) {
      if (own.has(k)) continue;
      const here = [...own].find((n) => n.toLowerCase() === k.toLowerCase());
      if (here && fields[here] === undefined) {
        fields[here] = fields[k];
        delete fields[k];
        notes.push(`${input.name}.${k} was read as ${input.name}.${here}.`);
        continue;
      }
      // A field of another input, sent in this one: read where the description puts it.
      const other = described.find((o) => o !== input && [...namesIn(d, o)].some((n) => n.toLowerCase() === k.toLowerCase()));
      const there = other && (out[other.name] === undefined || out[other.name] === null || plain(out[other.name]));
      if (other && there) {
        const name = [...namesIn(d, other)].find((n) => n.toLowerCase() === k.toLowerCase())!;
        const target = (out[other.name] = plain(out[other.name]) ? (out[other.name] as Record<string, unknown>) : {});
        if (target[name] === undefined) {
          target[name] = fields[k];
          delete fields[k];
          notes.push(`${input.name}.${k} is a field of ${other.name}, and was read as ${other.name}.${name}.`);
          continue;
        }
      }
      if (input.namesChecked) continue;
      if (!input.fields?.length) {
        // An input the function reads nothing in (one HydroLang's description has and ours doesn't use).
        if (input.description === "Not used.") notes.push(`${input.name}.${k} was not used: this function reads nothing in ${input.name}.${nearest(k)}`);
        continue;
      }
      notes.push(`${input.name}.${k} is not a field of this function, so it was not used.${nearest(k)} describe_analysis_function lists its fields.`);
    }
  }
  return { inputs: out, notes };
}
