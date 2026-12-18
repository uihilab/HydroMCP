// The data card: the words and numbers it is built from, the card of each kind of stored
// result with its keys in their order, what describe_handle's `part` gives the card (its keys, its
// preview, its file), the file as a resource, the tools that name the card, and the page in jsdom
// against a stand-in for the host's half of MCP Apps.

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer as httpServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { area, bytes, period, recordsCsv, seriesCsv, sparkline, step, tablePreview, when, outline } from "../src/cards/data-card.ts";
import { dataPage } from "../src/cards/register.ts";
import { svgToPng } from "../src/lib/chart-render.ts";

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

// ── words and numbers ─────────────────────────────────────────────────────────

test("words and numbers: steps, dates, periods, sizes, boxes", () => {
  assert.deepEqual(["PT1H", "P1D", "PT15M", "P1M", "P1Y", "PT6H", "PT30S", "irregular"].map(step), ["1 hour", "1 day", "15 min", "1 month", "1 year", "6 hours", "30 s", "irregular"]);
  assert.equal(when("2020-01-01T00:00:00Z"), "2020-01-01");
  assert.equal(when("2020-01-01T06:30:00Z"), "2020-01-01 06:30");
  assert.equal(period("2020-01-01T00:00:00Z", "2020-12-31T00:00:00Z"), "2020-01-01 – 2020-12-31");
  assert.equal(period("2020-01-01", "2020-01-01"), "2020-01-01");
  assert.equal(period("2008-06-01T00:00:00Z", "2008-06-07T23:30:00Z"), "2008-06-01 – 2008-06-07", "days apart: the dates");
  assert.equal(period("2008-06-12T06:00:00Z", "2008-06-12T18:00:00Z"), "2008-06-12 06:00 – 18:00", "one day: the times");
  assert.deepEqual([bytes(512), bytes(2048), bytes(1.5 * 1024 * 1024), bytes(12_345_678)], ["512 B", "2 KB", "1.5 MB", "11.8 MB"]);
  assert.equal(area([-92, 41.79, -91.79, 42]), "41.79, -92 to 42, -91.79");
  assert.equal(area([1, 2]), undefined);
});

test("a sparkline keeps each bucket's lowest and highest, in time order, and the gaps", () => {
  const long = Array.from({ length: 10_000 }, (_, i) => [new Date(Date.UTC(2020, 0, 1) + i * 3600e3).toISOString(), i === 5000 ? 99 : i % 7] as [string, number]);
  const s = sparkline(long)!;
  assert.ok(s.points.length <= 240, `${s.points.length} points`);
  assert.equal(s.max, 99);
  assert.equal(s.min, 0);
  assert.ok(s.points.some((p) => p[1] === 99), "the peak survives the thinning");
  assert.ok(s.points.every((p, i) => i === 0 || p[0] >= s.points[i - 1][0]), "in time order");
  const gappy = sparkline([["2020-01-01", 1], ["2020-01-02", null], ["2020-01-03", 3]])!;
  assert.deepEqual(gappy.points.map((p) => p[1]), [1, null, 3]);
  assert.equal(sparkline([["2020-01-01", null]]), null);
});

test("a table's preview: five rows, six columns, long cells cut; records and series as CSV", () => {
  const rows = Array.from({ length: 9 }, (_, i) => ({ a: i, b: "x".repeat(60), c: { n: i }, d: 1, e: 2, f: 3, g: 4 }));
  const p = tablePreview(rows) as any;
  assert.deepEqual(p.columns, ["a", "b", "c", "d", "e", "f"]);
  assert.equal(p.rows.length, 5);
  assert.equal(p.rows[0][1].length, 40);
  assert.equal(p.rows[0][2], '{"n":0}');
  assert.deepEqual(tablePreview({ not: "rows" }), { type: "none" });
  assert.equal(recordsCsv([{ a: 1, b: "x,y" }, { a: 2, c: 'say "hi"' }]), 'a,b,c\n1,"x,y",\n2,,"say ""hi"""\n');
  assert.equal(recordsCsv({ a: 1 }), null);
  assert.equal(seriesCsv([["2020-01-01", 1.5], ["2020-01-02", null]]), "time,value\n2020-01-01,1.5\n2020-01-02,\n");
});

test("a vector's outline: paths in the preview's box, points as points", () => {
  const o = outline({
    kind: "vector", label: "basin", color: "#000", bounds: [-92, 41.8, -91.8, 42], features: 2, geometryTypes: ["Polygon", "Point"], properties: [], crs: "EPSG:4326", vertices: { stored: 6, drawn: 6 },
    geojson: { type: "FeatureCollection", features: [
      { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[[-92, 41.8], [-91.8, 41.8], [-91.8, 42], [-92, 42], [-92, 41.8]]] } },
      { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [-91.9, 41.9] } },
    ] },
  });
  assert.ok(Math.max(o.width, o.height) === 240);
  assert.equal(o.paths.length, 1);
  assert.match(o.paths[0].d, /^M0,[\d.]+L[\d.]+,[\d.]+L[\d.]+,0L0,0L0,[\d.]+Z$/);
  assert.equal(o.paths[0].area, true);
  assert.equal(o.points.length, 1);
  assert.deepEqual(o.keys, [["Area", "41.8, -92 to 42, -91.8"]]);
});

// ── the card, over MCP, against a stand-in for the geo service ──────────────────

let ctx: ServerContext;
let client: Client;
let viewer: Client;
let blobRoot: string;
let service: Server;
let session: string;
const asked: any[] = [];
const before0 = process.env.GEO_CONTAINER_URL;

const tiny = svgToPng(`<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="#3b528b"/></svg>`, 1).toString("base64");
const RASTER_SUMMARY = {
  kind: "raster", bounds: [-92, 41.79, -91.79, 42], width: 2, height: 2, png: tiny, values: { width: 2, height: 2, data: "" }, ramp: "viridis",
  colours: [[68, 1, 84], [253, 231, 37]], vmin: 100, vmax: 150, stats: { min: 120, max: 150, mean: 136.7, cells: 3 }, band: 1, bands: 1, crs: "EPSG:4326",
  variable: "APCP_surface", time: "2020-01-01T06:00:00Z",
};
const VECTOR_SUMMARY = {
  kind: "vector", bounds: [-92, 41.8, -91.8, 42], features: 1, geometryTypes: ["Polygon"], properties: ["name"], crs: "EPSG:4326", vertices: { stored: 5, drawn: 5 },
  geojson: { type: "FeatureCollection", features: [{ type: "Feature", properties: { name: "Clear Creek" }, geometry: { type: "Polygon", coordinates: [[[-92, 41.8], [-91.8, 41.8], [-91.8, 42], [-92, 42], [-92, 41.8]]] } }] },
};

before(async () => {
  service = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/ops") return res.end(JSON.stringify({ ops: [] }));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      asked.push(body);
      res.end(JSON.stringify({ descriptor: null, summary: body.params.kind === "raster" ? RASTER_SUMMARY : VECTOR_SUMMARY }));
    });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  process.env.GEO_CONTAINER_URL = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
  blobRoot = await mkdtemp(join(tmpdir(), "card-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "card-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
  const second = await createServer(ctx);
  const [c2, s2] = InMemoryTransport.createLinkedPair();
  viewer = new Client({ name: "views", version: "0" }, { capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] } } } } as never);
  await Promise.all([viewer.connect(c2), second.connect(s2)]);
  session = await ctx.store.createSession();
});

after(async () => {
  await client.close();
  await viewer.close();
  await ctx.close();
  await new Promise((resolve) => service.close(resolve));
  await rm(blobRoot, { recursive: true, force: true });
  if (before0 === undefined) delete process.env.GEO_CONTAINER_URL;
  else process.env.GEO_CONTAINER_URL = before0;
});

const call = (name: string, args: Record<string, unknown>): Promise<any> => client.callTool({ name, arguments: args }) as Promise<any>;
const part = async (handle: string, p: string): Promise<any> => {
  const r = await call("describe_handle", { handle, part: p });
  assert.ok(!r.isError, r.content?.[0]?.text);
  return r;
};
async function put(payload: unknown, meta: Record<string, unknown>): Promise<string> {
  const r = await ctx.store.put(session, payload, { ...meta, forceHandle: true } as never);
  return r.kind === "handle" ? r.descriptor.handle : "";
}
const SERIES = Array.from({ length: 366 }, (_, i) => [new Date(Date.UTC(2020, 0, 1 + i)).toISOString(), i === 10 ? null : 100 + (i % 30)] as [string, number | null]);
const series = () =>
  put(SERIES, { kind: "timeseries", units: "ft3/s", standard_name: "discharge", temporal: { start: SERIES[0][0], end: SERIES[365][0], step: "P1D" }, geometry: { type: "Point", coordinates: [-91.5, 41.66] }, coverage: { expected: 366, present: 365, fraction: 365 / 366 } });

test("a series' card: its quantity, where it came from, its period, and its keys in their order", async () => {
  const h = await series();
  await ctx.log(session, { tool: "retrieve_data", params: { source: "usgs", datatype: "daily-values", params: { site: "05454500", startDT: "2020-01-01" } }, outputHandles: [h], durationMs: 5, status: "ok" });
  const { card } = (await part(h, "card")).structuredContent;
  assert.equal(card.kindName, "Series");
  assert.equal(card.title, "Discharge");
  assert.equal(card.from, "USGS · 05454500");
  assert.equal(card.figure, "2020-01-01 – 2020-12-31");
  assert.deepEqual(card.keys.map((k: string[]) => k[0]), ["Units", "Period", "Step", "Points", "Coverage", "Min", "Mean", "Max"]);
  assert.deepEqual(Object.fromEntries(card.keys), { Units: "ft3/s", Period: "2020-01-01 – 2020-12-31", Step: "1 day", Points: "365", Coverage: "99.7%", Min: "100", Mean: card.keys[6][1], Max: "129" });
  assert.deepEqual(card.about, [["Source", "USGS daily-values"], ["Handle", h]]);
  assert.deepEqual([card.preview, card.map, card.chart], [true, false, true]);
  const { preview } = (await part(h, "preview")).structuredContent;
  assert.equal(preview.type, "series");
  assert.ok(preview.points.length <= 240, "thinned for the card");
  assert.deepEqual([preview.min, preview.max], [100, 129]);
});

test("every kind's card: no key without a value, eight at most, and the made-by of a derived result", async () => {
  const dem = await put(Buffer.from("II*\0a DEM"), { kind: "raster", dtype: "image/tiff", units: "m", standard_name: "elevation", crs: "EPSG:26915", shape: [400, 300], summary: { bytes: 9 } });
  const slope = await put(Buffer.from("II*\0slope"), { kind: "raster", dtype: "image/tiff", crs: "EPSG:26915", summary: { bytes: 9 }, derived_from: [dem] });
  await ctx.log(session, { tool: "run_geo_op", params: { op: "gdal.raster.slope", params: {} }, inputHandles: [dem], outputHandles: [slope], durationMs: 5, status: "ok" });
  const basin = await put({ type: "FeatureCollection", features: [] }, { kind: "vector", dtype: "application/geo+json", summary: { features: 3, bytes: 900 }, preview: { geometryTypes: ["Polygon"], bbox: [-92, 41.8, -91.8, 42], properties: ["name", "area", "huc", "gnis", "states"] } });
  const table = await put([{ site: "a", flow: 1 }, { site: "b", flow: 2 }], { kind: "table" });
  const model = await put({ weights: [1, 2] }, { kind: "model", summary: { nse: 0.81, kge: 0.77 } });
  const spec = await put({ mark: "line" }, { kind: "artifact", dtype: "vega-lite" });
  const cards = await Promise.all([dem, slope, basin, table, model, spec].map(async (h) => (await part(h, "card")).structuredContent.card));
  const [c1, c2, c3, c4, c5, c6] = cards;
  assert.deepEqual([c1.kindName, c1.title, c1.figure], ["Raster", "Elevation", "300 × 400"]);
  assert.deepEqual(c1.keys, [["Units", "m"], ["Size", "300 × 400"], ["CRS", "EPSG:26915"], ["Format", "GeoTIFF"], ["File", "9 B"]]);
  assert.deepEqual([c2.title, c2.from], ["gdal.raster.slope", undefined], "named by the op that made it, said once");
  assert.deepEqual(c2.about, [["Made by", "gdal.raster.slope"], ["From", dem], ["Handle", slope]]);
  assert.deepEqual([c3.kindName, c3.figure, c3.map, c3.chart], ["Vector", "3 features", true, false]);
  assert.deepEqual(c3.keys, [["Features", "3"], ["Geometry", "Polygon"], ["Fields", "name, area, huc, gnis +1"], ["Area", "41.8, -92 to 42, -91.8"], ["File", "900 B"]]);
  assert.deepEqual([c4.kindName, c4.figure], ["Table", "2 rows"]);
  assert.deepEqual(c4.keys, [["Rows", "2"], ["Columns", "2"]]);
  assert.deepEqual([c5.kindName, Object.fromEntries(c5.keys)], ["Model", { nse: "0.81", kge: "0.77" }], "its metrics, in the order the store keeps them");
  assert.deepEqual([c6.kindName, c6.keys, c6.preview], ["File", [["Format", "Vega-Lite"]], false]);
  for (const c of cards) {
    assert.ok(c.keys.length <= 8);
    assert.ok([...c.keys, ...c.about].every(([k, v]: string[]) => k && v), `${c.handle}: no key without a value`);
  }
});

test("a raster's and a vector's preview: read as the map reads them, their keys merged in order", async () => {
  asked.length = 0;
  const grib = await put(Buffer.from("GRIB...."), { kind: "raster", dtype: "application/x-grib2", summary: { bytes: 8 }, preview: { format: "GRIB2", variable: "APCP_surface" }, units: "kg m-2" });
  const r = (await part(grib, "preview")).structuredContent.preview;
  assert.equal(r.type, "raster");
  assert.equal(r.png, tiny);
  assert.deepEqual(r.legend, { colours: [[68, 1, 84], [253, 231, 37]], vmin: "100", vmax: "150" });
  assert.deepEqual(r.keys, [["Variable", "APCP_surface"], ["Units", "kg m-2"], ["Time", "2020-01-01 06:00"], ["Min", "120"], ["Max", "150"], ["Area", "41.79, -92 to 42, -91.79"], ["Format", "GRIB2"], ["File", "8 B"]]);
  assert.equal(r.values, undefined, "no values grid for a card");
  assert.deepEqual(asked.map((a) => [a.op, a.params.kind]), [["map.layer", "raster"]]);
  const basin = await put({ type: "FeatureCollection", features: [] }, { kind: "vector", dtype: "application/geo+json", summary: { features: 1 } });
  const v = (await part(basin, "preview")).structuredContent.preview;
  assert.equal(v.type, "vector");
  assert.equal(v.paths.length, 1);
  assert.deepEqual(v.keys, [["Features", "1"], ["Area", "41.8, -92 to 42, -91.8"]]);
});

test("the file: a series as CSV, a raster as stored; inline, and as a resource a host reads", async () => {
  const h = await series();
  const r = await part(h, "file");
  assert.equal(r.structuredContent.file.mimeType, "text/csv");
  assert.match(r.structuredContent.file.name, /^\w{7}\.csv$/);
  assert.equal(r.content[0].type, "resource");
  assert.match(r.content[0].resource.text, /^time,value\n2020-01-01T00:00:00\.000Z,100\n/);
  const read: any = await client.readResource({ uri: r.structuredContent.file.uri });
  assert.equal(read.contents[0].text, r.content[0].resource.text);
  const dem = await put(Buffer.from("II*\0a DEM"), { kind: "raster", dtype: "image/tiff" });
  const f = await part(dem, "file");
  assert.equal(f.structuredContent.file.mimeType, "image/tiff");
  assert.match(f.structuredContent.file.name, /\.tif$/);
  assert.equal(Buffer.from(f.content[0].resource.blob, "base64").toString(), "II*\0a DEM");
  const table = await put([{ site: "a", flow: 1 }], { kind: "table" });
  assert.equal((await part(table, "file")).content[0].resource.text, "site,flow\na,1\n");
});

test("part: an unknown part or handle is refused, and describe_handle without part is unchanged", async () => {
  const h = await series();
  assert.match((await call("describe_handle", { handle: h, part: "everything" })).content[0].text, /part is card, preview or file/);
  assert.equal((await call("describe_handle", { handle: "ws://zzzzzzz", part: "card" })).isError, true);
  const plain = await call("describe_handle", { handle: h });
  assert.match(plain.content[0].text, /^handle: ws:\/\/\w+ \| kind: timeseries/);
  assert.equal(plain.structuredContent.descriptor.handle, h);
});

test("the four tools name the card; describe_handle still describes only handle", async () => {
  const tools = (await client.listTools()).tools;
  for (const name of ["retrieve_data", "run_geo_op", "invoke_analysis_function", "describe_handle"]) {
    const t = tools.find((x) => x.name === name)!;
    assert.equal((t._meta as any)?.ui?.resourceUri, "ui://hydromcp/data.html", name);
  }
  for (const name of ["make_chart", "get_lineage", "find_datasource", "geocode"]) {
    assert.equal((tools.find((x) => x.name === name)!._meta as any)?.ui, undefined, name);
  }
  const d = tools.find((x) => x.name === "describe_handle")!;
  assert.deepEqual(Object.keys((d.inputSchema as any).properties), ["handle"]);
  const read: any = await client.readResource({ uri: "ui://hydromcp/data.html" });
  assert.equal(read.contents[0].mimeType, RESOURCE_MIME_TYPE);
  assert.match(read.contents[0].text, /globalThis\.ExtApps=/);
  assert.match(read.contents[0].text, /\.keys \{ display: grid/, "the shared styles written in");
});

test("the served page's scripts parse", async () => {
  const modules = [...dataPage().matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(modules.length, 2);
  const dir = await mkdtemp(join(tmpdir(), "card-page-"));
  try {
    modules.forEach((code, i) => {
      const file = join(dir, `script-${i}.mjs`);
      writeFileSync(file, code);
      const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
      assert.equal(r.status, 0, `script ${i}: ${r.stderr}`);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── the page, in jsdom ────────────────────────────────────────────────────────

const pages: { close(): void }[] = [];
afterEach(() => pages.splice(0).forEach((p) => p.close()));

function openPage(answer: (name: string, args: any) => unknown, capabilities: Record<string, unknown> = { serverTools: {}, downloadFile: {}, message: {} }) {
  const host: any = { calls: [] as any[], downloads: [] as any[], messages: [] as any[], app: null };
  pages.push(host);
  class App {
    constructor() { host.app = this; }
    connect() { return Promise.resolve(); }
    getHostContext() { return { theme: "light" }; }
    getHostCapabilities() { return capabilities; }
    callServerTool(p: any) { host.calls.push([p.name, p.arguments]); return Promise.resolve(answer(p.name, p.arguments)); }
    downloadFile(p: any) { host.downloads.push(p); return Promise.resolve({}); }
    sendMessage(p: any) { host.messages.push(p); return Promise.resolve({}); }
  }
  const html = readFileSync(new URL("../src/views/data.html", import.meta.url), "utf8")
    .replaceAll('<script type="module">', "<script>")
    .replace("/*__BASE_CSS__*/", "")
    .replace("/*__EXT_APPS_BUNDLE__*/", "globalThis.ExtApps = window.__ext;");
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(w: any) {
      w.__ext = { App, applyDocumentTheme: () => {}, applyHostStyleVariables: () => {}, applyHostFonts: () => {} };
    },
  });
  host.doc = dom.window.document;
  // The words shown, each element's apart.
  host.text = () =>
    [...dom.window.document.querySelectorAll("#card *")]
      .filter((e: any) => !e.children.length && e.textContent.trim())
      .map((e: any) => e.textContent.trim())
      .join(" ");
  host.close = () => dom.window.close();
  return host;
}

const CARD = {
  handle: "ws://abc1234", kind: "timeseries", kindName: "Series", title: "Discharge", from: "USGS · 05454500", figure: "2020-01-01 – 2020-12-31",
  keys: [["Units", "ft3/s"], ["Points", "366"]], about: [["Source", "USGS daily-values"], ["Handle", "ws://abc1234"]], preview: true, map: false, chart: true,
};
const SPARK = { type: "series", points: [[0, 1], [1, null], [2, 3]], min: 1, max: 3 };
const answers = (name: string, a: any) =>
  name === "describe_handle" && a.part === "card" ? { content: [], structuredContent: { card: CARD } }
  : name === "describe_handle" && a.part === "preview" ? { content: [], structuredContent: { preview: SPARK } }
  : name === "describe_handle" && a.part === "file" ? { content: [{ type: "resource", resource: { uri: "hydro://artifact/abc1234/abc1234.csv", mimeType: "text/csv", text: "time,value\n" } }], structuredContent: { file: { name: "abc1234.csv", mimeType: "text/csv", size: 11, uri: "hydro://artifact/abc1234/abc1234.csv" } } }
  : { isError: true, content: [{ type: "text", text: "no" }] };

test("the page: a stored result folded to one row, then opened to its preview, keys and actions", async () => {
  const page = openPage(answers);
  await tick();
  page.app.ontoolinput({ arguments: { source: "usgs", datatype: "daily-values" } });
  page.app.ontoolresult({ content: [{ type: "text", text: "Retrieved" }], structuredContent: { kind: "handle", descriptor: { handle: "ws://abc1234", kind: "timeseries" } } });
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(page.calls)), [["describe_handle", { handle: "ws://abc1234", part: "card" }]]);
  assert.equal(page.text(), "Series Discharge USGS · 05454500 2020-01-01 – 2020-12-31 ⌄");
  assert.equal(page.doc.querySelector(".body").hidden, true, "folded");
  page.doc.querySelector(".row").click();
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(page.calls[1])), ["describe_handle", { handle: "ws://abc1234", part: "preview" }]);
  assert.ok(page.doc.querySelector("svg.spark path").getAttribute("d").startsWith("M"), "the sparkline");
  assert.match(page.text(), /Units ft3\/s Points 366 Source USGS daily-values Handle ws:\/\/abc1234/);
  const buttons = [...page.doc.querySelectorAll(".actions button")].map((b: any) => b.textContent);
  assert.deepEqual(buttons, ["Download", "Chart", "Copy handle"]);
  page.doc.querySelectorAll(".actions button")[0].click();
  await tick();
  assert.equal(page.downloads[0].contents[0].resource.mimeType, "text/csv");
  page.doc.querySelectorAll(".actions button")[1].click();
  assert.equal(page.messages[0].content[0].text, "Chart ws://abc1234.");
  // Opened again, the preview is not read again.
  page.doc.querySelector(".row").click();
  page.doc.querySelector(".row").click();
  await tick();
  assert.equal(page.calls.filter((c: any) => c[1].part === "preview").length, 1);
});

test("the page: no Download or Map/Chart where the host can't, and no words of the model's", async () => {
  const page = openPage(answers, { serverTools: {} });
  await tick();
  page.app.ontoolresult({ content: [{ type: "text", text: "Retrieved 366 points. To see it on a map: make_map" }], structuredContent: { kind: "handle", descriptor: { handle: "ws://abc1234" }, next: "To see it on a map" } });
  await tick();
  page.doc.querySelector(".row").click();
  await tick();
  assert.deepEqual([...page.doc.querySelectorAll(".actions button")].map((b: any) => b.textContent), ["Copy handle"]);
  assert.doesNotMatch(page.text(), /Retrieved|make_map|To see/);
});

test("the page: a job followed until it ends, then shown as its result", async () => {
  let state = "running";
  const page = openPage((name, a) => {
    if (name === "check_job") return { content: [], structuredContent: { jobs: [{ job: "j1", label: "AORC gridded data", state, done: state === "done" ? 4 : 2, total: 4, unit: "steps", result: state === "done" ? { text: "done", handle: "ws://abc1234" } : undefined }] } };
    return answers(name, a);
  });
  await tick();
  page.app.ontoolresult({ content: [{ type: "text", text: "job" }], structuredContent: { job: { job: "j1", label: "AORC gridded data", state: "running", done: 1, total: 4, unit: "steps" }, note: "…" } });
  await tick();
  assert.equal(page.text(), "Job AORC gridded data 25%");
  await tick(2100);
  assert.deepEqual(JSON.parse(JSON.stringify(page.calls[0])), ["check_job", { job: "j1", poll: true }]);
  assert.equal(page.text(), "Job AORC gridded data 50%");
  state = "done";
  await tick(2100);
  await tick();
  assert.equal(page.text(), "Series Discharge USGS · 05454500 2020-01-01 – 2020-12-31 ⌄", "the job's result");
});

test("the page: a value given inline, and a failure", async () => {
  const page = openPage(answers);
  await tick();
  page.app.ontoolinput({ arguments: { id: "raster.zonalStats", handle: "ws://abc1234" } });
  page.app.ontoolresult({ content: [{ type: "text", text: "…" }], structuredContent: { kind: "inline", value: { mean: 12.3456, min: 1, max: 30, count: 52, note: null } } });
  await tick();
  assert.equal(page.text(), "Result raster.zonalStats 5 fields ⌄");
  page.doc.querySelector(".row").click();
  assert.match(page.text(), /mean 12\.35 min 1 max 30 count 52$/);
  const one = openPage(answers);
  await tick();
  one.app.ontoolinput({ arguments: { id: "hydrolang:analyze.stats.mean" } });
  one.app.ontoolresult({ content: [], structuredContent: { kind: "inline", value: 4.2 } });
  await tick();
  assert.equal(one.text(), "Result hydrolang:analyze.stats.mean 4.2");
  const bad = openPage(answers);
  await tick();
  bad.app.ontoolinput({ arguments: { source: "usgs", datatype: "daily-values" } });
  bad.app.ontoolresult({ isError: true, content: [{ type: "text", text: "Error: no site" }] });
  await tick();
  assert.equal(bad.text(), "usgs daily-values Failed");
});
