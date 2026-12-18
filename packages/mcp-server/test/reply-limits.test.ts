// How much text one reply carries (lib/tool-io.ts, 2026-11-24): what a run_hydrolang_code snippet
// printed is cut at HYDRO_CODE_LOG_MAX_CHARS, and a run_geo_op report over
// HYDRO_GEO_REPORT_MAX_CHARS is stored and given by handle. Both were given whole until then, and
// a reply of 1 to 4 million characters ended three study runs. Offline: an in-memory MCP client,
// Postgres, and the report as the geo service would have returned it.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext } from "../src/context.ts";
import { finishTransform, type TransformPlan } from "../src/geo/remote.ts";
import { codeLogMaxChars, cutLogs, geoReportMaxChars } from "../src/lib/tool-io.ts";
import { registerRunCode } from "../src/tools/run-code.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "reply-limits-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = new McpServer({ name: "hydromcp", version: "0.0.0" }, { capabilities: { tools: {} } });
  registerRunCode(server, ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "reply-limits-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  delete process.env.HYDRO_CODE_LOG_MAX_CHARS;
  delete process.env.HYDRO_GEO_REPORT_MAX_CHARS;
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

const run = (source: string) => client.callTool({ name: "run_hydrolang_code", arguments: { source } }) as Promise<any>;
const text = (r: any): string => r.content[0].text;

test("the limits: 20,000 characters each, or the whole number set in the environment", () => {
  assert.equal(codeLogMaxChars(), 20_000);
  assert.equal(geoReportMaxChars(), 20_000);
  process.env.HYDRO_CODE_LOG_MAX_CHARS = "500";
  process.env.HYDRO_GEO_REPORT_MAX_CHARS = "0";
  assert.equal(codeLogMaxChars(), 500);
  assert.equal(geoReportMaxChars(), 20_000, "0 is no limit to set: the default stands");
  process.env.HYDRO_CODE_LOG_MAX_CHARS = "many";
  assert.equal(codeLogMaxChars(), 20_000);
  delete process.env.HYDRO_CODE_LOG_MAX_CHARS;
  delete process.env.HYDRO_GEO_REPORT_MAX_CHARS;
});

test("cutLogs: whole under the limit; over it, whole lines and then the start of the line the limit falls in", () => {
  assert.deepEqual(cutLogs([], 10), { lines: [], shown: 0, total: 0 });
  assert.deepEqual(cutLogs(["abc", "de"], 6), { lines: ["abc", "de"], shown: 6, total: 6 });
  assert.deepEqual(cutLogs(["abc", "defgh", "ij"], 6), { lines: ["abc", "de"], shown: 6, total: 12 });
  assert.deepEqual(cutLogs(["abcdefgh"], 3), { lines: ["abc"], shown: 3, total: 8 });
  // The limit at the end of a line: the line whole, and no empty line after it.
  assert.deepEqual(cutLogs(["abc", "de"], 3), { lines: ["abc"], shown: 3, total: 6 });
  assert.deepEqual(cutLogs(["abc", "de"], 4), { lines: ["abc"], shown: 3, total: 6 });
});

test("run_hydrolang_code: printed output under the limit is given whole, as before", async () => {
  const r = await run("console.log('x'.repeat(15000)); console.log('the last line'); return 1;");
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /\nlogs:\n  x{15000}\n  the last line$/);
  assert.deepEqual(r.structuredContent.logs, ["x".repeat(15000), "the last line"]);
  assert.equal(r.structuredContent.logsCut, undefined);
});

test("run_hydrolang_code: printed output over the limit is cut, in the text and in structuredContent, and says so", async () => {
  // As the runs that ended on it printed: one value, whole, in a line (1 million characters here).
  const r = await run("const big = Array.from({ length: 125000 }, (_, i) => 1000000 + i); console.log('KEYS:', JSON.stringify(big)); console.log('after'); return { n: big.length };");
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /result \(inline\): \{"n":125000\}/);
  assert.ok(text(r).length < 20_000 + 600, `the reply is ${text(r).length} characters`);
  assert.match(text(r), /\[printed output cut: the first 20000 of 1000013 characters are above, and the rest is not kept\. To have a value whole, return it/);
  assert.doesNotMatch(text(r), /after/);
  const logs: string[] = r.structuredContent.logs;
  assert.equal(logs.length, 1);
  assert.equal(logs[0].length, 20_000);
  assert.ok(logs[0].startsWith("KEYS: [1000000,1000001,"));
  assert.deepEqual(r.structuredContent.logsCut, { shown: 20_000, total: 1_000_013 });
  assert.ok(JSON.stringify(r.structuredContent).length < 20_000 + 2_000);
});

test("run_hydrolang_code: a value over the inline size is still stored and given by handle, with the printout cut", async () => {
  const r = await run("const rows = Array.from({ length: 5000 }, (_, i) => ({ i, v: i * 2 })); for (const x of rows) console.log(JSON.stringify(x)); return rows;");
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /result handle: ws:\/\//);
  assert.equal(r.structuredContent.kind, "handle");
  assert.match(text(r), /printed output cut: the first 20000 of \d+ characters/);
  assert.ok(text(r).length < 23_000);
  assert.deepEqual(await ctx.get(r.structuredContent.descriptor.handle), Array.from({ length: 5000 }, (_, i) => ({ i, v: i * 2 })));
});

// ---- run_geo_op reports ----

const plan = (sid: string, opId: string): TransformPlan => ({ tool: "run_geo_op", opId, kind: "raster", params: { "position-dataset": "ws://0000000" }, inHandleList: [], inputNotes: [], sid, began: Date.now(), warnings: [], written: [] });

/** gdal.raster.pixel-info's report for a layer of `n` points: one feature for each. */
const pixelInfo = (n: number) => ({
  type: "FeatureCollection",
  crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::5070" } },
  features: Array.from({ length: n }, (_, i) => ({
    type: "Feature",
    properties: { input_coordinate: [-92.2 + i / 1000, 43.8], column: 6488.5 + i, line: 2164.7, site: `0541${String(i).padStart(4, "0")}`, bands: [{ band: 1, raw_value: 300 + i, unscaled_value: 300 + i }] },
    geometry: { type: "Point", coordinates: [100000 + i, 2200000] },
  })),
});

test("run_geo_op: a report under the limit is given inline, as before", async () => {
  const sid = await ctx.store.createSession();
  const summary = { mean: 12.5, min: 1, max: 40, count: 441 };
  const r = await finishTransform(ctx, plan(sid, "raster.zonalStats"), { descriptor: null, summary });
  assert.equal(r.content[0].type === "text" && r.content[0].text, `raster.zonalStats: ${JSON.stringify(summary)}`);
  assert.deepEqual(r.structuredContent, { kind: "inline", value: summary });
  const small = pixelInfo(20);
  assert.ok(JSON.stringify(small).length < 20_000);
  const s = await finishTransform(ctx, plan(sid, "gdal.raster.pixel-info"), { descriptor: null, summary: small });
  assert.deepEqual(s.structuredContent, { kind: "inline", value: small });
});

test("run_geo_op: a report over the limit is stored whole and given by handle; a GeoJSON one as a layer", async () => {
  const sid = await ctx.store.createSession();
  const report = pixelInfo(1200);
  const size = JSON.stringify(report).length;
  assert.ok(size > 250_000, `a report of ${size} characters, as the one of 2026-11-23`);
  const r = await finishTransform(ctx, plan(sid, "gdal.raster.pixel-info"), { descriptor: null, summary: report });
  assert.ok(!r.isError);
  const said = r.content[0].type === "text" ? r.content[0].text : "";
  assert.ok(said.length < 3_000, `the reply is ${said.length} characters`);
  assert.match(said, new RegExp(`^gdal\\.raster\\.pixel-info: the report is ${size} characters, more than the 20000 a reply gives inline, so it is stored whole\\. Read the part you need with run_hydrolang_code \\(the handle in inputHandles\\)\\. It begins: \\{"type":"FeatureCollection"`));
  const d = (r.structuredContent as { kind: string; descriptor: { handle: string; kind: string; dtype: string; crs?: string; summary: { features: number }; derived_from: string[]; method: string } });
  assert.equal(d.kind, "handle");
  assert.equal(d.descriptor.kind, "vector");
  assert.equal(d.descriptor.dtype, "application/geo+json");
  assert.equal(d.descriptor.summary.features, 1200);
  assert.equal(d.descriptor.method, "gdal.raster.pixel-info");
  assert.match(said, new RegExp(`handle: ${d.descriptor.handle} \\| kind: vector`));
  assert.ok(JSON.stringify(r.structuredContent).length < 5_000);
  // Whole behind the handle, and the handle is what the log names as the op's result.
  assert.deepEqual(await ctx.get(d.descriptor.handle), report);
  const lineage = await ctx.store.lineage(sid);
  assert.deepEqual(lineage.at(-1)?.output_handles, [d.descriptor.handle]);
});

test("run_geo_op: a long report that is no GeoJSON is stored as a table", async () => {
  const sid = await ctx.store.createSession();
  const report = { bands: Array.from({ length: 900 }, (_, i) => ({ band: i + 1, min: i, max: i * 2, mean: i * 1.5, description: `band ${i + 1} of the stack` })) };
  assert.ok(JSON.stringify(report).length > 20_000);
  const r = await finishTransform(ctx, plan(sid, "gdal.raster.info"), { descriptor: null, summary: report });
  const d = r.structuredContent as { kind: string; descriptor: { handle: string; kind: string } };
  assert.equal(d.kind, "handle");
  assert.equal(d.descriptor.kind, "table");
  assert.deepEqual(await ctx.get(d.descriptor.handle), report);
});

test("run_geo_op: the limit is the one set in the environment", async () => {
  process.env.HYDRO_GEO_REPORT_MAX_CHARS = "200000";
  const sid = await ctx.store.createSession();
  const report = pixelInfo(300);
  const r = await finishTransform(ctx, plan(sid, "gdal.raster.pixel-info"), { descriptor: null, summary: report });
  assert.equal((r.structuredContent as { kind: string }).kind, "inline");
  delete process.env.HYDRO_GEO_REPORT_MAX_CHARS;
});
