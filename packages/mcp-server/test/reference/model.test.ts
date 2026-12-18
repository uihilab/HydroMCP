// The bucket model the gateway runs as hydrolang:analyze.hydro.bucketmodel (a curated tool,
// run_hydrologic_model, until 2026-10-05) against reference answers. It has no textbook
// worked example, so its references are the water balance any bucket model must keep (C) and
// HydroLang's bucketmodel, which it must match wherever HydroLang is right (single land use,
// evaporation within the water there is, no baseflow) — lib/bucket.ts corrects the rest.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext } from "../../src/context.ts";
import { createServer } from "../../src/server.ts";
import { hydroHydro } from "../../src/runtime.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const ref = JSON.parse(readFileSync(join(here, "expected/hydrologic-model-cases.json"), "utf8"));

let ctx: ServerContext;
let client: Client;
let blobRoot: string;
let session: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "mcp-model-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "reference", version: "0.0.0" });
  await Promise.all([client.connect(clientT), server.connect(serverT)]);
  session = await ctx.store.createSession();
  ctx.setCurrent(session);
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

/** The cases are written with the old tool's arguments; this is how they map onto the function's. */
async function callModel(a: Record<string, any>): Promise<any> {
  const inputs = {
    params: { ...(a.baseflow !== undefined ? { baseflow: a.baseflow } : {}), ...(a.infiltration !== undefined ? { infiltration: a.infiltration } : {}) },
    args: a.landuse ?? {},
    data: { rainfall: a.rainfallHandle ?? a.rainfall, ...(a.evaporation ? { evaporation: a.evaporation } : {}) },
  };
  return client.callTool({ name: "invoke_analysis_function", arguments: { id: "hydrolang:analyze.hydro.bucketmodel", inputs, session } });
}

async function runModel(args: Record<string, unknown>): Promise<number[]> {
  const r: any = await callModel(args);
  assert.ok(!r.isError, r.content?.[0]?.text);
  const s = r.structuredContent ?? {};
  const out = (s.value ?? (await ctx.store.get(s.descriptor.handle))) as unknown[];
  return out.map((v) => (Array.isArray(v) ? Number(v[1]) : Number(v)));
}

const series = (s: { pulses: Record<string, number>; length: number }) =>
  Array.from({ length: s.length }, (_, i) => s.pulses[String(i)] ?? 0);

for (const c of ref.cases) {
  test(`hydro.bucketmodel ${c.id}: ${c.desc}`, async () => {
    const runoff = await runModel({ ...c.args, rainfall: series(c.rainfall), evaporation: series(c.evaporation) });
    const total = runoff.reduce((s, v) => s + v, 0);
    assert.ok(Math.abs(total - c.expectedTotalRunoff) <= c.tolerance, `total runoff ${total}, expected ${c.expectedTotalRunoff}`);
    assert.ok(runoff.every((v) => v >= 0), "runoff went negative");
  });
}

test("hydro.bucketmodel through the gateway matches HydroLang's own where HydroLang is right", async () => {
  const hydro = await hydroHydro();
  const rainfall = [12, 0, 30, 4, 0, 0, 18, 2, 0, 0];
  // Small enough that no bucket runs dry, even urban's 5 mm: past that, HydroLang lets the soil go
  // negative (corrected here; the evaporation-limited case above covers it).
  const evaporation = rainfall.map(() => 0.1);
  for (const landuse of [{ grassland: 1 }, { forest: 1 }, { urban: 1 }]) {
    const direct = hydro.bucketmodel({ params: { baseflow: 0, infiltration: 0.3 }, args: landuse, data: { rainfall, evaporation } });
    const viaTool = await runModel({ landuse, rainfall, evaporation, infiltration: 0.3, baseflow: 0 });
    viaTool.forEach((v, i) => assert.ok(Math.abs(v - direct[i]) <= 1e-9, `${JSON.stringify(landuse)} step ${i}: ${v} vs HydroLang ${direct[i]}`));
  }
});

test("hydro.bucketmodel adds baseflow as mm per step, once", async () => {
  const rainfall = [10, 0, 5, 0, 0];
  const without = await runModel({ landuse: { grassland: 0.4, forest: 0.6 }, rainfall, baseflow: 0 });
  const withBase = await runModel({ landuse: { grassland: 0.4, forest: 0.6 }, rainfall, baseflow: 1.5 });
  withBase.forEach((v, i) => assert.ok(Math.abs(v - without[i] - 1.5) <= 1e-9, `step ${i}: +${v - without[i]}, expected +1.5`));
});

test("hydro.bucketmodel reports a water balance that closes", async () => {
  const r: any = await callModel({ landuse: { agriculture: 0.3, urban: 0.2, forest: 0.5 }, rainfall: [0, 40, 0, 0, 25, 0], evaporation: [30, 2, 5, 5, 1, 60], baseflow: 0.2 });
  assert.ok(!r.isError, r.content?.[0]?.text);
  const b = r.structuredContent.balance;
  const closes = b.rain - b.evaporation - b.runoff - (b.endStorage - b.startStorage);
  assert.ok(Math.abs(closes) <= 1e-9, `rain - evaporation - runoff - storage change = ${closes}`);
  assert.ok(b.evaporation <= 30 + 2 + 5 + 5 + 1 + 60, "evaporated more than was asked");
});

test("hydro.bucketmodel refuses land-use fractions that don't sum to 1", async () => {
  // HydroLang's own JSDoc example: 0.1 + 0.5 + 0.1 + 0.05 + 0.05 = 0.8.
  const r: any = await callModel({ landuse: { agriculture: 0.1, barerock: 0.5, grassland: 0.1, forest: 0.05, urban: 0.05 }, rainfall: [1, 2, 3, 4, 5] });
  assert.ok(r.isError && /sum to 0\.800/.test(r.content[0].text), r.content[0].text);
});

test("hydro.bucketmodel keeps the rainfall series' timestamps on its runoff", async () => {
  const rain: [string, number][] = [["2024-06-01", 20], ["2024-06-02", 0], ["2024-06-03", 10], ["2024-06-04", 0]];
  const put = await ctx.store.put(session, rain, {
    kind: "timeseries", units: "mm", standard_name: "precipitation_amount",
    temporal: { start: "2024-06-01", end: "2024-06-04", step: "P1D" }, forceHandle: true,
  });
  const handle = put.kind === "handle" ? put.descriptor.handle : "";
  const r: any = await callModel({ rainfallHandle: handle, landuse: { grassland: 1 }, baseflow: 0 });
  assert.ok(!r.isError, r.content?.[0]?.text);
  const d = r.structuredContent.descriptor;
  const out = (await ctx.store.get(d.handle)) as unknown[];
  assert.deepEqual(out.map((p) => (Array.isArray(p) ? p[0] : null)), rain.map((p) => p[0]));
  assert.deepEqual([d.kind, d.units, d.standard_name, d.temporal.step, d.derived_from], ["timeseries", "mm", "runoff", "P1D", [handle]]);
});
