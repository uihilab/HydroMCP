// The discovery tools against the vendor specs in sweep/specs/ (local: Postgres only).
// For each spec'd endpoint, describe_datasource must offer exactly the params the vendor
// documents, with the vendor's required flags and enum values, and hide retired
// endpoints; find_datasource must surface each source for the queries its spec lists.
//
// Known mismatches are recorded in sweep/baseline-catalog.json and reported as TODO, so
// this file fails only when a check that used to pass breaks. After fixing the catalog,
// accept the new state with CATALOG_UPDATE=1 npm test.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DOMAINS } from "../sweep/specs/index.ts";
import { DEFINITIONS_DOMAIN } from "../sweep/specs/from-definitions.ts";
import { startHarness, type Harness } from "../sweep/lib/harness.ts";
import type { EndpointSpec, SourceSpec } from "../sweep/lib/spec.ts";

const BASELINE = fileURLToPath(new URL("../sweep/baseline-catalog.json", import.meta.url));
const baseline: Record<string, string> = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : {};
const update = process.env.CATALOG_UPDATE === "1";
const results: Record<string, string> = {};

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h?.close();
  if (update) {
    const next = { ...baseline, ...results };
    writeFileSync(BASELINE, JSON.stringify(Object.fromEntries(Object.keys(next).sort().map((k) => [k, next[k]])), null, 2) + "\n");
  }
});

/** A check whose failures are judged against the catalog baseline; a `strict` one (a source whose
 *  checks are kept in its definition) must pass, with no recorded result to fall back on. */
function check(id: string, fn: () => Promise<void>, strict = false): void {
  test(id, async (t) => {
    try {
      await fn();
      results[id] = "PASS";
    } catch (e) {
      results[id] = "FAIL";
      if ((strict || baseline[id] === "PASS") && !update) throw e;
      t.todo(baseline[id] === "FAIL" ? "known catalog mismatch" : "new check, no baseline yet");
      throw e;
    }
  });
}

const call = async (name: string, args: Record<string, unknown>) => {
  const r = (await h.client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: any; content?: { text: string }[] };
  return r;
};

function checkEndpoint(src: SourceSpec, ep: EndpointSpec, strict = false): void {
  const id = `${src.source}/${ep.datatype}`;

  if (ep.status === "retired" || ep.status === "not-retrieval" || ep.status === "unsupported") {
    check(`${id}: ${ep.status} endpoint is hidden from discovery`, async () => {
      const r = await call("describe_datasource", { source: src.source });
      const listed = (r.structuredContent?.datatypes ?? []).map((d: any) => d.datatype);
      assert.ok(!listed.includes(ep.datatype), `${ep.datatype} is still listed (${ep.note ?? "retired"})`);
    }, strict);
    return;
  }

  check(`${id}: params match the vendor spec`, async () => {
    const r = await call("describe_datasource", { source: src.source, datatype: ep.datatype });
    assert.ok(!r.isError, r.content?.[0]?.text);
    const catalog: any[] = r.structuredContent?.params ?? [];
    const byName = new Map(catalog.map((p) => [p.name, p]));
    const problems: string[] = [];
    for (const p of ep.params) {
      const c = byName.get(p.name);
      if (!c) {
        problems.push(`missing ${p.name}`);
        continue;
      }
      if (Boolean(c.required) !== Boolean(p.required)) problems.push(`${p.name} required=${c.required}, vendor says ${Boolean(p.required)}`);
      if (p.enum) {
        const have = new Set<string>(c.allowed ?? []);
        const want = new Set(p.enum);
        const lacking = p.enum.filter((v) => !have.has(v));
        const extra = [...have].filter((v) => !want.has(v));
        if (!c.allowed?.length) problems.push(`${p.name} has no allowed list; vendor enum ${p.enum.join("|")}`);
        else if (lacking.length || extra.length) {
          problems.push(`${p.name} allowed ${lacking.length ? `lacks ${lacking.join("|")}` : ""}${extra.length ? ` has extra ${extra.join("|")}` : ""}`.trim());
        }
      }
    }
    const specNames = new Set(ep.params.map((p) => p.name));
    for (const c of catalog) if (!specNames.has(c.name)) problems.push(`undocumented ${c.name}`);
    if (problems.length) assert.fail(problems.join("; "));
  }, strict);
}

for (const d of DOMAINS) {
  const strict = d.domain === DEFINITIONS_DOMAIN;
  for (const src of d.sources) {
    for (const ep of src.endpoints) checkEndpoint(src, ep, strict);
    for (const q of src.find ?? []) {
      const within = q.within ?? 5;
      check(`${src.source}: find_datasource '${q.variable}'${q.region ? ` in ${q.region}` : ""} ranks it in the top ${within}`, async () => {
        const r = await call("find_datasource", { variable: q.variable, region: q.region });
        const ranked: string[] = (r.structuredContent?.candidates ?? []).map((c: any) => c.source);
        const at = ranked.indexOf(src.source);
        assert.ok(at >= 0 && at < within, `rank ${at < 0 ? "none" : at + 1}; got ${ranked.slice(0, within + 2).join(", ")}`);
      }, strict);
    }
  }
}
