// A data source keeps its live checks in its definition (SourceDef.sweep): the sweep spec built
// from them (sweep/specs/from-definitions.ts) names only the datatypes and params the definition
// has. The template a new source is copied from is held to it, so a copy starts out right. The
// checks themselves run in test/datasource-catalog.test.ts (discovery) and the live sweep.

import { test } from "node:test";
import assert from "node:assert/strict";
import { specFromDefinition, SPEC_ERRORS } from "../sweep/specs/from-definitions.ts";
import { eccc } from "../src/sources/defs/_template.ts";

test("the template for a data source builds a sweep spec of its own datatypes and params", () => {
  const spec = specFromDefinition(eccc);
  assert.ok(spec.find?.length, "the template gives find_datasource searches");
  assert.deepEqual(spec.endpoints.map((e) => e.datatype).sort(), eccc.datatypes.map((d) => d.datatype).sort(), "every datatype of the template is checked live");
  for (const ep of spec.endpoints) {
    const dt = eccc.datatypes.find((d) => d.datatype === ep.datatype)!;
    assert.deepEqual(ep.params.map((p) => p.name), dt.params.map((p) => p.name));
    assert.ok(Object.keys(ep.baseline).length, `${ep.datatype} has a known-good request`);
  }
});

test("a sweep naming a param the datatype lacks is refused, saying which", () => {
  const bad = { ...eccc, sweep: { datatypes: { "hydrometric-stations": { baseline: { station: "02HA003" } } } } };
  assert.throws(() => specFromDefinition(bad), /hydrometric-stations: the sweep's baseline gives 'station', which is not a param of the datatype/);
});

test("every source's sweep names only its own datatypes and params", () => {
  assert.deepEqual(SPEC_ERRORS, [], `fix the sweep field of: ${SPEC_ERRORS.join("; ")}`);
});
