// Discoverability eval: every query in discovery-queries.ts goes through the
// real find_datasource tool against a freshly seeded catalog, scored as recall@5 (the share
// of `must` sources in the top 5) and violations (`mustNot` sources in the top 5).
//
// The recorded state lives in sweep/baseline-discovery.json. A query that scores worse than
// its baseline fails; one that scores better passes and is reported. Accept the new state
// with DISCOVERY_UPDATE=1 npm test.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startHarness, type Harness } from "../sweep/lib/harness.ts";
import { QUERIES, type DiscoveryQuery } from "./discovery-queries.ts";
import { REMOVED_SOURCES } from "../src/sources/removed.ts";

const TOP = 5;
const BASELINE = fileURLToPath(new URL("../sweep/baseline-discovery.json", import.meta.url));
const update = process.env.DISCOVERY_UPDATE === "1";

interface Score {
  recall: number;
  violations: string[];
  top: string[];
}

const keyOf = (q: DiscoveryQuery) => [q.variable, q.region ?? "", q.resolution ?? "", q.period ?? "", q.shape ?? ""].filter((x, i) => i < 3 || x).join(" | ");
const baseline: Record<string, Score> = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : {};
const results: Record<string, Score> = {};

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
  const n = Object.keys(results).length;
  if (n) {
    const mean = Object.values(results).reduce((a, s) => a + s.recall, 0) / n;
    const viol = Object.values(results).reduce((a, s) => a + s.violations.length, 0);
    console.log(`discovery: ${n} queries, mean recall@${TOP} ${mean.toFixed(3)}, ${viol} violation(s)`);
  }
  if (update) {
    const sorted = Object.fromEntries(Object.keys(results).sort().map((k) => [k, results[k]]));
    writeFileSync(BASELINE, JSON.stringify(sorted, null, 2) + "\n");
  }
});

async function score(q: DiscoveryQuery): Promise<Score> {
  const r = (await h.client.callTool({
    name: "find_datasource",
    arguments: {
      variable: q.variable,
      ...(q.region ? { region: q.region } : {}),
      ...(q.resolution ? { resolution: q.resolution } : {}),
      ...(q.period ? { period: q.period } : {}),
      ...(q.shape ? { shape: q.shape } : {}),
    },
  })) as { structuredContent?: { candidates?: { source: string }[] } };
  const ranked = [...new Set((r.structuredContent?.candidates ?? []).map((c) => c.source))];
  const top = ranked.slice(0, TOP);
  const recall = q.none ? (ranked.length === 0 ? 1 : 0) : q.must.length ? q.must.filter((s) => top.includes(s)).length / q.must.length : 1;
  return { recall: Math.round(recall * 1000) / 1000, violations: (q.mustNot ?? []).filter((s) => top.includes(s)), top };
}

for (const q of QUERIES) {
  const key = keyOf(q);
  test(`find '${key}'`, async () => {
    // A source taken out in src/sources/removed.ts is left out of what a query expects: a query that
    // expected only such sources is skipped, and one that expected some is not held to its record.
    const must = q.must.filter((src) => !(src in REMOVED_SOURCES));
    const touched = must.length !== q.must.length;
    if (touched && !must.length && !q.none) return;
    const s = await score(touched ? { ...q, must } : q);
    results[key] = s;
    const b = baseline[key];
    if (update || !b || touched) return;
    const worse: string[] = [];
    if (s.recall < b.recall) worse.push(`recall ${b.recall} → ${s.recall} (top: ${s.top.join(", ")}; must: ${q.must.join(", ")})`);
    const newViolations = s.violations.filter((v) => !b.violations.includes(v));
    if (newViolations.length) worse.push(`new violations: ${newViolations.join(", ")}`);
    assert.ok(!worse.length, worse.join("; "));
  });
}
