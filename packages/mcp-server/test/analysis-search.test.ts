// Analysis-search eval: every query of the two tuning sets (analysis-queries.ts,
// analysis-queries-2.ts) and of the held-out set (analysis-queries-heldout.ts) goes through the real list_analysis_functions
// tool, scored as recall@5 (the share of `must` functions in the top 5), the reciprocal rank of
// the first `must` function (1 when it is first, 1/2 when second: recall@5 cannot see a wrong
// function put first), violations (`mustNot` functions in the top 5), and for a `none` query
// whether nothing came back. A `none` query that gets functions is also recorded as told or not:
// told when the reply's note says no keyword matched and none of them may do the task.
//
// The recorded state lives in sweep/baseline-analysis-search.json. A query that scores worse
// than its baseline fails; one that scores better passes and is reported. Accept the new state
// with ANALYSIS_SEARCH_UPDATE=1 npm test.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { QUERIES, type AnalysisQuery } from "./analysis-queries.ts";
import { QUERIES_2 } from "./analysis-queries-2.ts";
import { HELD_OUT } from "./analysis-queries-heldout.ts";
import { ADDED_FUNCTIONS } from "../src/hydromcp/added.ts";

const TOP = 5;
const BASELINE = fileURLToPath(new URL("../sweep/baseline-analysis-search.json", import.meta.url));
const update = process.env.ANALYSIS_SEARCH_UPDATE === "1";

interface Score {
  recall: number;
  /** 1 / the rank of the first `must` function; 0 when none is returned. */
  first?: number;
  violations: string[];
  top: string[];
  /** For a `none` query that got functions: whether the reply said none may do the task. */
  told?: boolean;
}

const full = (id: string): string => (id.includes(":") ? id : `hydrolang:analyze.${id}`);
const baseline: Record<string, Score> = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : {};
const results: Record<string, Score> = {};

let ctx: ServerContext;
let client: Client;
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "search-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "search-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
  for (const [set, prefix] of [["tuning", "tuning: "], ["tuning-2", "tuning-2: "], ["held-out", "held-out: "]] as const) {
    const scores = Object.entries(results).filter(([k]) => k.startsWith(prefix)).map(([, s]) => s);
    if (!scores.length) continue;
    const mean = scores.reduce((a, s) => a + s.recall, 0) / scores.length;
    const violations = scores.reduce((a, s) => a + s.violations.length, 0);
    const missed = scores.filter((s) => s.recall < 1).length;
    const ranked = scores.filter((s) => s.first !== undefined);
    const mrr = ranked.reduce((a, s) => a + (s.first ?? 0), 0) / (ranked.length || 1);
    const told = scores.filter((s) => s.told !== undefined);
    console.log(
      `analysis search, ${set}: ${scores.length} queries, mean recall@${TOP} ${mean.toFixed(3)}, ${missed} short of 1, MRR ${mrr.toFixed(3)}, ${violations} violation(s); ` +
        `${told.length} that nothing answers got functions, ${told.filter((s) => s.told).length} of them told none may do the task`
    );
  }
  if (update) {
    const sorted = Object.fromEntries(Object.keys(results).sort().map((k) => [k, results[k]]));
    writeFileSync(BASELINE, JSON.stringify(sorted, null, 2) + "\n");
  }
});

// Functions added as files in src/hydromcp/functions/: left out of what the queries are scored on,
// which is the functions that come with HydroMCP.
const ADDED_IDS = new Set(ADDED_FUNCTIONS.map((fn) => `hydromcp:${fn.name}`));

async function score(q: AnalysisQuery): Promise<Score> {
  const r = (await client.callTool({ name: "list_analysis_functions", arguments: { filter: q.query } })) as {
    structuredContent?: { functions?: { id: string }[]; note?: string };
  };
  const ranked = (r.structuredContent?.functions ?? []).map((f) => f.id).filter((id) => !ADDED_IDS.has(id));
  const top = ranked.slice(0, TOP);
  const must = q.must.map(full);
  const recall = q.none ? (ranked.length === 0 ? 1 : 0) : must.length ? must.filter((id) => top.includes(id)).length / must.length : 1;
  const at = must.length ? ranked.findIndex((id) => must.includes(id)) : -1;
  const first = q.none || !must.length ? undefined : at < 0 ? 0 : Math.round((1 / (at + 1)) * 1000) / 1000;
  const told = q.none && ranked.length ? { told: /none may do the task/.test(r.structuredContent?.note ?? "") } : {};
  return { recall: Math.round(recall * 1000) / 1000, first, violations: (q.mustNot ?? []).map(full).filter((id) => top.includes(id)), top, ...told };
}

for (const [set, queries] of [["tuning", QUERIES], ["tuning-2", QUERIES_2], ["held-out", HELD_OUT]] as const) {
  for (const q of queries) {
    const key = `${set}: ${q.query}`;
    test(`search '${key}'`, async (t) => {
      const s = await score(q);
      results[key] = s;
      const b = baseline[key];
      if (update || !b) return;
      const worse: string[] = [];
      if (s.first !== undefined && b.first !== undefined && s.first < b.first && ADDED_IDS.size && s.recall >= b.recall) t.diagnostic(`moved within the top ${TOP} with functions added: first at 1/${b.first ? Math.round(1 / b.first) : "none"} → 1/${s.first ? Math.round(1 / s.first) : "none"}`);
      else if (s.first !== undefined && b.first !== undefined && s.first < b.first) worse.push(`first at 1/${b.first ? Math.round(1 / b.first) : "none"} → 1/${s.first ? Math.round(1 / s.first) : "none"} (top: ${s.top.join(", ")})`);
      if (s.recall < b.recall) worse.push(`recall ${b.recall} → ${s.recall} (top: ${s.top.join(", ")}; must: ${q.must.join(", ") || "nothing"})`);
      const newViolations = s.violations.filter((v) => !b.violations.includes(v));
      if (newViolations.length) worse.push(`new violations: ${newViolations.join(", ")}`);
      assert.ok(!worse.length, worse.join("; "));
    });
  }
}

// ── what a reply says of its own sureness ─────────────────────────────

type Listed = { structuredContent?: { functions?: { id: string; match: string }[]; note?: string }; content?: { text: string }[] };
const list = async (filter: string) => (await client.callTool({ name: "list_analysis_functions", arguments: { filter } })) as Listed;

test("a reply with only guesses says none may do the task; one with a keyword match says nothing", async () => {
  // Nothing that comes with HydroMCP separates baseflow; three functions share a word with it. A
  // function added as a file may answer it: then that half is not checked.
  const guess = await list("baseflow separation");
  const fns = guess.structuredContent?.functions ?? [];
  if (!fns.some((f) => ADDED_IDS.has(f.id))) assert.ok(fns.length && fns.every((f) => f.match === "other"), fns.map((f) => f.match).join(", ") || "nothing");
  if (!fns.some((f) => ADDED_IDS.has(f.id))) {
    assert.match(guess.structuredContent?.note ?? "", /No keyword matched .* none may do the task/);
    assert.match(guess.content?.[0]?.text ?? "", /none may do the task/);
  }
  const sure = await list("trend test");
  assert.equal(sure.structuredContent?.functions?.[0]?.match, "keyword");
  assert.equal(sure.structuredContent?.note, undefined);
  const nothing = await list("send an email");
  assert.deepEqual(nothing.structuredContent?.functions, []);
  assert.match(nothing.structuredContent?.note ?? "", /No functions matched/);
});
