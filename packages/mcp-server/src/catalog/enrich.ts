// Enrichment pass: generate → **enrichDocs** → applyOverlay. The generator
// import()s the datasources module, which strips comments — so the rich JSDoc header on
// each source file (module description + an "Available Data Types" list) never reaches it,
// and ~42/52 sources land with EMPTY `variables` (making them near-unfindable, since
// find_datasource weights variables heavily). This pass reads each source's .js TEXT to
// recover that prose, and derives `variables` from it via the shared hydrology vocabulary.
//
// Resolution is first-non-empty by fixed priority (length is not a factor — a terse JSDoc
// line still beats a structured blurb; empty is the only disqualifier):
//   description:  jsdoc  >  structured  >  synthesized template
//   variables:   derived-from-text     >  (empty)
// The curated overlay runs AFTER this and overrides both (→ desc_source/vars_source
// 'curated'). Every resolved field is stamped with its provenance.

import { readFile } from "node:fs/promises";
import { HYDROLANG_ROOT } from "@hydromcp/hydrolang-core";
import type { CatalogRows } from "./generate.ts";
import { deriveVariables } from "./match.ts";

const DATASOURCES_JS = new URL("modules/data/datasources.js", HYDROLANG_ROOT);
const DATASOURCES_DIR = new URL("modules/data/datasources/", HYDROLANG_ROOT);

/** Harvested prose for one source file. */
interface Harvested {
  moduleDesc: string; // leading prose of the header JSDoc block
  datatypeDesc: Map<string, string>; // datatype key → one-line description (if documented)
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Strip ` * ` gutters and collapse whitespace in a JSDoc comment body. */
function cleanComment(body: string): string {
  return body
    .split("\n")
    .map((l) => l.replace(/^\s*\*?\s?/, ""))
    .join("\n");
}

/** Parse a source file's text into its module description + per-datatype descriptions. */
function harvest(text: string, datatypeKeys: string[]): Harvested {
  const empty: Harvested = { moduleDesc: "", datatypeDesc: new Map() };
  // The first /** … */ block in the file is the header.
  const block = /\/\*\*([\s\S]*?)\*\//.exec(text);
  if (!block) return empty;
  const doc = cleanComment(block[1]);

  // Module description: leading prose, up to the first tag (@…), markdown heading
  // (**Foo:**), or bullet list — whichever comes first. Collapse to one line.
  const proseEnd = doc.search(/\n\s*(@|\*\*[^*]+\*\*|[-*]\s)/);
  const moduleDesc = doc.slice(0, proseEnd === -1 ? undefined : proseEnd).replace(/\s+/g, " ").trim();

  // Per-datatype: anchored on the KNOWN keys, not the prose format — matches
  //   - `daily-values`: Daily aggregated data …
  // in any layout, and simply yields nothing when the key isn't documented.
  const datatypeDesc = new Map<string, string>();
  for (const key of datatypeKeys) {
    const m = new RegExp("`" + escapeRe(key) + "`\\s*[:\\-\\u2013]\\s*([^\\n*]+)").exec(doc);
    if (m) {
      const d = m[1].replace(/\s+/g, " ").trim().replace(/[.;]+$/, "");
      if (d) datatypeDesc.set(key, d);
    }
  }
  return { moduleDesc, datatypeDesc };
}

/** Build source-key → file URL from datasources.js imports (key ≠ filename for cuahsi etc.). */
async function keyToFile(): Promise<Map<string, URL>> {
  const text = await readFile(DATASOURCES_JS, "utf8");
  const map = new Map<string, URL>();
  // default import:  import usgs from "./datasources/usgs.js";
  for (const m of text.matchAll(/import\s+(\w+)\s+from\s+["']\.\/datasources\/([\w-]+)\.js["']/g)) {
    map.set(m[1], new URL(`${m[2]}.js`, DATASOURCES_DIR));
  }
  // named imports: import { waterOneFlow, hydroShare } from "./datasources/cuahsi.js";
  for (const m of text.matchAll(/import\s+\{([^}]+)\}\s+from\s+["']\.\/datasources\/([\w-]+)\.js["']/g)) {
    const file = new URL(`${m[2]}.js`, DATASOURCES_DIR);
    for (const name of m[1].split(",").map((s) => s.trim()).filter(Boolean)) map.set(name, file);
  }
  return map;
}

/** kebab-case / camelCase datatype key -> a readable phrase: "grid-data" ->
 *  "grid data", "singleStationObs" -> "single station obs". */
function readable(key: string): string {
  return key.replace(/[-_]/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
}

/**
 * A one-line, always-available fallback description synthesized from structured
 * fields — this is the floor for the ~85% of datatypes with no JSDoc one-liner
 * and no curated entry (the curation backlog). Ceiling is real: at this
 * pipeline stage (before the overlay runs) there's no spatial_query/granularity/
 * temporal_res to draw on — those are curated-only — so this can only ever be as
 * good as "readable name + how to call it", not genuine semantic content. That
 * needs hand-curation (the overlay), not a better template.
 */
function synthDatatype(source: string, datatype: string, endpoint: string | null, method: string | null, format: string | null, docUrl: string | null): string {
  const how = [method, format].filter(Boolean).join(" ") || null;
  const docs = docUrl && docUrl !== endpoint ? ` (docs: ${docUrl})` : "";
  return `${source} ${readable(datatype)} — ${how ? `${how} call` : "endpoint"}${endpoint ? ` to ${endpoint}` : ""}.${docs}`.replace(/\s+/g, " ").trim();
}

/**
 * Fill gaps in `rows` from each source's JSDoc + the shared vocabulary. Mutates and returns
 * `rows`. Never overrides a value the overlay will set (overlay runs after). Idempotent.
 */
export async function enrichDocs(rows: CatalogRows): Promise<CatalogRows> {
  const files = await keyToFile();
  const cache = new Map<string, Harvested>();

  for (const s of rows.sources) {
    const url = files.get(s.source);
    if (!url) continue;
    const dtKeys = rows.datatypes.filter((d) => d.source === s.source).map((d) => d.datatype);
    let h = cache.get(s.source);
    if (!h) {
      try {
        h = harvest(await readFile(url, "utf8"), dtKeys);
      } catch {
        h = { moduleDesc: "", datatypeDesc: new Map() };
      }
      cache.set(s.source, h);
    }

    // Source description: jsdoc > structured (first non-empty).
    if (h.moduleDesc) {
      s.description = h.moduleDesc;
      s.desc_source = "jsdoc";
    }

    // Variables: derive from all available text (module desc + datatype keys + harvested
    // datatype descriptions + the structured description). Only fill when currently empty.
    if (s.variables.length === 0) {
      const corpus = [
        s.description,
        h.moduleDesc,
        ...dtKeys,
        ...[...h.datatypeDesc.values()],
      ].join(" ");
      const derived = deriveVariables(corpus);
      if (derived.length) {
        s.variables = derived;
        s.vars_source = "derived";
      }
    }
  }

  for (const d of rows.datatypes) {
    const h = cache.get(d.source);
    const jsdoc = h?.datatypeDesc.get(d.datatype) ?? "";
    if (jsdoc) {
      d.description = jsdoc;
      d.desc_source = "jsdoc";
    } else if (!d.description) {
      d.description = synthDatatype(d.source, d.datatype, d.endpoint, d.http_method, d.response_format, d.doc_url);
      d.desc_source = "synthesized";
    }
  }

  return rows;
}
