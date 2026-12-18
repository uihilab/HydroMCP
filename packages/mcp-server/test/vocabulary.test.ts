// Selector vocabularies and the one variable table: lint over the source
// definitions, the status each entry takes from its sweep case, and how an active entry
// reaches find_datasource and describe_datasource.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SOURCE_DEFS } from "../src/sources/index.ts";
import { QUANTITIES } from "../src/lib/standard-names.ts";
import { vocabStatus } from "../src/catalog/build.ts";
import { startHarness, type Harness } from "../sweep/lib/harness.ts";
import { createOwnTestDatabase, type OwnTestDatabase } from "../../workspace-store/scripts/own-test-db.ts";

test("every vocabulary entry names a known variable, fits its param, and is listed once", () => {
  const bad: string[] = [];
  for (const d of SOURCE_DEFS) {
    for (const dt of d.datatypes) {
      for (const p of dt.params) {
        const seen = new Set<string>();
        for (const v of p.vocabulary ?? []) {
          const at = `${d.source}/${dt.datatype} ${p.name}=${v.code}`;
          if (!(v.variable in QUANTITIES)) bad.push(`${at}: unknown variable ${v.variable}`);
          if (p.allowed && !p.allowed.includes(v.code)) bad.push(`${at}: not in allowed`);
          if (p.pattern && !new RegExp(p.pattern).test(v.code)) bad.push(`${at}: doesn't match ${p.pattern}`);
          const key = `${v.variable}|${v.code}`;
          if (seen.has(key)) bad.push(`${at}: listed twice`);
          seen.add(key);
        }
      }
    }
  }
  assert.deepEqual(bad, []);
});

test("every standard_name written in the code is a key of the variable table", () => {
  const root = fileURLToPath(new URL("../src", import.meta.url));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) files.push(p);
    }
  };
  walk(root);
  const bad: string[] = [];
  for (const f of files) {
    for (const m of readFileSync(f, "utf8").matchAll(/\bstandard(?:_name)?: "([a-z_]+)"/g)) {
      if (!(m[1] in QUANTITIES)) bad.push(`${f.slice(root.length + 1)}: ${m[1]}`);
    }
  }
  assert.deepEqual(bad, []);
});

test("an entry's status follows its sweep case", () => {
  assert.equal(vocabStatus("PASS"), "active");
  // USGS answers an unknown parameter code with nothing, as it does a real one with no data.
  assert.equal(vocabStatus("PASS-EMPTY"), "unverified");
  assert.equal(vocabStatus("FAIL:http-4xx"), "retired");
  assert.equal(vocabStatus("FAIL:upstream-error-body"), "retired");
  assert.equal(vocabStatus("FAIL:http-5xx"), "unverified");
  assert.equal(vocabStatus("FAIL:no-key"), "unverified");
  assert.equal(vocabStatus(undefined), "unverified");
});

// The test below changes entries' status, so it runs on a catalog of its own: in the shared
// one, a search in another test file would see the change, and a seed there would undo it.
let h: Harness;
let db: OwnTestDatabase;
before(async () => {
  db = await createOwnTestDatabase("vocabulary");
  h = await startHarness({ connectionString: db.url });
});
after(async () => {
  await h?.close();
  await db?.drop();
});

test("an active entry is found by its variable and shown with its code; others are not searched", async () => {
  const pool = h.ctx.store.pool;
  // Every Open-Meteo dew_point_2m entry (forecast and historical both have one), and the one
  // this test turns on.
  const all = `source = 'openmeteo' AND code = 'dew_point_2m'`;
  const where = `${all} AND datatype = 'forecast' AND param = 'hourly'`;
  const { rows } = await pool.query<{ datatype: string; param: string; status: string }>(`SELECT datatype, param, status FROM datatype_variable WHERE ${all}`);
  assert.ok(rows.some((r) => r.datatype === "forecast" && r.param === "hourly"), "the entry is seeded from the definition");
  const call = async (name: string, args: Record<string, unknown>) =>
    ((await h.client.callTool({ name, arguments: args })) as { content: { text: string }[]; structuredContent?: any });
  try {
    await pool.query(`UPDATE datatype_variable SET status = 'unverified' WHERE ${all}`);
    const before = await call("find_datasource", { variable: "dew point" });
    const om = (before.structuredContent?.candidates ?? []).find((c: any) => c.source === "openmeteo");
    assert.ok(!om?.datatypes?.some((d: any) => d.via), "an unverified entry is not searched");

    await pool.query(`UPDATE datatype_variable SET status = 'active' WHERE ${where}`);
    const found = await call("find_datasource", { variable: "dew point", limit: 10 });
    assert.match(found.content[0].text, /forecast \[PT1H\] via hourly=dew_point_2m/);
    const described = await call("describe_datasource", { source: "openmeteo", datatype: "forecast", variable: "dew point" });
    assert.match(described.content[0].text, /variables matching 'dew point': dew point=dew_point_2m \(°C\)/);
  } finally {
    for (const r of rows) {
      await pool.query(`UPDATE datatype_variable SET status = $1 WHERE ${all} AND datatype = $2 AND param = $3`, [r.status, r.datatype, r.param]);
    }
  }
});
