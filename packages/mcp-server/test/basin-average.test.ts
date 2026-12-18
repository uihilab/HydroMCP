// aorc basin-average (src/retrievers/gridded/aorc.ts) and the param that names a stored
// artifact (ParamDef.artifact, resolved in tools/retrieve.ts), the host's half: the polygon
// read from its handle and sent in the handle's place, the stores and the range sent, the
// result stored as a series or a table that says what it is the mean of and what it came
// from, the dry run, and the refusals. Offline: a stand-in answers for the geo service and
// records what it was sent. The mean itself is tested where it is worked out
// (containers/geo-transform test/remote.test.mjs).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer as httpServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { AORC_CAPS } from "../src/retrievers/gridded/aorc.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;
let service: Server;
let session: string;
let basin: string;
/** Every call the stand-in was sent, and what it answers with in place of a result. */
let calls: any[] = [];
let answer: ((body: any) => unknown) | undefined;
const before0 = process.env.GEO_CONTAINER_URL;

const BASIN = {
  type: "FeatureCollection",
  features: [{ type: "Feature", properties: { name: "a basin" }, geometry: { type: "Polygon", coordinates: [[[-91.8, 41.5], [-91.3, 41.5], [-91.3, 41.9], [-91.8, 41.9], [-91.8, 41.5]]] } }],
};
const UNITS: Record<string, string> = { APCP_surface: "kg/m^2", TMP_2maboveground: "K" };
const hour = (from: string, i: number) => new Date(Date.parse(from) + i * 3600e3).toISOString().replace(".000Z", "Z");
/** The reply the op gives: each hour's value is its place in the range, plus 280 for temperature. */
const result = (p: any, more: Record<string, unknown> = {}) => {
  const n = Math.round((Date.parse(p.end) - Date.parse(p.start)) / 3600e3) + 1;
  return {
    descriptor: null,
    summary: {
      variables: p.variables.map((v: string) => ({ name: v, units: UNITS[v], long_name: v, cell_methods: null })),
      times: Array.from({ length: n }, (_, i) => hour(p.start, i)),
      step: "PT1H",
      values: Object.fromEntries(p.variables.map((v: string) => [v, Array.from({ length: n }, (_, i) => (v === "TMP_2maboveground" ? 280 + i : i))])),
      cells: 631, window: { width: 60, height: 48 }, areaKm2: 402.7, bbox: [-91.79583, 41.50417, -91.30417, 41.89583],
      weighted: "by the ground it covers (the cosine of its latitude)",
      fewestCells: Object.fromEntries(p.variables.map((v: string) => [v, 631])),
      chunks: 2 * p.variables.length,
      remote: { requests: 5, bytes: 123456, cacheHits: 0, files: 0 },
      ...more,
    },
  };
};

before(async () => {
  service = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const sent = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      calls.push(sent);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(answer ? answer(sent) : result(sent.params)));
    });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  process.env.GEO_CONTAINER_URL = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
  blobRoot = await mkdtemp(join(tmpdir(), "basin-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "basin-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
  session = await ctx.store.createSession();
  const put = await ctx.put(session, BASIN, { kind: "vector", forceHandle: true });
  basin = put.kind === "handle" ? put.descriptor.handle : "";
});

after(async () => {
  await client.close();
  await ctx.close();
  await new Promise((resolve) => service.close(resolve));
  await rm(blobRoot, { recursive: true, force: true });
  if (before0 === undefined) delete process.env.GEO_CONTAINER_URL;
  else process.env.GEO_CONTAINER_URL = before0;
});

const DAY = { startDate: "2019-12-31T22:00:00Z", endDate: "2020-01-01T01:00:00Z" };
const retrieve = (params: Record<string, unknown>, more: Record<string, unknown> = {}) => {
  calls = [];
  return client.callTool({ name: "retrieve_data", arguments: { source: "aorc", datatype: "basin-average", params: { dataset: "aorc-v1.1", ...params }, session, ...more } }) as Promise<any>;
};
const text = (r: any): string => r.content[0].text;

test("a basin by its handle: the polygon is read and sent, and one variable's mean is a series that says what it is", async () => {
  const r = await retrieve({ variables: "APCP_surface", polygon: basin, ...DAY });
  assert.ok(!r.isError, text(r));
  assert.equal(calls.length, 1);
  const { op, params: p } = calls[0];
  assert.equal(op, "raster.remoteZarrZonal");
  assert.deepEqual(p.polygon, BASIN, "the layer itself, not its handle");
  assert.equal(p.bbox, undefined);
  assert.deepEqual(p.variables, ["APCP_surface"]);
  assert.deepEqual([p.start, p.end], ["2019-12-31T22:00:00Z", "2020-01-01T01:00:00Z"]);
  assert.equal(p.maxChunks, AORC_CAPS.averageChunks);
  assert.match(JSON.stringify(p), /2019\.zarr.*2020\.zarr/, "a store for each year of the range");

  const d = r.structuredContent.descriptor;
  assert.equal(d.kind, "timeseries");
  assert.equal(d.units, "mm");
  assert.equal(d.standard_name, "precipitation");
  assert.deepEqual(d.derived_from, [basin]);
  assert.deepEqual(d.temporal, { start: "2019-12-31T22:00:00Z", end: "2020-01-01T01:00:00Z", step: "PT1H" });
  assert.equal(d.geometry.type, "Polygon");
  assert.deepEqual(d.geometry.coordinates[0][0], [-91.79583, 41.50417]);
  assert.deepEqual(await ctx.get(d.handle), [["2019-12-31T22:00:00Z", 0], ["2019-12-31T23:00:00Z", 1], ["2020-01-01T00:00:00Z", 2], ["2020-01-01T01:00:00Z", 3]]);
  assert.match(text(r), /the mean over the 631 1 km cell\(s\) whose center is inside the polygon \(402\.7 km2 of cells\), each weighted by the ground it covers/);
  assert.doesNotMatch(text(r), /no value|nearest its middle/);
});

test("several variables are a table, a column each; a box is sent as a box", async () => {
  const r = await retrieve({ variables: "APCP_surface,TMP_2maboveground", bbox: [-91.8, 41.5, -91.3, 41.9], ...DAY });
  assert.ok(!r.isError, text(r));
  const p = calls[0].params;
  assert.deepEqual(p.bbox, [-91.8, 41.5, -91.3, 41.9]);
  assert.equal(p.polygon, undefined);
  const d = r.structuredContent.descriptor;
  assert.equal(d.kind, "table");
  assert.deepEqual(d.derived_from, [], "nothing stored went into it");
  const rows = (await ctx.get(d.handle)) as Record<string, unknown>[];
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[1], { time: "2019-12-31T23:00:00Z", APCP_surface: 1, TMP_2maboveground: 281 });
  assert.match(text(r), /inside the box/);
  assert.match(text(r), /APCP_surface \(mm\), TMP_2maboveground \(K\)/);

  // A table from a polygon says what it came from, as the series does.
  const t = await retrieve({ variables: "APCP_surface,TMP_2maboveground", polygon: basin, ...DAY });
  assert.deepEqual(t.structuredContent.descriptor.derived_from, [basin]);
  // One variable as CSV is a table too.
  const csv = await retrieve({ variables: "TMP_2maboveground", polygon: basin, format: "csv", ...DAY });
  assert.ok(!csv.isError, text(csv));
  assert.equal(csv.structuredContent.descriptor.kind, "table");
});

test("the reply says when cells had no value, and when the area held no cell center", async () => {
  answer = (b) => result(b.params, { fewestCells: { TMP_2maboveground: 600 }, values: { TMP_2maboveground: [280, null, 282, 283] } });
  const part = await retrieve({ variables: "TMP_2maboveground", polygon: basin, ...DAY });
  assert.match(text(part), /Some cells have no value .*600 of the 631 had TMP_2maboveground, and the mean is of those/);
  assert.deepEqual(part.structuredContent.descriptor.nodata, { sentinel: null, count: 1 });

  answer = (b) => result(b.params, { beyond: [-130.0, 20.0, -60.0, 55.0] });
  const off = await retrieve({ variables: "TMP_2maboveground", polygon: basin, ...DAY });
  assert.match(text(off), /Part of the polygon lies off AORC's grid \(-130, 20, -60, 55\): it has no cells there, and the mean is of the cells inside\./);

  answer = (b) => result(b.params, { cells: 1, nearest: true, areaKm2: 0.64, fewestCells: { TMP_2maboveground: 1 } });
  const small = await retrieve({ variables: "TMP_2maboveground", polygon: basin, ...DAY });
  assert.match(text(small), /The polygon holds no cell center: the cell nearest its middle was taken/);
  answer = undefined;
});

test("a dry run says what the call would read and stores nothing", async () => {
  answer = () => ({ descriptor: null, summary: { plan: { chunks: 124, maxChunks: 256, decodedBytes: 124 * 144 * 128 * 256 * 2, maxDecodedBytes: 4096 * 1024 * 1024, over: false, steps: 8760, cells: 631, variables: 1 } } });
  const r = await retrieve({ variables: "APCP_surface", polygon: basin, startDate: "2019-01-01T00:00:00Z", endDate: "2019-12-31T23:00:00Z" }, { dry_run: true });
  assert.ok(!r.isError, text(r));
  assert.equal(calls[0].params.plan, true);
  assert.deepEqual(calls[0].params.polygon, BASIN);
  assert.match(text(r), /124 chunk/);
  assert.match(text(r), /the mean of 631 cell\(s\)/);
  assert.equal(r.structuredContent.descriptor, undefined);
  answer = undefined;
});

test("refused before the service is asked: no area or two, a polygon that is not a stored layer, a range outside the data", async () => {
  const none = await retrieve({ variables: "APCP_surface", ...DAY });
  assert.equal(none.isError, true);
  assert.match(text(none), /bbox.*polygon|polygon.*bbox/);
  const both = await retrieve({ variables: "APCP_surface", polygon: basin, bbox: [-91.8, 41.5, -91.3, 41.9], ...DAY });
  assert.equal(both.isError, true);
  assert.match(text(both), /bbox.*polygon|polygon.*bbox/);

  const typed = await retrieve({ variables: "APCP_surface", polygon: '{"type":"Polygon"}', ...DAY });
  assert.equal(typed.isError, true);
  assert.match(text(typed), /polygon/);

  const table = await ctx.put(session, [{ site: "a", value: 1 }], { kind: "table", forceHandle: true });
  const handle = table.kind === "handle" ? table.descriptor.handle : "";
  const wrong = await retrieve({ variables: "APCP_surface", polygon: handle, ...DAY });
  assert.equal(wrong.isError, true);
  assert.match(text(wrong), /holds a table, and this takes a vector/);

  const gone = await retrieve({ variables: "APCP_surface", polygon: `ws://${session}/artifact-9999`, ...DAY });
  assert.equal(gone.isError, true);
  assert.match(text(gone), /Param 'polygon': ws:\/\/.*could not be read/);

  const early = await retrieve({ variables: "APCP_surface", polygon: basin, startDate: "1970-01-01", endDate: "1970-01-02" });
  assert.equal(early.isError, true);
  assert.match(text(early), /1979-02-01/);
  assert.equal(calls.length, 0, "the service was never asked");
});

test("what the service refuses reaches the caller as it said it", async () => {
  answer = () => ({ error: { message: "this average over an area needs 372 chunks, over the cap of 256 for one call; ask for a shorter time range, fewer points/features or a smaller area" } });
  const r = await retrieve({ variables: "APCP_surface", polygon: basin, ...DAY });
  assert.equal(r.isError, true);
  assert.match(text(r), /needs 372 chunks, over the cap of 256/);
  answer = undefined;
});
