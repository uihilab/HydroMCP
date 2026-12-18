// Geo-op search eval, the keyword search alone: every query of the tuning set
// (geo-queries.ts), the four sets that were held out until 2026-10-09 (geo-queries-heldout.ts,
// geo-queries-gdal.ts for GDAL's algorithms, geo-queries-heldout-3.ts, geo-queries-heldout-4.ts)
// and the held-out set (geo-queries-heldout-5.ts) goes through the search list_geo_ops runs, over the op
// descriptors as the service serves them (read from its source, so no service is needed).
// Scored as found@5 (one of the `must` ops in the top 5), the reciprocal rank of the first
// `must` op, and for a `none` query whether nothing came back.
//
// The recorded state lives in sweep/baseline-geo-search.json. A query that scores worse than
// its baseline fails; one that scores better passes and is reported. Accept the new state with
// GEO_SEARCH_UPDATE=1 npm test.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { searchOps } from "../src/geo/find.ts";
import { listedOps, opChanges, withoutRemoved } from "./geo-ops.ts";
import { QUERIES, type GeoQuery } from "./geo-queries.ts";
import { HELD_OUT } from "./geo-queries-heldout.ts";
import { GDAL_HELD_OUT } from "./geo-queries-gdal.ts";
import { HELD_OUT_3 } from "./geo-queries-heldout-3.ts";
import { HELD_OUT_4 } from "./geo-queries-heldout-4.ts";
import { HELD_OUT_5 } from "./geo-queries-heldout-5.ts";

const TOP = 5;
const BASELINE = fileURLToPath(new URL("../sweep/baseline-geo-search.json", import.meta.url));
const update = process.env.GEO_SEARCH_UPDATE === "1";

interface Score {
  /** 1 when a `must` op is in the top 5 (for a `none` query, when nothing came back). */
  found: number;
  /** 1 / the rank of the first `must` op; 0 when none is returned. */
  first?: number;
  top: string[];
}

const baseline: Record<string, Score> = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : {};
const results: Record<string, Score> = {};
const ops = await listedOps();
// An op taken out in the service's ops/removed.mjs is left out of what a query expects.
const { ours, gdal, removed } = await opChanges();
// With ops added as files or taken out, every op's rank can move a little, since the search weighs a
// word by how many ops have it: a query is then held to finding its op in the top five, and a move
// within them is reported, not failed. With none, as the repository ships, a query is held to its
// recorded rank too.
const opsChanged = ours.length + gdal.length + Object.keys(removed).length > 0;

function score(q: GeoQuery): Score {
  const hits = searchOps(ops, q.query, 40);
  const ranked = [...hits.keyword, ...hits.group, ...hits.other].map((h) => h.descriptor.id);
  const top = ranked.slice(0, TOP);
  if (q.none) return { found: ranked.length === 0 ? 1 : 0, top };
  const at = ranked.findIndex((id) => q.must.includes(id));
  return { found: top.some((id) => q.must.includes(id)) ? 1 : 0, first: at < 0 ? 0 : Math.round((1 / (at + 1)) * 1000) / 1000, top };
}

after(() => {
  for (const [set, prefix] of [["tuning", "tuning: "], ["first held-out, tuning since 2026-10-09", "held-out: "], ["GDAL held-out, tuning since 2026-10-09", "gdal held-out: "], ["third held-out, tuning since 2026-10-09", "held-out 3: "], ["fourth held-out, tuning since 2026-10-09", "held-out 4: "], ["held-out", "held-out 5: "]] as const) {
    const scores = Object.entries(results).filter(([k]) => k.startsWith(prefix)).map(([, s]) => s);
    if (!scores.length) continue;
    const fits = scores.filter((s) => s.first !== undefined), none = scores.filter((s) => s.first === undefined);
    const mrr = fits.reduce((a, s) => a + (s.first ?? 0), 0) / (fits.length || 1);
    console.log(
      `geo search, ${set}: ${fits.length} queries with an answer, ${fits.filter((s) => s.found).length} found in the top ${TOP}, ` +
        `${fits.filter((s) => s.first === 1).length} first, MRR ${mrr.toFixed(3)}; ${none.length} with no answer, ${none.filter((s) => s.found).length} returned nothing`
    );
  }
  if (update) {
    const sorted = Object.fromEntries(Object.keys(results).sort().map((k) => [k, results[k]]));
    writeFileSync(BASELINE, JSON.stringify(sorted, null, 2) + "\n");
  }
});

test("every query's `must` names listed ops", () => {
  const ids = new Set(ops.map((o) => o.id));
  const unknown = [...QUERIES, ...HELD_OUT, ...GDAL_HELD_OUT, ...HELD_OUT_3, ...HELD_OUT_4, ...HELD_OUT_5].flatMap((q) => q.must.filter((id) => !ids.has(id) && !(id in removed)).map((id) => `${q.query}: ${id}`));
  assert.deepEqual(unknown, []);
});

for (const [set, queries] of [["tuning", QUERIES], ["held-out", HELD_OUT], ["gdal held-out", GDAL_HELD_OUT], ["held-out 3", HELD_OUT_3], ["held-out 4", HELD_OUT_4], ["held-out 5", HELD_OUT_5]] as const) {
  for (const q of queries) {
    const key = `${set}: ${q.query}`;
    test(`search '${key}'`, (t) => {
      const r = withoutRemoved(q, removed);
      if (r.skip) return;
      const s = score(r.q);
      results[key] = s;
      const b = baseline[key];
      if (update || !b || r.touched) return;
      const worse: string[] = [];
      if (s.first !== undefined && b.first !== undefined && s.first < b.first && opsChanged && s.found >= b.found) t.diagnostic(`moved within the top ${TOP}: first at 1/${b.first ? Math.round(1 / b.first) : "none"} → 1/${s.first ? Math.round(1 / s.first) : "none"}`);
      else if (s.first !== undefined && b.first !== undefined && s.first < b.first) worse.push(`first at 1/${b.first ? Math.round(1 / b.first) : "none"} → 1/${s.first ? Math.round(1 / s.first) : "none"} (top: ${s.top.join(", ")})`);
      if (s.found < b.found) worse.push(`found ${b.found} → ${s.found} (top: ${s.top.join(", ") || "nothing"}; must: ${q.must.join(", ") || "nothing"})`);
      assert.ok(!worse.length, worse.join("; "));
    });
  }
}
