// HydroLang index generator.
// Parses the pinned master component source (analyze.stats, analyze.hydro) — the
// functions are static methods on the component classes (M1 finding) — and enriches
// each from its JSDoc into an FnDescriptor. Also classifies each method's conformance
// to the uniform { params, args, data } calling convention, which the audit reports
// and the provider's invoker relies on.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { HYDROLANG_PATHS } from "@hydromcp/hydrolang-core";
import type { FnDescriptor, FnField, FnInput } from "./types.ts";
import { closingBrace, fieldsRead, functionBody, stripComments, type Container } from "./hydrolang-reads.ts";
import { fixSource } from "../hydrolang-fixes/index.ts";
import { HYDROLANG_NOTES, type FnNotes } from "./hydrolang-notes.ts";

const COMPONENTS = HYDROLANG_PATHS.analyzeComponents;

/** Components to index and their topic. */
const COMPONENT_TOPIC: Record<string, string> = {
  stats: "Statistics & Frequency",
  hydro: "Fluxes, Process Methods & Modeling",
};

export interface RawMethod {
  name: string;
  component: string;
  doc: string; // JSDoc body (between /** and */)
  signature: string; // raw first-arg text
  body: string; // the method's code, braces included
}

/** Convention classification for a parsed method. */
export type Conformance =
  | { ok: true; keys: string[] }
  | { ok: false; reason: string };

// The doc capture forbids an inner `*/` so it binds to the SINGLE comment block
// immediately preceding `static` — not a preceding section-banner comment.
const METHOD_RE = /\/\*\*((?:(?!\*\/)[\s\S])*?)\*\/\s*static\s+(\w+)\s*\(([\s\S]*?)\)\s*\{/g;
const RESERVED = new Set(["length", "name", "prototype", "constructor"]);

/** Extract JSDoc+signature for every static method with a doc block. */
export function parseMethods(source: string, component: string): RawMethod[] {
  const out: RawMethod[] = [];
  for (const m of source.matchAll(METHOD_RE)) {
    const [, doc, name, signature] = m;
    if (RESERVED.has(name)) continue;
    const open = m.index! + m[0].length - 1;
    const close = closingBrace(source, open);
    out.push({ name, component, doc, signature: signature.trim(), body: source.slice(open, close < 0 ? open + 1 : close + 1) });
  }
  return out;
}

/** Does the first argument destructure only { params, args, data }? */
export function classify(signature: string): Conformance {
  const s = signature.replace(/\s+/g, " ").trim();
  if (s === "") return { ok: false, reason: "no arguments" };
  if (!s.startsWith("{")) return { ok: false, reason: `positional signature: (${s})` };
  // Extract the FIRST balanced { ... } group (the destructuring pattern), so a
  // trailing `= {}` default doesn't leak into the key list.
  let depth = 0;
  let end = -1;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "{") depth++;
    else if (s[i] === "}" && --depth === 0) { end = i; break; }
  }
  if (end < 0) return { ok: false, reason: "unbalanced destructure" };
  const inner = s.slice(1, end);
  // Collapse nested { ... } groups so only OUTER-level keys remain
  // (e.g. `params: { q1, q2 }` → `params:`), then read identifiers.
  let flat = inner;
  let prev = "";
  while (flat !== prev) {
    prev = flat;
    flat = flat.replace(/\{[^{}]*\}/g, "");
  }
  const keys = flat
    .split(",")
    .map((p) => p.split(/[:=]/)[0].trim())
    .filter(Boolean);
  const allowed = new Set(["params", "args", "data"]);
  const foreign = keys.filter((k) => !allowed.has(k));
  if (foreign.length) return { ok: false, reason: `non-standard keys: ${foreign.join(", ")}` };
  if (keys.length === 0) return { ok: false, reason: "empty destructure" };
  return { ok: true, keys };
}

interface ParsedDoc {
  summary: string;
  /** Every `@param`, with the path it documents: `options.params.q` is ["params", "q"]. */
  params: { type: string; path: string[]; optional: boolean; default?: string; description: string }[];
  returns?: { type: string; description: string };
  throws: string[];
  examples: string[];
}

/** A tag's text over the lines it runs, joined: HydroLang lists a few fields on the lines after
 *  `@param {Object} params - Contains:`, and reading the first line alone dropped them. */
const oneLine = (lines: string[]): string => lines.map((l) => l.trim()).filter(Boolean).join(" ").replace(/\s+/g, " ");

function parseDoc(doc: string): ParsedDoc {
  const lines = doc.split("\n").map((l) => l.replace(/^\s*\*?\s?/, "").replace(/\s+$/, ""));
  const tags: { name: string; lines: string[] }[] = [{ name: "summary", lines: [] }];
  for (const l of lines) {
    const tag = l.match(/^@(\w+)\s?(.*)$/);
    if (tag) tags.push({ name: tag[1], lines: [tag[2]] });
    else tags[tags.length - 1].lines.push(l);
  }
  const out: ParsedDoc = { summary: "", params: [], throws: [], examples: [] };
  for (const t of tags) {
    if (t.name === "summary") out.summary = oneLine(t.lines);
    else if (t.name === "param") {
      const pm = oneLine(t.lines).match(/^\{([^}]*)\}\s*(\[?)([\w.$]+)(?:=([^\]]*))?\]?\s*-?\s*(.*)$/);
      if (!pm) continue;
      const path = pm[3].split(".");
      if (path[0] === "options") path.shift();
      if (path.length) out.params.push({ type: pm[1], path, optional: pm[2] === "[", default: pm[4]?.trim(), description: pm[5].trim() });
    } else if (t.name === "returns" || t.name === "return") {
      const text = oneLine(t.lines);
      const rm = text.match(/^\{([^}]*)\}\s*-?\s*(.*)$/);
      out.returns = rm ? { type: rm[1], description: rm[2].trim() } : { type: "", description: text };
    } else if (t.name === "throws") out.throws.push(oneLine(t.lines).replace(/^\{[^}]*\}\s*/, ""));
    else if (t.name === "example") out.examples.push(t.lines.join("\n").trim());
  }
  return out;
}

/** The start of an example, up to the end of its first call of the function: the lines that
 *  set its inputs up are kept, and what it prints afterwards is not. Undefined when the example
 *  never calls the function or runs long. */
function firstCall(example: string, name: string, maxLines = 16): string | undefined {
  const at = example.search(new RegExp(`\\.${name}\\s*\\(`));
  if (at < 0) return undefined;
  let depth = 0;
  let end = -1;
  for (let i = example.indexOf("(", at); i < example.length; i++) {
    if (example[i] === "(") depth++;
    else if (example[i] === ")" && --depth === 0) { end = i; break; }
  }
  if (end < 0) return undefined;
  const text = example.slice(0, end + 1).split("\n").filter((l) => l.trim()).join("\n");
  return text.split("\n").length <= maxLines ? text : undefined;
}

const HANDLE_KINDS = /Array|Object|Matrix|\[|\{|series/i;

/** The code the gateway runs for a method: our replacement where there is one, else HydroLang's. */
export function effectiveCode(rm: RawMethod): { signature: string; body: string; replaced: boolean } {
  const ours = fixSource(rm.component, rm.name);
  if (!ours) return { signature: rm.signature, body: rm.body, replaced: false };
  // A replacement that hands some calls on to HydroLang's own function (`this.<name>(`) reads
  // the fields that function reads too.
  const delegates = ours.includes(`this.${rm.name}(`);
  return { signature: delegates ? rm.signature : "", body: functionBody(ours) + (delegates ? `\n${rm.body}` : ""), replaced: true };
}

function toDescriptor(rm: RawMethod, conf: Conformance): FnDescriptor {
  const d = parseDoc(rm.doc);
  const id = `hydrolang:analyze.${rm.component}.${rm.name}`;
  // Inputs come from the ACTUAL signature keys (authoritative, from the classifier),
  // enriched with JSDoc descriptions. Both doc styles are read: `@param {T} data` and the
  // newer `@param {T} options.data`, whose `options.data.x` lines document the fields inside.
  const keys = conf.ok ? conf.keys : [];
  const code = effectiveCode(rm);
  const read = fieldsRead(code.signature, code.body);
  const usesData = /(?<![\w$.])data(?![\w$])/.test(stripComments(code.body, false));
  const inputs: FnInput[] = keys.map((k) => {
    const dp = d.params.find((p) => p.path.length === 1 && p.path[0] === k);
    const fields: FnField[] = d.params
      .filter((p) => p.path.length > 1 && p.path[0] === k)
      .map((p) => ({
        name: p.path.slice(1).join("."),
        type: p.type || undefined,
        required: !p.optional && p.default === undefined,
        default: p.default,
        description: p.description || undefined,
      }));
    // An input the code never reads is not one a caller has to send, whatever the JSDoc says.
    const used = k === "data" ? usesData : read[k as Container].length > 0;
    return {
      name: k,
      role: k === "data" ? "data" : "config",
      type: dp?.type || (k === "data" ? "Array" : "Object"),
      required: used && !dp?.optional && !(dp ? /not used/i.test(dp.description) : false),
      description: dp?.description || undefined,
      ...(fields.length ? { fields } : {}),
    };
  });
  const outType = d.returns?.type || "unknown";
  const example = d.examples.map((e) => firstCall(e, rm.name)).find(Boolean);
  return {
    id,
    provider: "hydrolang",
    summary: d.summary || `${rm.component}.${rm.name}`,
    inputs,
    output: { kind: outType, handleEligible: HANDLE_KINDS.test(outType), description: d.returns?.description || undefined },
    runtime: "in-process",
    topic: COMPONENT_TOPIC[rm.component],
    ...(d.throws.length ? { limits: d.throws.join(" ") } : {}),
    ...(example ? { examples: [example] } : {}),
    ...(code.replaced ? { replaced: true } : {}),
    invokable: conf.ok,
    note: conf.ok ? undefined : `not invokable — ${conf.reason}`,
  };
}

const SEED: FnField = {
  name: "seed",
  type: "number",
  required: false,
  description: "A whole number that makes the random draws repeatable. Without one a seed is chosen and stated in the reply.",
};

/** Lays our own description of a function over what its JSDoc gave (hydrolang-notes.ts). */
function withNotes(d: FnDescriptor, n: FnNotes | undefined): FnDescriptor {
  if (!n) return d;
  const inputs = d.inputs.map((i): FnInput => {
    const given = n[i.name as Container];
    const required = n.required?.[i.name as Container];
    let out = i;
    // HydroLang's JSDoc describes HydroLang's code. Where ours runs instead, an input the notes
    // leave out is not one ours reads: showing HydroLang's text for it invited a caller to fill
    // fields nothing reads (darcysLaw's `args`, found by an independent review, 2026-10-06).
    if (given === undefined && d.replaced) out = { ...i, description: "Not used.", fields: undefined, required: false };
    if (typeof given === "string") out = { ...i, type: "Array", description: given, fields: undefined };
    else if (given) out = { ...i, type: "Object", description: undefined, fields: given, required: given.some((f) => f.required) };
    // Every function that draws random numbers takes a seed, which the provider reads.
    if (n.random && i.name === "params") out = { ...out, type: "Object", fields: [...(out.fields ?? []), SEED] };
    return required === undefined ? out : { ...out, required };
  });
  // `upstream` is about HydroLang's own function. Where ours is called in its place, what was
  // wrong with HydroLang's no longer reaches a caller.
  const known = d.replaced ? [] : n.upstream ?? [];
  // A function that gives no usable result gets no example: one would only invite the call.
  const broken = known.some((u) => u.startsWith("broken"));
  return {
    ...d,
    summary: n.summary ?? d.summary,
    inputs,
    output: {
      ...d.output,
      kind: n.outputKind ?? d.output.kind,
      description: n.output ?? d.output.description,
      // Units that depend on an input are given with the result, not here.
      ...(n.outputUnits && typeof n.outputUnits !== "function" ? { units: n.outputUnits } : {}),
    },
    // HydroLang's @throws text is about HydroLang's code, and is left out where ours runs.
    limits: n.limits ?? (d.replaced ? undefined : d.limits),
    examples: broken ? undefined : n.example ? [`inputs: ${JSON.stringify(n.example)}`] : d.examples,
    ...(n.delisted ? { delisted: n.delisted } : {}),
    ...(n.aliases ? { aliases: n.aliases } : {}),
    ...(broken ? { caution: "broken" as const } : known.some((u) => u.startsWith("fault")) ? { caution: "fault" as const } : {}),
  };
}

export interface IndexBuildResult {
  descriptors: FnDescriptor[];
  audit: {
    component: string;
    total: number;
    conforming: number;
    nonConforming: { name: string; reason: string }[];
    noDoc: number;
    /** Conforming functions that list leaves out. */
    delisted: number;
  }[];
}

/** Build the full HydroLang index + a conformance audit over the indexed components.
 *  `notes: false` gives the descriptions as HydroLang's JSDoc alone has them. */
export async function buildHydrolangIndex(opts: { notes?: boolean } = {}): Promise<IndexBuildResult> {
  const descriptors: FnDescriptor[] = [];
  const audit: IndexBuildResult["audit"] = [];
  for (const component of Object.keys(COMPONENT_TOPIC)) {
    const path = fileURLToPath(new URL(`${component}.js`, COMPONENTS));
    const source = await readFile(path, "utf8");
    const methods = parseMethods(source, component);
    // Count total static methods (incl. undocumented) for the audit denominator.
    const allStatics = [...source.matchAll(/\bstatic\s+(\w+)\s*\(/g)]
      .map((m) => m[1])
      .filter((n) => !RESERVED.has(n));
    const nonConforming: { name: string; reason: string }[] = [];
    let conforming = 0;
    let delisted = 0;
    for (const rm of methods) {
      const conf = classify(rm.signature);
      if (conf.ok) conforming++;
      else nonConforming.push({ name: rm.name, reason: conf.reason });
      const d = toDescriptor(rm, conf);
      const notes = HYDROLANG_NOTES[`${component}.${rm.name}`];
      if (conf.ok && notes?.delisted) delisted++;
      descriptors.push(opts.notes === false ? d : withNotes(d, notes));
    }
    audit.push({
      component,
      total: new Set(allStatics).size,
      conforming,
      nonConforming,
      noDoc: new Set(allStatics).size - methods.length,
      delisted,
    });
  }
  return { descriptors, audit };
}
