// Reply-size standard for find_datasource and describe_datasource: every
// describe reply in the catalog, and find's reply for the discovery query set, stays inside
// a fixed length range, so an agent's context isn't flooded by one long vocabulary and a
// reply is never so thin it can't be acted on. Also checks describe's `variable` filter.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startHarness, type Harness } from "../sweep/lib/harness.ts";
import { SOURCE_DEFS } from "../src/sources/index.ts";
import { isDatatypeExecutable } from "../src/retrievers/registry.ts";
import { QUERIES } from "./discovery-queries.ts";

/** [min, max] characters of each reply's text. The standard itself is per line (one
 *  capped line per datatype, param and hit: see DESC_MAX and friends in datasource.ts);
 *  these ranges are the net for the largest sources (aemet's 23 datatypes, each with its time span; wqp's 24 params). */
const RANGE = {
  datatypeList: [120, 5000],
  params: [120, 3000],
  find: [80, 3000],
} as const;

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

const text = async (name: string, args: Record<string, unknown>): Promise<string> => {
  const r = (await h.client.callTool({ name, arguments: args })) as { content: { text: string }[] };
  return r.content[0].text;
};

const outside = (len: number, [min, max]: readonly [number, number]) => len < min || len > max;

test("describe replies stay inside the length range, for every source and datatype", async () => {
  const bad: string[] = [];
  for (const d of SOURCE_DEFS) {
    const list = await text("describe_datasource", { source: d.source });
    if (outside(list.length, RANGE.datatypeList)) bad.push(`${d.source} list: ${list.length}`);
    for (const dt of d.datatypes) {
      const t = await text("describe_datasource", { source: d.source, datatype: dt.datatype });
      if (outside(t.length, RANGE.params)) bad.push(`${d.source}/${dt.datatype}: ${t.length}`);
    }
  }
  assert.deepEqual(bad, [], `outside ${JSON.stringify(RANGE)}`);
});

test("every executable datatype's describe ends with an example call the catalog accepts", async () => {
  const bad: string[] = [];
  for (const d of SOURCE_DEFS) {
    for (const dt of await h.ctx.catalog.datatypes(d.source)) {
      if (!isDatatypeExecutable(d.source, dt.datatype)) continue;
      const t = await text("describe_datasource", { source: d.source, datatype: dt.datatype });
      const m = /retrieve_data\(source="[^"]+", datatype="[^"]+", params=(\{.*\})\)$/m.exec(t);
      if (!m) {
        bad.push(`${d.source}/${dt.datatype}: no example call`);
        continue;
      }
      const v = await h.ctx.catalog.validate(d.source, dt.datatype, JSON.parse(m[1]));
      if (!v.ok) bad.push(`${d.source}/${dt.datatype}: ${v.errors.join("; ")}`);
    }
  }
  assert.deepEqual(bad, []);
});

test("find replies stay inside the length range for the discovery query set", async () => {
  const bad: string[] = [];
  for (const q of QUERIES) {
    const t = await text("find_datasource", { variable: q.variable, ...(q.region ? { region: q.region } : {}), ...(q.resolution ? { resolution: q.resolution } : {}) });
    if (outside(t.length, RANGE.find)) bad.push(`'${q.variable}' ${q.region ?? ""}: ${t.length}`);
  }
  assert.deepEqual(bad, []);
});

test("describe variable filter: datatypes mentioning it, and matching allowed values", async () => {
  const list = await text("describe_datasource", { source: "usgs", variable: "water quality" });
  assert.match(list, /samples/);
  assert.doesNotMatch(list, /\n {2}instant-values /, "a datatype not mentioning the variable is left out");
  const none = await text("describe_datasource", { source: "usgs", variable: "zzz nothing" });
  assert.match(none, /none mentions 'zzz nothing'/);

  // Allowed values that are vendor codes (TMP_2maboveground) don't name the variable, so
  // nothing matches yet and the full list stays: mapping codes to variables is the
  // vocabulary work. The narrowing itself is unit-level here.
  const aorc = await text("describe_datasource", { source: "aorc", datatype: "point-data", variable: "temperature" });
  assert.match(aorc, /allowed: APCP_surface\|/);
});

test("find flags a place it doesn't recognize, so the caller can retry with its state or country", async () => {
  const r = (await h.client.callTool({ name: "find_datasource", arguments: { variable: "rainfall", region: "Des Moines" } })) as {
    content: { text: string }[];
    structuredContent?: { regionRecognized?: boolean };
  };
  assert.equal(r.structuredContent?.regionRecognized, false);
  assert.match(r.content[0].text, /isn't a region I recognize, so the results are NOT limited to it/);
  const known = (await h.client.callTool({ name: "find_datasource", arguments: { variable: "rainfall", region: "Iowa" } })) as {
    structuredContent?: { regionRecognized?: boolean };
  };
  assert.equal(known.structuredContent?.regionRecognized, true);
});
