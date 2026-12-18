// list_geo_ops's search as a caller gets it (src/geo/find.ts findOps): the keyword
// search and the words a query shares with each op, put together. How they are put together is
// tested first. Then every query of the six sets is scored as geo-search.test.ts scores the
// keyword search alone, and held to its recorded result in
// sweep/baseline-geo-search-words.json; GEO_SEARCH_UPDATE=1 accepts a new state.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { findOps, searchOps, WORDS_CAP } from "../src/geo/find.ts";
import { wordRanker } from "../src/gateway/search.ts";
import { listedOps, opChanges, withoutRemoved } from "./geo-ops.ts";
import { QUERIES, type GeoQuery } from "./geo-queries.ts";
import { HELD_OUT } from "./geo-queries-heldout.ts";
import { GDAL_HELD_OUT } from "./geo-queries-gdal.ts";
import { HELD_OUT_3 } from "./geo-queries-heldout-3.ts";
import { HELD_OUT_4 } from "./geo-queries-heldout-4.ts";
import { HELD_OUT_5 } from "./geo-queries-heldout-5.ts";

const ops = await listedOps();
// An op taken out in the service's ops/removed.mjs is left out of what a query expects.
const { ours, gdal, removed } = await opChanges();
// With ops added as files or taken out, every op's rank can move a little, since the search weighs a
// word by how many ops have it: a query is then held to finding its op in the top five, and a move
// within them is reported, not failed. With none, as the repository ships, a query is held to its
// recorded rank too.
const opsChanged = ours.length + gdal.length + Object.keys(removed).length > 0;

const lexicalIds = (query: string) => {
  const f = searchOps(ops, query, 40);
  return [...f.keyword, ...f.group, ...f.other].map((h) => h.descriptor.id);
};

test("a keyword of its own puts an op first, and the words add at most five of their own", () => {
  const found = findOps(ops, "delineate a watershed", 40);
  assert.deepEqual([found.rows[0].op.id, found.rows[0].match], ["raster.watershed", "keyword"]);
  // Every op the keyword search finds is there as it found it.
  const lexical = lexicalIds("delineate a watershed");
  for (const id of lexical) assert.ok(found.rows.some((r) => r.op.id === id && ["keyword", "group", "other"].includes(r.match)), id);
  // The words' own share a word with the query, and say which.
  const byWords = found.rows.filter((r) => r.match === "words");
  assert.ok(byWords.length <= WORDS_CAP);
  for (const r of byWords) assert.ok(r.matched.length && r.matched.every((w) => ["delineate", "watershed"].includes(w)), `${r.op.id}: ${r.matched}`);
  assert.equal(new Set(found.rows.map((r) => r.op.id)).size, found.rows.length, "no op twice");
  assert.equal(found.rows.length, lexical.length + byWords.length);
});

test("a task in words no keyword has is found by the words it shares with an op", () => {
  // No keyword phrase of raster.fillSinks is in this, and its words are: "pits", "dem".
  const query = "my dem has pits in it";
  assert.ok(!searchOps(ops, query, 40).keyword.some((h) => h.descriptor.id === "raster.fillSinks"));
  const found = findOps(ops, query, 40);
  const fill = found.rows.find((r) => r.op.id === "raster.fillSinks");
  assert.ok(fill && found.rows.indexOf(fill) < 5, `raster.fillSinks is at ${found.rows.findIndex((r) => r.op.id === "raster.fillSinks")}: ${found.rows.slice(0, 5).map((r) => r.op.id)}`);
  assert.ok(fill.matched.includes("pits"), fill.matched.join(", "));
});

test("with no word of any op in the query, nothing comes back", () => {
  assert.deepEqual(searchOps(ops, "qqq zzz", 40), { keyword: [], group: [], other: [], moreOther: 0 });
  assert.deepEqual(findOps(ops, "qqq zzz", 40), { rows: [], moreOther: 0 });
});

test("an op asked for by name is all that comes back", () => {
  for (const name of ["raster.watershed", "watershed", "gdal.raster.slope"]) {
    const found = findOps(ops, name, 40);
    assert.ok(found.rows.length >= 1 && found.rows.every((r) => r.match === "keyword" && r.op.id.endsWith(name.split(".").pop()!)), `${name}: ${found.rows.map((r) => r.op.id)}`);
  }
});

test("the word ranking leaves out words of asking, small numbers and the unit after one", () => {
  const texts = [
    "filter: keep the features a WHERE clause selects",
    "mask: keep the cells in a range, e.g. above 500 m",
    "reproject: to another CRS, e.g. EPSG 4326",
    "ttest: Student's t test for two means",
  ];
  const rank = wordRanker(texts);
  const found = (query: string) => rank(query).map((r) => [r.at, r.matched]);
  // "where", "does", "go", "15" and "m" are in the texts or could be, and say nothing of a task.
  assert.deepEqual(found("where does the water go"), []);
  assert.deepEqual(found("taller than 15 m"), []);
  assert.deepEqual(found("I don't know"), [], "the t of don't is not the t of a t test");
  // A long number may be a code, and a letter that follows no number a name.
  assert.deepEqual(found("epsg 4326"), [[2, ["epsg", "4326"]]]);
  assert.deepEqual(found("t test"), [[3, ["t", "test"]]]);
  // What is left is what is matched.
  assert.deepEqual(found("where are the cells above 500 m"), [[1, ["cells", "above"]]]);
});

// ── every query ─────────────────────────────────────────────────────────────────

const TOP = 5;
const BASELINE = fileURLToPath(new URL("../sweep/baseline-geo-search-words.json", import.meta.url));
const update = process.env.GEO_SEARCH_UPDATE === "1";

interface Score {
  /** 1 when a `must` op is in the top 5; for a query no op answers, 1 when no op is matched by a keyword or a group. */
  found: number;
  /** 1 / the rank of the first `must` op; 0 when none is returned. */
  first?: number;
  top: string[];
}
const baseline: Record<string, Score> = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : {};
const results: Record<string, Score> = {};

function score(q: GeoQuery): Score {
  const { rows } = findOps(ops, q.query, 40);
  const ranked = rows.map((r) => r.op.id);
  const top = ranked.slice(0, TOP);
  if (q.none) return { found: rows.some((r) => r.match === "keyword" || r.match === "group") ? 0 : 1, top };
  const at = ranked.findIndex((id) => q.must.includes(id));
  return { found: at >= 0 && at < TOP ? 1 : 0, first: at < 0 ? 0 : Math.round((1 / (at + 1)) * 1000) / 1000, top };
}

after(() => {
  for (const [set, prefix] of [["tuning", "tuning: "], ["first held-out, tuning since 2026-10-09", "held-out: "], ["GDAL held-out, tuning since 2026-10-09", "gdal held-out: "], ["third held-out, tuning since 2026-10-09", "held-out 3: "], ["fourth held-out, tuning since 2026-10-09", "held-out 4: "], ["held-out", "held-out 5: "]] as const) {
    const scores = Object.entries(results).filter(([k]) => k.startsWith(prefix)).map(([, s]) => s);
    if (!scores.length) continue;
    const fits = scores.filter((s) => s.first !== undefined), none = scores.filter((s) => s.first === undefined);
    console.log(
      `geo search by keyword and words, ${set}: ${fits.length} queries with an answer, ${fits.filter((s) => s.found).length} found in the top ${TOP}, ` +
        `${fits.filter((s) => s.first === 1).length} first; ${none.length} with no answer, ${none.filter((s) => s.found).length} with no op matched by keyword`
    );
  }
  if (update && Object.keys(results).length) {
    const sorted = Object.fromEntries(Object.keys(results).sort().map((k) => [k, results[k]]));
    writeFileSync(BASELINE, JSON.stringify(sorted, null, 2) + "\n");
  }
});

for (const [set, queries] of [["tuning", QUERIES], ["held-out", HELD_OUT], ["gdal held-out", GDAL_HELD_OUT], ["held-out 3", HELD_OUT_3], ["held-out 4", HELD_OUT_4], ["held-out 5", HELD_OUT_5]] as const) {
  for (const q of queries) {
    const key = `${set}: ${q.query}`;
    test(`search by keyword and words '${key}'`, (t) => {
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
