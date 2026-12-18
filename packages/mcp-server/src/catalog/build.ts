// The full catalog pipeline, in one place so every seeding path (seed-catalog, the tests,
// the sweep) builds the same catalog:
//   generate (HydroLang introspection) → enrichDocs (JSDoc prose) → applyOverlay (curated)
//   → applyDefinitions (sources with endpoint definitions) → executable flags (registry).

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CatalogRows, VariableRow, VocabStatus } from "./generate.ts";
import { QUANTITIES, labelOf, type QuantityDef, type StandardName } from "../lib/standard-names.ts";
import { generateCatalog } from "./generate.ts";
import { enrichDocs } from "./enrich.ts";
import { applyOverlay } from "./overlay.ts";
import { applyDefinitions } from "./definitions.ts";
import { SOURCE_DEFS } from "../sources/index.ts";
import { REMOVED_SOURCES } from "../sources/removed.ts";
import { EXECUTABLE_SOURCES } from "../retrievers/registry.ts";
import { DOMAINS } from "../../sweep/specs/index.ts";

export async function buildCatalogRows(): Promise<CatalogRows> {
  const rows = applyDefinitions(applyOverlay(await enrichDocs(await generateCatalog())), SOURCE_DEFS);
  // A source taken out in sources/removed.ts leaves the catalog too, HydroLang's own row of it included.
  const out = (r: { source: string }) => !(r.source in REMOVED_SOURCES);
  if (Object.keys(REMOVED_SOURCES).length) {
    rows.sources = rows.sources.filter(out);
    rows.datatypes = rows.datatypes.filter(out);
    rows.params = rows.params.filter(out);
    if (rows.vocabulary) rows.vocabulary = rows.vocabulary.filter(out);
  }
  // The retriever registry is the single source of truth for executability; mirror it onto
  // the catalog's display flag so find/describe match what retrieve_data will run.
  const exec = new Set(EXECUTABLE_SOURCES);
  for (const s of rows.sources) s.executable = exec.has(s.source);
  rows.variables = variableRows();
  const outcomes = sweepOutcomes();
  for (const v of rows.vocabulary ?? []) v.status = vocabStatus(outcomes[v.case_id]);
  // The example request describe_datasource shows: the live sweep's known-good request
  // where the sweep has one, marked verified when it passed the last run.
  const known = sweepBaselines();
  for (const d of rows.datatypes) {
    const base = known.get(`${d.source}/${d.datatype}`);
    if (base) d.example = JSON.stringify(base);
    d.example_status = d.example ? (outcomes[`${d.source}/${d.datatype}/baseline`] === "PASS" ? "verified" : "unverified") : null;
  }
  return rows;
}

/** Each live endpoint's known-good request from the sweep specs, by `source/datatype`. */
function sweepBaselines(): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const domain of DOMAINS)
    for (const s of domain.sources)
      for (const ep of s.endpoints) if ((ep.status ?? "live") === "live") out.set(`${s.source}/${ep.datatype}`, ep.baseline);
  return out;
}

/** The variable table's rows, from lib/standard-names.ts. */
function variableRows(): VariableRow[] {
  return (Object.keys(QUANTITIES) as StandardName[]).map((key) => {
    const q = QUANTITIES[key] as QuantityDef;
    return { key, label: labelOf(key), aliases: q.aliases ?? [], cf_standard_name: q.cf ?? null, units: q.canonicalUnits ?? null };
  });
}

/** The live sweep's recorded outcome per case (sweep/baseline.json), when it's there. */
function sweepOutcomes(): Record<string, string> {
  const path = fileURLToPath(new URL("../../sweep/baseline.json", import.meta.url));
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, string>) : {};
}

/**
 * A vocabulary entry's status from its sweep case: a pass with data makes it active; a
 * lasting failure (a 4xx, an error body, a refused or ignored value) retires it; an empty
 * pass (USGS answers an unknown parameter code with nothing, too), an outage, a missing key
 * or no run yet leave it unverified.
 */
export function vocabStatus(outcome: string | undefined): VocabStatus {
  if (outcome === "PASS") return "active";
  if (outcome && /^FAIL:(http-4xx|upstream-error-body|catalog-rejected|adapter-rejected|param-ignored|empty|other)$/.test(outcome)) return "retired";
  return "unverified";
}
