// Catalog rows for sources that have endpoint definitions (sources/). For those sources
// the definition replaces whatever the HydroLang generator and the overlay produced: the
// datatypes and params the agent discovers are the ones the engine sends, and a HydroLang
// datatype the definition leaves out (retired upstream, or never real) is hidden.

import { vocabCaseId, type CatalogRows, type DatatypeRow, type ParamRow, type VocabRow } from "./generate.ts";
import type { DatatypeDef, ParamDef, SourceDef, Shape } from "../sources/types.ts";
import { normalizeResolution } from "./match.ts";

function paramRow(source: string, dt: DatatypeDef, p: ParamDef): ParamRow {
  return {
    source,
    datatype: dt.datatype,
    name: p.name,
    required: p.required === true,
    value_type: p.type ?? (p.allowed ? "enum" : "string"),
    allowed: p.allowed ?? null,
    units: p.units ?? null,
    example: p.example ?? null,
    note: [p.note, p.default !== undefined ? `default: ${p.default}` : null].filter(Boolean).join("; ") || null,
    pattern: p.pattern ?? null,
  };
}

// Granularities whose shape is plain; "network", "reach" and "region" mean different things in
// different sources, so those set `shape` themselves (or take their source's).
const SHAPE_OF_GRANULARITY: Record<string, Shape> = {
  station: "station",
  sample: "station",
  gridded: "grid",
  grid: "grid",
  point: "grid",
  polygon: "geometry",
  community: "geometry",
};

/** What a datatype's data is, for find's shape filter (sources/types.ts Shape). */
export function shapeOf(src: SourceDef, dt: DatatypeDef): Shape | null {
  return dt.shape ?? SHAPE_OF_GRANULARITY[dt.granularity ?? ""] ?? src.shape ?? null;
}

function datatypeRow(src: SourceDef, dt: DatatypeDef, position: number): DatatypeRow {
  // A request that passes validation: the required params and the first member of each
  // one-of group (every example at once would give two alternatives of a group). The live
  // sweep's known-good request replaces it where there is one (build.ts).
  const wanted = new Set([
    ...dt.params.filter((p) => p.required).map((p) => p.name),
    ...(dt.oneOf ?? []).flatMap((g) => g.params[0]?.split("+") ?? []),
  ]);
  const example = Object.fromEntries(dt.params.filter((p) => wanted.has(p.name) && p.example !== undefined).map((p) => [p.name, p.example]));
  return {
    source: src.source,
    datatype: dt.datatype,
    description: dt.description,
    // ISO-8601 whatever the def spells ("daily" → P1D), so the find filter and describe agree.
    temporal_res: normalizeResolution(dt.temporal_res),
    coverage: dt.coverage ?? null,
    quirks: dt.quirks ?? null,
    endpoint: dt.url,
    http_method: dt.method ?? "GET",
    response_format: null,
    doc_url: dt.doc_url ?? null,
    period_start: dt.period?.start ?? null,
    period_end: dt.period?.end ?? null,
    max_span: dt.period?.maxSpan ?? null,
    shape: shapeOf(src, dt),
    dry_run: dt.dryRun ?? null,
    regions: dt.regions ?? null,
    example: Object.keys(example).length ? JSON.stringify(example) : null,
    desc_source: "curated",
    active: true,
    spatial_query: dt.spatial_query ?? null,
    granularity: dt.granularity ?? null,
    produces: dt.produces ?? [],
    consumes: dt.consumes ?? [],
    one_of: dt.oneOf ?? [],
    position,
  };
}

export function applyDefinitions(rows: CatalogRows, defs: SourceDef[]): CatalogRows {
  for (const src of defs) {
    let s = rows.sources.find((r) => r.source === src.source);
    if (!s) {
      s = {
        source: src.source, agency: "", description: "", variables: [], regions: [], quirks: null,
        executable: true, active: true, requiresKey: false, keyName: null, desc_source: null, vars_source: null,
      };
      rows.sources.push(s);
    }
    if (src.agency !== undefined) s.agency = src.agency;
    if (src.description !== undefined) {
      s.description = src.description;
      s.desc_source = "curated";
    }
    if (src.variables !== undefined) {
      s.variables = src.variables;
      s.vars_source = "curated";
    }
    if (src.regions !== undefined) s.regions = src.regions;
    // The definition is authoritative: generator notes (HydroLang's needProxy) don't apply.
    s.quirks = src.quirks ?? null;
    s.requiresKey = !!src.auth;
    s.keyName = src.auth ? (src.auth.name ?? (src.auth.in === "bearer" || src.auth.in === "basic" ? "Authorization" : null)) : null;

    rows.datatypes = rows.datatypes.filter((d) => d.source !== src.source);
    rows.params = rows.params.filter((p) => p.source !== src.source);
    rows.vocabulary = (rows.vocabulary ?? []).filter((v) => v.source !== src.source);
    for (const [i, dt] of src.datatypes.entries()) {
      rows.datatypes.push(datatypeRow(src, dt, i));
      for (const p of dt.params) {
        rows.params.push(paramRow(src.source, dt, p));
        for (const v of p.vocabulary ?? []) {
          const row: VocabRow = {
            source: src.source,
            datatype: dt.datatype,
            param: p.name,
            variable: v.variable,
            code: v.code,
            units: v.units ?? null,
            note: v.note ?? null,
            origin: "curated",
            status: "unverified",
            case_id: vocabCaseId(src.source, dt.datatype, p.name, v.code),
          };
          (rows.vocabulary ??= []).push(row);
        }
      }
    }
  }
  return rows;
}
