// Every domain spec the sweep and the catalog test run: the ones written for the sources that come
// with HydroMCP (written.ts), then the specs of the sources that keep their checks in their
// definition (from-definitions.ts). A source taken out in src/sources/removed.ts is left out.

import type { DomainSpec } from "../lib/spec.ts";
import { WRITTEN_DOMAINS } from "./written.ts";
import { DEFINITION_SPECS, DEFINITIONS_DOMAIN } from "./from-definitions.ts";

for (const spec of DEFINITION_SPECS) {
  if (WRITTEN_DOMAINS.some((d) => d.sources.some((s) => s.source === spec.source))) throw new Error(`${spec.source} has a sweep spec both in sweep/specs/ and in its definition.`);
}

export const DOMAINS: DomainSpec[] = [
  ...WRITTEN_DOMAINS,
  ...(DEFINITION_SPECS.length ? [{ domain: DEFINITIONS_DOMAIN, sources: DEFINITION_SPECS }] : []),
];
