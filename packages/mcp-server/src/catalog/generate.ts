// Catalog generator (grounded in the
// real HydroLang endpoint documentation). Introspects the live `datasources` namespace
// so param names EXACTLY match the keys HydroLang expects, and reads each source's
// `endpoint-info` block — the authoritative per-datatype documentation (paramFormat with
// typed descriptions, infoSource doc URL, example) — plus `endpoint`/`methods`. This
// covers both GET sources (which also carry a `params` object) and SOAP sources (which
// document their args ONLY in endpoint-info, via `body(prop)` functions, not `params`).

import { JSDOM } from "jsdom";
import { HYDROLANG_PATHS } from "@hydromcp/hydrolang-core";

const DATASOURCES = HYDROLANG_PATHS.datasources;

const SKIP = new Set(["proxies", "envelope", "default", "action", "info", "requirements", "endpoint-info", "availableSources", "sourceType"]);

export interface SourceRow {
  source: string;
  agency: string;
  description: string;
  variables: string[];
  regions: string[];
  quirks: string | null;
  executable: boolean;
  active: boolean;
  requiresKey: boolean;
  keyName: string | null;
  // Provenance of the resolved description/variables: structured | jsdoc | derived | curated.
  desc_source: string | null;
  vars_source: string | null;
}
export interface DatatypeRow {
  source: string;
  datatype: string;
  description: string;
  temporal_res: string | null;
  coverage: string | null;
  quirks: string | null;
  endpoint: string | null;
  http_method: string | null;
  response_format: string | null;
  doc_url: string | null;
  example: string | null;
  /** verified: the example request passed the last live sweep. */
  example_status?: "verified" | "unverified" | null;
  /** When the data is (lib/period.ts). */
  period_start?: string | null;
  period_end?: string | null;
  max_span?: string | null;
  /** station | grid | geometry (sources/types.ts Shape). */
  shape?: string | null;
  /** queued | large: takes dry_run (lib/plan.ts). */
  dry_run?: string | null;
  /** The datatype's own regions, when narrower than its source's. */
  regions?: string[] | null;
  // Capability/composition facets — populated by the curated overlay, not inferred here.
  spatial_query: string | null;
  granularity: string | null;
  produces: string[];
  consumes: string[];
  // Provenance of the resolved description: structured | jsdoc | synthesized | curated.
  desc_source: string | null;
  // false ⇒ confirmed-dead endpoint, curated only — hidden entirely from discovery.
  active: boolean;
  /** Either-or param groups (endpoint definitions only; see schema.sql). */
  one_of?: OneOfGroup[];
  /** Position in the source's definition (main datatypes first). */
  position?: number;
}
export interface OneOfGroup {
  name: string;
  params: string[];
  /** Default true: exactly one member; false: at least one. */
  exclusive?: boolean;
}
export interface ParamRow {
  source: string;
  datatype: string;
  name: string;
  required: boolean;
  value_type: string;
  allowed: string[] | null;
  units: string | null;
  example: string | null;
  note: string | null;
  /** Optional regex (JS RegExp source, no delimiters) a value must match — curated only,
   *  the generator never infers this. */
  pattern: string | null;
}
export interface CatalogRows {
  sources: SourceRow[];
  datatypes: DatatypeRow[];
  params: ParamRow[];
  /** The variable table. */
  variables?: VariableRow[];
  /** Selector vocabulary entries, with their verification status. */
  vocabulary?: VocabRow[];
}

export interface VariableRow {
  key: string;
  label: string;
  aliases: string[];
  cf_standard_name: string | null;
  units: string | null;
}

export type VocabStatus = "active" | "unverified" | "retired";

export interface VocabRow {
  source: string;
  datatype: string;
  param: string;
  variable: string;
  code: string;
  units: string | null;
  note: string | null;
  origin: "curated" | "harvested";
  status: VocabStatus;
  /** The live sweep case that checks this entry. */
  case_id: string;
}

/** The sweep case id that checks a vocabulary entry (sweep/lib/cases.ts generates it). */
export const vocabCaseId = (source: string, datatype: string, param: string, code: string): string =>
  `${source}/${datatype}/vocab:${param}=${code}`;

/** Map a HydroLang paramFormat description ("String - comma-separated …") to a type + note. */
function typeAndNote(desc: string): { value_type: string; note: string | null } {
  const m = /^([A-Za-z/]+)\s*-\s*(.*)$/.exec(desc.trim());
  const word = (m ? m[1] : "").toLowerCase();
  const note = m ? m[2].trim() : desc.trim() || null;
  let value_type = "string";
  if (word.includes("number") || word.includes("int") || word.includes("float")) value_type = "number";
  else if (word.includes("bool")) value_type = "boolean";
  else if (word.includes("array")) value_type = "array";
  else if (word.includes("object")) value_type = "object";
  return { value_type, note };
}

function isDatatypeConfig(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && ("endpoint" in v || "params" in v || "methods" in v || "body" in v);
}

function stringifyExample(ex: unknown): string | null {
  if (ex == null) return null;
  return typeof ex === "string" ? ex : JSON.stringify(ex);
}

/** Introspect HydroLang's datasources into raw catalog rows (all params optional). */
export async function generateCatalog(): Promise<CatalogRows> {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
  (globalThis as any).window ??= dom.window;
  (globalThis as any).document ??= dom.window.document;
  const ds = (await import(DATASOURCES.href)).default as Record<string, any>;

  const out: CatalogRows = { sources: [], datatypes: [], params: [] };
  for (const key of Object.keys(ds)) {
    if (SKIP.has(key)) continue;
    const cfg = ds[key]?.default ?? ds[key];
    if (!cfg || typeof cfg !== "object") continue;

    const info = cfg["endpoint-info"] ?? {};
    const datatypes = Object.keys(cfg).filter((k) => !SKIP.has(k) && isDatatypeConfig(cfg[k]));
    if (datatypes.length === 0) continue;

    const needProxy = cfg.requirements?.needProxy === true;
    // Auth: some sources gate on an API key. HydroLang puts `requireskey`/`keyname` on
    // `requirements` (occasionally on a datatype config); the key is server-side (env),
    // never a tool param — see keys.ts. keyname may be null even when requireskey is true.
    const req = cfg.requirements ?? {};
    const requiresKey = req.requireskey === true || datatypes.some((d) => cfg[d]?.requirements?.requireskey === true);
    const keyName =
      (typeof req.keyname === "string" && req.keyname) ||
      datatypes.map((d) => cfg[d]?.requirements?.keyname).find((k) => typeof k === "string") ||
      null;
    const description = typeof cfg.info?.About === "string" ? cfg.info.About : typeof cfg.info?.description === "string" ? cfg.info.description : "";
    out.sources.push({
      source: key,
      agency: typeof cfg.info?.agency === "string" ? cfg.info.agency : "",
      description,
      variables: [],
      regions: [],
      quirks: needProxy ? "HydroLang marks needProxy (browser CORS); irrelevant in Node when hitting the endpoint directly" : null,
      executable: false,
      active: true,
      requiresKey,
      keyName: requiresKey ? keyName : null,
      desc_source: description ? "structured" : null,
      vars_source: null, // generator leaves variables empty; enrichDocs/overlay fill them
    });

    for (const dt of datatypes) {
      const c = cfg[dt];
      const ei = info[dt] ?? {};
      const dtDescription = typeof c.info?.description === "string" ? c.info.description : "";
      out.datatypes.push({
        source: key,
        datatype: dt,
        description: dtDescription,
        temporal_res: null,
        coverage: null,
        quirks: null,
        endpoint: typeof c.endpoint === "string" ? c.endpoint : null,
        http_method: c.methods?.method ?? null,
        response_format: c.methods?.type ?? null,
        doc_url: typeof ei.infoSource === "string" ? ei.infoSource : null,
        example: stringifyExample(ei.example),
        desc_source: dtDescription ? "structured" : null,
        active: true,
        spatial_query: null,
        granularity: null,
        produces: [],
        consumes: [],
      });

      // Params, from three complementary sources — endpoint-info documents only a
      // SUBSET of datatypes, so SOAP `body` datatypes need their args parsed out:
      //  1. endpoint-info.paramFormat — typed + described (authoritative where present)
      //  2. the `body(prop)` function's prop[...] / prop.x accesses (SOAP args)
      //  3. GET `params` object keys
      // A param that fills a {slot} in the endpoint URL is required: without it HydroLang
      // builds the URL with the literal text "undefined" in that position.
      const pathSlots = new Set(typeof c.endpoint === "string" ? [...c.endpoint.matchAll(/{(\w+)}/g)].map((m) => m[1]) : []);
      const seen = new Set<string>();
      const push = (name: string, value_type: string, note: string | null) => {
        if (seen.has(name)) return;
        seen.add(name);
        out.params.push({ source: key, datatype: dt, name, required: pathSlots.has(name), value_type, allowed: null, units: null, example: null, note, pattern: null });
      };

      const paramFormat: Record<string, string> = ei.paramFormat ?? {};
      for (const [name, desc] of Object.entries(paramFormat)) {
        const { value_type, note } = typeAndNote(String(desc));
        push(name, value_type, note);
      }
      if (typeof c.body === "function") {
        const src = c.body.toString();
        for (const m of src.matchAll(/prop\[["']([^"']+)["']\]/g)) push(m[1], "string", null);
        for (const m of src.matchAll(/prop\.([A-Za-z_]\w*)/g)) push(m[1], "string", null);
      }
      if (c.params && typeof c.params === "object") {
        for (const name of Object.keys(c.params)) push(name, "string", null);
      }
      // A URL slot the file never lists as a param is still one the caller must supply.
      for (const slot of pathSlots) push(slot, "string", `Fills {${slot}} in the request URL.`);
      // SOAP/WaterOneFlow-style sources select a network via a `sourceType` arg.
      if (typeof cfg.sourceType === "function" && Array.isArray(cfg.availableSources)) {
        push("sourceType", "enum", "network/source name");
        const row = out.params.find((p) => p.source === key && p.datatype === dt && p.name === "sourceType");
        if (row && row.name === "sourceType") row.allowed = cfg.availableSources.slice();
      }
    }
  }
  return out;
}
