// The sweep specs of the sources whose live checks are kept in their definition
// (SourceDef.sweep, src/sources/types.ts): the searches and known-good requests come from it, and
// each endpoint's params from the datatype's own, so the spec cannot drift from the definition.

import type { SourceDef } from "../../src/sources/types.ts";
import type { ParamSpec, SourceSpec } from "../lib/spec.ts";
import { SOURCE_DEFS } from "../../src/sources/index.ts";

export function specFromDefinition(def: SourceDef): SourceSpec {
  const sweep = def.sweep!;
  for (const dt of Object.keys(sweep.datatypes)) {
    const datatype = def.datatypes.find((d) => d.datatype === dt);
    if (!datatype) throw new Error(`${def.source}: sweep names datatype '${dt}', which the definition does not have.`);
    const names = new Set(datatype.params.map((p) => p.name));
    const { baseline, reject = [] } = sweep.datatypes[dt];
    for (const [what, params] of [["baseline", baseline], ...reject.map((r) => [`reject ${r.id}`, r.params] as const)] as const) {
      for (const name of Object.keys(params)) if (!names.has(name)) throw new Error(`${def.source}/${dt}: the sweep's ${what} gives '${name}', which is not a param of the datatype.`);
    }
  }
  return {
    source: def.source,
    ...(def.auth && !def.auth.optional ? { requiresKey: true } : {}),
    ...(sweep.find ? { find: sweep.find } : {}),
    ...(sweep.hosts ? { hosts: sweep.hosts } : {}),
    endpoints: def.datatypes
      .filter((dt) => sweep.datatypes[dt.datatype])
      .map((dt) => {
        const s = sweep.datatypes[dt.datatype];
        const params: ParamSpec[] = dt.params.map((p) => ({
          name: p.name,
          ...(p.required ? { required: true } : {}),
          ...(p.allowed ? { enum: p.allowed } : {}),
          ...(p.example !== undefined ? { example: p.example } : {}),
          // A value the source rewrites, or sends under another name or outside the URL, is not
          // looked for verbatim in the request.
          ...(p.encode || p.as || (p.in && p.in !== "query" && p.in !== "path") ? { echo: false as const, note: "rewritten or sent outside the URL by the definition" } : {}),
        }));
        return {
          datatype: dt.datatype,
          endpoint: dt.url,
          docs: dt.doc_url ? [dt.doc_url] : [],
          params,
          baseline: s.baseline,
          ...(s.reject ? { extra: s.reject.map((r) => ({ ...r, expect: "reject" as const })) } : {}),
          ...(s.timeoutMs ? { timeoutMs: s.timeoutMs } : {}),
        };
      }),
  };
}

/** The domain of the sources whose checks are kept in their definition: their checks are held
 *  to pass outright, with no recorded result to fall back on (the catalog test and the sweep). */
export const DEFINITIONS_DOMAIN = "definitions";

/** Why a source's sweep could not be built (a datatype or param it names that the definition
 *  lacks). Its checks are left out, so the server still starts and seeds the catalog;
 *  test/added-sources.test.ts fails on each, and the sweep refuses to run. */
export const SPEC_ERRORS: string[] = [];

export const DEFINITION_SPECS: SourceSpec[] = SOURCE_DEFS.filter((d) => d.sweep).flatMap((d) => {
  try {
    return [specFromDefinition(d)];
  } catch (e) {
    SPEC_ERRORS.push((e as Error).message);
    return [];
  }
});
