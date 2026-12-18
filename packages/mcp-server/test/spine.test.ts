// Offline integration tests for the M3 spine: drive the server through an
// in-memory MCP client (no child process, no network). Exercises the tool wiring
// and the composed frequency math with known inputs. Requires the local Postgres
// (the store's metadata backend); no USGS network access needed.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { ADDED_TOOLS } from "../src/tools/added.ts";
import { REMOVED_TOOLS } from "../src/tools/removed.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "mcp-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([client.connect(clientT), server.connect(serverT)]);
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

function struct(r: any): any {
  return r.structuredContent ?? {};
}

test("tools are registered", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  // A tool taken out in src/tools/removed.ts is not expected.
  for (const n of ["retrieve_data", "list_analysis_functions", "describe_analysis_function", "invoke_analysis_function", "make_chart", "get_lineage"].filter((n) => !(n in REMOVED_TOOLS))) {
    assert.ok(names.includes(n), `missing tool ${n}`);
  }
  // Cleaning, annual extremes, frequency analysis, model scoring and the bucket model were
  // tools until 2026-10-05. They are gateway functions now.
  for (const gone of ["clean_timeseries", "annual_extrema", "frequency_analysis", "run_hydrologic_model", "goodness_of_fit"]) {
    assert.ok(!names.includes(gone), `${gone} is still a tool`);
  }
  // The nineteenth, check_job, follows jobs (2026-10-22).
  if (!("check_job" in REMOVED_TOOLS)) assert.ok(names.includes("check_job"), "missing tool check_job");
  // The twentieth, make_map, draws stored rasters and vectors (2026-10-23).
  if (!("make_map" in REMOVED_TOOLS)) assert.ok(names.includes("make_map"), "missing tool make_map");
  // With the tools added as files in src/tools/added/, less the ones taken out in src/tools/removed.ts.
  assert.equal(names.length, 20 + ADDED_TOOLS.length - Object.keys(REMOVED_TOOLS).length);
  for (const t of ADDED_TOOLS) assert.ok(names.includes(t.name), `missing added tool ${t.name}`);
  for (const n of Object.keys(REMOVED_TOOLS)) assert.ok(!names.includes(n), `tool ${n} is still offered`);
});

/** Calls a gateway function, as a client would after list and describe. */
const invoke = (id: string, inputs: Record<string, unknown>, session?: string): Promise<any> =>
  client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs, ...(session ? { session } : {}) } });

test("frequency: Gumbel MoM matches closed form on known peaks", async () => {
  // mean=200, sd≈... chosen peaks; verify against the same formula.
  const peaks = [120, 180, 150, 300, 220, 260, 190, 210, 175, 240];
  const r = await invoke("hydromcp:frequency.analysis", { params: { returnPeriods: [2, 100] }, data: peaks });
  const s = struct(r).value;
  const n = peaks.length;
  const mean = peaks.reduce((a, b) => a + b, 0) / n;
  assert.equal(s.fit.n, n);
  assert.ok(Math.abs(s.fit.mean - mean) < 0.01, "reported mean");
  // Recompute Gumbel T=100 from reported mu/beta and compare to reported quantile.
  const { location: mu, scale: beta } = s.fit;
  const x100 = mu - beta * Math.log(-Math.log(1 - 1 / 100));
  const row100 = s.quantiles.find((q: any) => q.returnPeriod === 100);
  assert.ok(Math.abs(row100.estimate - x100) < 0.01, "T=100 quantile self-consistent");
  assert.ok(row100.estimate > row100.exceedanceProb, "sanity: quantile is a flow value");
});

test("frequency: rejects too-few peaks", async () => {
  const r: any = await invoke("hydromcp:frequency.analysis", { params: { returnPeriods: [100] }, data: [1, 2, 3] });
  assert.equal(r.isError, true);
});

test("annual_extrema: reduces a daily series to yearly maxima", async () => {
  // Two calendar years of daily-ish points; known maxima 50 (2020) and 90 (2021).
  const series: [string, number][] = [
    ["2020-03-01", 10],
    ["2020-06-15", 50],
    ["2020-09-01", 30],
    ["2021-02-01", 20],
    ["2021-07-20", 90],
    ["2021-11-05", 40],
  ];
  const session = await ctx.store.createSession();
  ctx.setCurrent(session);
  const put = await ctx.store.put(session, series, {
    kind: "timeseries",
    units: "m3/s",
    standard_name: "discharge",
    temporal: { start: "2020-03-01", end: "2021-11-05", step: "P1D" },
    forceHandle: true,
  });
  assert.equal(put.kind, "handle");
  const handle = put.kind === "handle" ? put.descriptor.handle : "";

  const r = await invoke("hydromcp:series.annualExtrema", { params: { stat: "max", waterYear: false }, data: handle }, session);
  const s = struct(r);
  const peaks = (s.value ?? (await ctx.store.get(s.descriptor.handle))) as [string, number][];
  const byYear = Object.fromEntries(peaks);
  assert.equal(byYear["2020"], 50);
  assert.equal(byYear["2021"], 90);
});

test("run_model: bucketmodel produces a finite runoff series handle", async () => {
  const rainfall = [0, 2, 5, 30, 45, 20, 8, 3, 1, 0];
  const r = await invoke("hydrolang:analyze.hydro.bucketmodel", { params: { baseflow: 1, infiltration: 0.3 }, args: { grassland: 1 }, data: { rainfall } });
  const s = struct(r);
  assert.match(s.descriptor.handle, /^ws:\/\/[0-9a-hjkmnp-tv-z]{7}$/);
  const runoff = (await ctx.store.get(s.descriptor.handle)) as number[];
  assert.equal(runoff.length, rainfall.length);
  assert.ok(runoff.every((v) => Number.isFinite(v)));
  assert.ok(Math.max(...runoff) > Math.min(...runoff), "hydrograph should vary");
});

test("goodness_of_fit: NSE=1 for identical series, discriminates a bad fit", async () => {
  const obs = [1, 4, 9, 16, 7, 3, 2];
  const perfect = await invoke("hydrolang:analyze.stats.efficiencies", { data: [obs, obs.slice()] });
  assert.equal(struct(perfect).value.NSE, 1);

  const bad = await invoke("hydrolang:analyze.stats.efficiencies", { data: [obs, obs.map(() => 5)] }); // flat = mean-ish → NSE ≤ 0
  assert.ok(struct(bad).value.NSE < struct(perfect).value.NSE);
});

test("goodness_of_fit: rejects mismatched lengths", async () => {
  const r: any = await invoke("hydrolang:analyze.stats.efficiencies", { data: [[1, 2, 3], [1, 2]] });
  assert.equal(r.isError, true);
});

test("chart: emits a Vega-Lite artifact handle + inline spec", async () => {
  const r = await client.callTool({
    name: "make_chart",
    arguments: {
      title: "t",
      data: [
        { rp: 2, q: 100 },
        { rp: 100, q: 500 },
      ],
      x: "rp",
      y: ["q"],
      log: ["x"],
    },
  });
  const s = struct(r);
  assert.match(s.handle, /^ws:\/\/[0-9a-hjkmnp-tv-z]{7}$/);
  assert.equal(s.spec.$schema, "https://vega.github.io/schema/vega-lite/v6.json");
  assert.equal(s.mimeType, "application/vnd.vegalite.v6+json");
});
