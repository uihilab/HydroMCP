// Expand an endpoint spec into live cases, at the granularity of the original test CSVs:
// the baseline, each optional param added alone, each enum/sample value alone, crossed
// enum pairs, each either-or alternative, plus the spec's hand-written extra cases, plus one
// case per selector vocabulary entry in the source definitions (a code is only
// searched once its case has passed).

import type { EndpointSpec, Expect, ParamValue, SourceSpec } from "./spec.ts";
import { SOURCE_DEFS } from "../../src/sources/index.ts";
import { vocabCaseId } from "../../src/catalog/generate.ts";

/** A case's params with a value's companions merged in; a null companion drops the param. */
function withCompanions(params: Record<string, ParamValue>, companions?: Record<string, ParamValue | null>): Record<string, ParamValue> {
  const out = { ...params };
  for (const [k, v] of Object.entries(companions ?? {})) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

export type CaseType =
  | "baseline"
  | "optional"
  | "enum-single"
  | "sample"
  | "enum-pairwise"
  | "either-or"
  | "extra"
  | "vocab"
  | "retired";

export interface Case {
  /** `source/datatype/local-id` — the baseline file is keyed on it, keep it stable. */
  id: string;
  source: string;
  datatype: string;
  type: CaseType;
  desc: string;
  params: Record<string, ParamValue>;
  expect: Expect;
  /** Params exempt from the "value reached the upstream request" check. */
  noEcho: string[];
  /** Per param: value → the token it must appear as upstream (ParamSpec.sentAs). */
  sentAs: Record<string, Record<string, string>>;
}

/** Most crossed combinations generated per pairwise pair. */
const PAIR_CAP = 16;

const show = (v: ParamValue): string => (Array.isArray(v) ? v.join(",") : String(v));

export function expandEndpoint(src: SourceSpec, ep: EndpointSpec): Case[] {
  const make = (local: string, type: CaseType, desc: string, params: Record<string, ParamValue>, expect: Expect = "data"): Case => ({
    id: `${src.source}/${ep.datatype}/${local}`,
    source: src.source,
    datatype: ep.datatype,
    type,
    desc,
    params,
    expect,
    noEcho: ep.params.filter((p) => p.echo === false).map((p) => p.name),
    sentAs: Object.fromEntries(ep.params.filter((p) => p.sentAs).map((p) => [p.name, p.sentAs!])),
  });
  const base = ep.baseline;

  // A retired, write or unsupported endpoint gets one case: its baseline request must be refused.
  if (ep.status === "retired" || ep.status === "not-retrieval" || ep.status === "unsupported") {
    return [make(ep.status, "retired", `${ep.status} endpoint must be refused${ep.note ? ` (${ep.note})` : ""}`, base, "reject")];
  }

  const cases: Case[] = [make("baseline", "baseline", "baseline (known-good request)", base)];
  const inGroup = new Set((ep.oneOf ?? []).flatMap((g) => g.alternatives.flatMap((a) => Object.keys(a))));

  for (const p of ep.params) {
    if (!p.required && !(p.name in base) && !inGroup.has(p.name) && p.example !== undefined) {
      cases.push(make(`optional:${p.name}`, "optional", `optional ${p.name}=${show(p.example)}`, { ...base, [p.name]: p.example }));
    }
    for (const v of p.enum ?? []) {
      if (p.name in base && show(base[p.name]) === v) continue;
      cases.push(make(`enum:${p.name}=${v}`, "enum-single", `${p.name}=${v}`, withCompanions({ ...base, [p.name]: v }, p.with?.[v])));
    }
    for (const v of p.samples ?? []) {
      if (p.name in base && show(base[p.name]) === show(v)) continue;
      cases.push(make(`sample:${p.name}=${show(v)}`, "sample", `${p.name}=${show(v)} (sample of an open set)`, withCompanions({ ...base, [p.name]: v }, p.with?.[show(v)])));
    }
  }

  const valuesOf = (name: string): ParamValue[] => {
    const p = ep.params.find((x) => x.name === name);
    if (!p) throw new Error(`${src.source}/${ep.datatype}: pairwise names unknown param '${name}'`);
    return [...(p.enum ?? []), ...(p.samples ?? [])];
  };
  for (const [a, b] of ep.pairwise ?? []) {
    let n = 0;
    for (const va of valuesOf(a)) {
      for (const vb of valuesOf(b)) {
        if (n++ >= PAIR_CAP) break;
        cases.push(
          make(`pair:${a}=${show(va)},${b}=${show(vb)}`, "enum-pairwise", `${a}=${show(va)} x ${b}=${show(vb)}`, { ...base, [a]: va, [b]: vb })
        );
      }
    }
  }

  for (const g of ep.oneOf ?? []) {
    const groupKeys = new Set(g.alternatives.flatMap((a) => Object.keys(a)));
    const stripped = Object.fromEntries(Object.entries(base).filter(([k]) => !groupKeys.has(k)));
    for (const alt of g.alternatives) {
      // The alternative the baseline already uses is covered by the baseline case.
      if (Object.entries(alt).every(([k, v]) => k in base && show(base[k]) === show(v))) continue;
      const label = Object.entries(alt).map(([k, v]) => `${k}=${show(v)}`).join("&");
      cases.push(make(`oneof:${g.name}:${label}`, "either-or", `${g.name}: ${label}`, { ...stripped, ...alt }));
    }
  }

  for (const x of ep.extra ?? []) {
    cases.push(make(`extra:${x.id}`, "extra", x.desc, x.replace ? x.params : { ...base, ...x.params }, x.expect ?? "data"));
  }

  // One case per vocabulary entry: the baseline with the selector set to the entry's code.
  const def = SOURCE_DEFS.find((d) => d.source === src.source)?.datatypes.find((d) => d.datatype === ep.datatype);
  for (const p of def?.params ?? []) {
    for (const v of p.vocabulary ?? []) {
      const local = vocabCaseId(src.source, ep.datatype, p.name, v.code).slice(`${src.source}/${ep.datatype}/`.length);
      if (cases.some((c) => c.id === `${src.source}/${ep.datatype}/${local}`)) continue;
      const params: Record<string, ParamValue> = { ...base, [p.name]: v.code, ...(v.sweep ?? {}) };
      for (const [k, val] of Object.entries(params)) if (val === "") delete params[k];
      cases.push(make(local, "vocab", `${p.name}=${v.code} (${v.variable})`, params));
    }
  }

  // Ids must be unique or the baseline silently merges two cases.
  const seen = new Set<string>();
  for (const c of cases) {
    if (seen.has(c.id)) throw new Error(`duplicate case id ${c.id}`);
    seen.add(c.id);
  }
  return cases;
}
