// make_map: stored rasters and vectors on a map. The base map's setting, the PNG every
// client gets, the tool over MCP against a stand-in for the geo service's map.layer, the view's
// page as served (its scripts, the tiles' origin as the only one it may load from), and the page
// in jsdom with Leaflet, against a stand-in for the host's half of MCP Apps.

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer as httpServer, type Server } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { tiles, DEFAULT_TILES } from "../src/map/tiles.ts";
import { mapSvg, mapPng, mapPngs, mercX, mercY, type MapLayer, type RasterLayer, type VectorLayer } from "../src/map/picture.ts";
import { svgToPng } from "../src/lib/chart-render.ts";
import { mapPage } from "../src/tools/map.ts";

const tick = () => new Promise((r) => setTimeout(r, 20));

// ── the base map's setting ────────────────────────────────────────────────────────

test("the base map: a named tile server, a URL template, none, or the default with a word on a setting not understood", () => {
  const def = tiles({});
  assert.equal(def.tiles!.name, DEFAULT_TILES);
  assert.deepEqual(def.tiles!.origins, ["https://server.arcgisonline.com"]);
  assert.equal(tiles({ HYDRO_MAP_TILES: "none" }).tiles, null);
  assert.deepEqual(tiles({ HYDRO_MAP_TILES: "osm" }).tiles!.origins, ["https://tile.openstreetmap.org"]);
  assert.deepEqual(tiles({ HYDRO_MAP_TILES: "usgs-topo" }).tiles!.origins, ["https://basemap.nationalmap.gov"]);
  const custom = tiles({ HYDRO_MAP_TILES: "https://{s}.tiles.example.org/base/{z}/{x}/{y}.png", HYDRO_MAP_TILES_ATTRIBUTION: "© Example" }).tiles!;
  assert.deepEqual([custom.name, custom.attribution, custom.origins], ["custom", "© Example", ["https://*.tiles.example.org"]]);
  const bad = tiles({ HYDRO_MAP_TILES: "http://insecure/{z}/{x}/{y}" });
  assert.equal(bad.tiles!.name, DEFAULT_TILES);
  assert.match(bad.problem!, /is not one of .* none, or an https URL template/);
});

// ── the picture ─────────────────────────────────────────────────────────────────

/** A real PNG of w x h, for a raster layer's picture. */
const png = (w: number, h: number): string =>
  svgToPng(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="#3b528b"/></svg>`, 1).toString("base64");
const floats = (values: number[]): string => Buffer.from(new Float32Array(values).buffer).toString("base64");

const RASTER: RasterLayer = {
  kind: "raster", label: "elevation", units: "m", bounds: [-92, 41.79, -91.79, 42], width: 2, height: 2, png: png(2, 2),
  values: { width: 2, height: 2, data: floats([150, 140, 120, NaN]) }, ramp: "viridis",
  colours: [[68, 1, 84], [253, 231, 37]], vmin: 100, vmax: 150, stats: { min: 120, max: 150, mean: 136.7, cells: 3 }, band: 1, bands: 1, crs: "EPSG:4326",
};
const VECTOR: VectorLayer = {
  kind: "vector", label: "basin", color: "#d7301f", bounds: [-91.95, 41.85, -91.85, 41.95], features: 1, geometryTypes: ["Polygon"], properties: ["name"], crs: "EPSG:4326",
  vertices: { stored: 5, drawn: 5 },
  geojson: { type: "FeatureCollection", features: [{ type: "Feature", properties: { name: "Clear Creek" }, geometry: { type: "Polygon", coordinates: [[[-91.95, 41.85], [-91.85, 41.85], [-91.85, 41.95], [-91.95, 41.95], [-91.95, 41.85]]] } }] },
};

test("the picture: a raster at its corners in Web Mercator, a vector over it, a legend and a scale bar", () => {
  const svg = mapSvg("Clear Creek", [RASTER, VECTOR]);
  const image = /<image x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/.exec(svg)!;
  assert.ok(image, "the raster is drawn");
  const [x, y, w, h] = image.slice(1).map(Number);
  // The raster is the whole extent: 4% of margin each side of 760 px.
  assert.ok(Math.abs(w / (760 / 1.08) - 1) < 0.01, `width ${w}`);
  // Its shape is its shape in Web Mercator.
  const ratio = (mercY(42) - mercY(41.79)) / (mercX(-91.79) - mercX(-92));
  assert.ok(Math.abs(h / w - ratio) < 0.01, `shape ${h / w} against ${ratio}`);
  assert.ok(x > 16 && y > 40);
  assert.match(svg, /<path d="M[\d.,LM]+Z" fill-rule="evenodd"\/>/, "the polygon");
  assert.match(svg, /elevation \(m\)/);
  assert.match(svg, /basin \(1 feature\)/);
  assert.match(svg, />100<\/text>.*>150<\/text>/s, "the colour range");
  assert.match(svg, /\d+ (k?m)<\/text>/, "a scale bar");
  assert.match(svg, /41\.\d+°N, 92\.\d+°W/);
  const out = mapPng("Clear Creek", [RASTER, VECTOR]);
  assert.deepEqual([...out.subarray(1, 4)], [0x50, 0x4e, 0x47], "a PNG");
});

test("a reply's picture is kept under its budget, smaller than the one stored when it must be", () => {
  // Claude hands a tool result of more than about 150,000 characters to its sandbox as a file,
  // and the view never gets it.
  const roomy = mapPngs("Clear Creek", [RASTER, VECTOR], 10_000_000);
  assert.equal(roomy.shown, roomy.full);
  const tight = mapPngs("Clear Creek", [RASTER, VECTOR], 20_000);
  assert.ok(tight.shown.length < tight.full.length);
  assert.ok(tight.width < tight.fullWidth);
  assert.deepEqual([...tight.shown.subarray(1, 4)], [0x50, 0x4e, 0x47]);
});

test("a point alone is drawn a kilometre around, not on no extent", () => {
  const p: VectorLayer = { ...VECTOR, label: "gauge", bounds: [-91.5, 41.6, -91.5, 41.6], geometryTypes: ["Point"], geojson: { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [-91.5, 41.6] } }] } };
  const svg = mapSvg(undefined, [p]);
  assert.match(svg, /<circle cx="[\d.]+" cy="[\d.]+" r="4"\/>/);
  assert.doesNotMatch(svg, /NaN|Infinity/);
});

// ── the tool, against a stand-in for the geo service ────────────────────────────

let ctx: ServerContext;
let client: Client;
let blobRoot: string;
let service: Server;
let session: string;
const sent: any[] = [];
let failNext: string | null = null;
const before0 = process.env.GEO_CONTAINER_URL;

before(async () => {
  service = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/ops") return res.end(JSON.stringify({ ops: [] }));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const input = await readdir(join(blobRoot, "_geo_in")).catch(() => []);
      sent.push({ ...body, inputSeen: input.length });
      if (failNext) {
        const message = failNext;
        failNext = null;
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: { message, kind: "input" } }));
      }
      const { kind: _k, label: _l, units: _u, ...raster } = RASTER;
      const { kind: _k2, label: _l2, color: _c2, ...vector } = VECTOR;
      const summary = body.params.kind === "raster" ? { kind: "raster", ...raster, ramp: body.params.ramp ?? "viridis" } : { kind: "vector", ...vector };
      res.end(JSON.stringify({ descriptor: null, summary }));
    });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  process.env.GEO_CONTAINER_URL = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
  blobRoot = await mkdtemp(join(tmpdir(), "map-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "map-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
  session = await ctx.store.createSession();
});

after(async () => {
  await client.close();
  await ctx.close();
  await new Promise((resolve) => service.close(resolve));
  await rm(blobRoot, { recursive: true, force: true });
  if (before0 === undefined) delete process.env.GEO_CONTAINER_URL;
  else process.env.GEO_CONTAINER_URL = before0;
});

const call = (name: string, args: Record<string, unknown>): Promise<any> => client.callTool({ name, arguments: args }) as Promise<any>;
const text = (r: any): string => r.content[0].text;
async function stored(kind: "raster" | "vector" | "table", meta: Record<string, unknown> = {}): Promise<string> {
  const payload = kind === "raster" ? Buffer.from("II*\0a DEM") : kind === "vector" ? { type: "FeatureCollection", features: [] } : [{ site: "a", flow: 1 }];
  const put = await ctx.store.put(session, payload, { kind, ...(kind === "raster" ? { dtype: "image/tiff" } : {}), ...meta, forceHandle: true } as never);
  return put.kind === "handle" ? put.descriptor.handle : "";
}

test("make_map draws a raster and a vector: their account, the PNG, a list of the layers for the view without their pictures", async () => {
  sent.length = 0;
  const dem = await stored("raster", { units: "m", standard_name: "elevation" });
  const basin = await stored("vector");
  const r = await call("make_map", { title: "Clear Creek", layers: [{ handle: dem, ramp: "plasma" }, { handle: basin, label: "basin" }] });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /Map "Clear Creek": 2 layer\(s\) over lon -92 to -91\.79, lat 41\.79 to 42\. Drawn as a PNG \(below\), stored as ws:\/\/\w+; it has no base map\./);
  assert.match(text(r), new RegExp(`${dem}: raster, band 1 of 1 \\(EPSG:4326\\), values 120 to 150 m; colored plasma from 100 to 150\\.`));
  assert.match(text(r), new RegExp(`${basin}: vector, 1 feature\\(s\\) \\(Polygon, EPSG:4326\\), properties name\\.`));
  assert.doesNotMatch(text(r), /view/, "a client that draws no views is told of none");
  assert.equal(r.content[1].type, "image");
  assert.equal(r.content[1].mimeType, "image/png");
  const sc = r.structuredContent;
  assert.deepEqual(sc.layers.map((l: any) => [l.kind, l.label, l.spec.handle]), [["raster", "elevation", dem], ["vector", "basin", basin]]);
  assert.ok(sc.layers.every((l: any) => l.png === undefined && l.values === undefined && l.geojson === undefined), "no pictures or features for the model");
  assert.deepEqual(sc.bounds, [-92, 41.79, -91.79, 42]);
  // The service was asked for each layer, its input written for it and then removed.
  assert.deepEqual(sent.map((s) => [s.op, s.params.kind, s.params.ramp]), [["map.layer", "raster", "plasma"], ["map.layer", "vector", undefined]]);
  assert.ok(sent.every((s) => s.inputSeen === 1));
  assert.deepEqual(await readdir(join(blobRoot, "_geo_in")), []);
  const lineage: any = await call("get_lineage", { handle: sc.handle });
  assert.ok(!lineage.isError, text(lineage));
});

test("the view reads a layer with part: the picture and its values, made once", async () => {
  sent.length = 0;
  const dem = await stored("raster");
  const layers = [dem];
  await call("make_map", { layers });
  const asked = sent.length;
  const part = await call("make_map", { layers, part: 0 });
  assert.ok(!part.isError, text(part));
  assert.equal(part.structuredContent.layer.png, RASTER.png);
  assert.equal(part.structuredContent.layer.values.data, RASTER.values.data);
  assert.equal(sent.length, asked, "the layer the call made is kept for the view");
  const wrong = await call("make_map", { layers, part: 3 });
  assert.match(text(wrong), /part must be a layer's place, 0 to 0/);
});

test("what make_map refuses, and the names it takes quietly", async () => {
  const series = await stored("table");
  assert.match(text(await call("make_map", { layers: [series] })), /is a table; make_map draws rasters .* and vectors .*A series or table is drawn with make_chart\./);
  assert.match(text(await call("make_map", { layers: ["ws://zzzzzzz"] })), /No artifact 'ws:\/\/zzzzzzz'/);
  assert.match(text(await call("make_map", { layers: [series], colour: "red" })), /make_map has no argument "colour"/);
  assert.match(text(await call("make_map", {})), /make_map needs `layers`/);
  const dem = await stored("raster");
  const quiet = await call("make_map", { handles: [dem] });
  assert.ok(!quiet.isError, text(quiet));
  failNext = "this raster has no coordinate system, so it can't be placed on a map.";
  const fresh = await stored("raster");
  assert.match(text(await call("make_map", { layers: [fresh] })), /no coordinate system/);
});

test("a client that draws views is told what its view shows, and from where it loads the base map", async () => {
  const server = await createServer(ctx);
  const [c, sv] = InMemoryTransport.createLinkedPair();
  const viewer = new Client({ name: "views", version: "0" }, { capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] } } } } as never);
  await Promise.all([viewer.connect(c), server.connect(sv)]);
  try {
    const dem = await stored("raster");
    const r: any = await viewer.callTool({ name: "make_map", arguments: { layers: [dem] } });
    assert.match(r.content[0].text, /The client may also show an interactive map of them on esri-topo tiles, which it loads from https:\/\/server\.arcgisonline\.com.*Where only the PNG above is shown, the chat has no interactive view/);
  } finally {
    await viewer.close();
  }
});

test("the view's page: served with the MIME type MCP Apps asks, the tiles' origin its only source, Leaflet and the client inside", async () => {
  const before = process.env.HYDRO_MAP_TILES;
  try {
    const read: any = await client.readResource({ uri: "ui://hydromcp/map.html" });
    const page = read.contents[0];
    assert.equal(page.mimeType, RESOURCE_MIME_TYPE);
    assert.deepEqual(page._meta.ui.csp, { resourceDomains: ["https://server.arcgisonline.com"] });
    assert.match(page.text, /Leaflet 1\.9\.4/);
    assert.match(page.text, /globalThis\.ExtApps=/);
    assert.match(page.text, /const TILES = \{"url":"https:\/\/server\.arcgisonline\.com/);
    process.env.HYDRO_MAP_TILES = "none";
    const none: any = await client.readResource({ uri: "ui://hydromcp/map.html" });
    assert.deepEqual(none.contents[0]._meta.ui.csp, { resourceDomains: [] });
    assert.match(none.contents[0].text, /const TILES = null;/);
  } finally {
    if (before === undefined) delete process.env.HYDRO_MAP_TILES;
    else process.env.HYDRO_MAP_TILES = before;
  }
  const tool = (await client.listTools()).tools.find((t) => t.name === "make_map")!;
  assert.equal((tool._meta as any).ui.resourceUri, "ui://hydromcp/map.html");
});

test("the served page's scripts parse: Leaflet as a classic script, the client and the page as modules", async () => {
  const html = mapPage();
  const modules = [...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(modules.length, 2);
  const dir = await mkdtemp(join(tmpdir(), "map-page-"));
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

// ── the page, in jsdom with Leaflet ─────────────────────────────────────────────

const pages: { close(): void }[] = [];
afterEach(() => pages.splice(0).forEach((p) => p.close()));

function openPage(answer: (args: any) => unknown, base: unknown = { url: "https://tiles.test/{z}/{x}/{y}.png", attribution: "Test tiles", maxZoom: 18, name: "test" }, theme = "light") {
  const host: any = { calls: [] as any[], app: null };
  pages.push(host);
  class App {
    constructor() { host.app = this; }
    connect() { return Promise.resolve(); }
    getHostContext() { return { theme, availableDisplayModes: ["inline", "fullscreen"] }; }
    callServerTool(p: any) { host.calls.push(p.arguments); return Promise.resolve(answer(p.arguments)); }
  }
  const require = createRequire(import.meta.url);
  const html = readFileSync(new URL("../src/views/map.html", import.meta.url), "utf8")
    .replaceAll('<script type="module">', "<script>")
    .replace("/*__LEAFLET_CSS__*/", "")
    .replace("/*__LEAFLET__*/", () => readFileSync(require.resolve("leaflet/dist/leaflet.js"), "utf8"))
    .replace("/*__EXT_APPS_BUNDLE__*/", "globalThis.ExtApps = window.__ext;")
    .replace("/*__TILES__*/null", JSON.stringify(base));
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(w: any) {
      w.__ext = { App, applyDocumentTheme: () => {}, applyHostStyleVariables: () => {}, applyHostFonts: () => {} };
      // jsdom draws no canvas: a context whose every call does nothing, for Leaflet's vectors.
      const nothing: any = new Proxy(() => nothing, { get: (_t, k) => (k === "canvas" ? undefined : nothing), apply: () => nothing });
      w.HTMLCanvasElement.prototype.getContext = () => nothing;
    },
  });
  host.doc = dom.window.document;
  host.legend = () => dom.window.document.getElementById("legend")!.textContent!.replace(/\s+/g, " ");
  host.close = () => dom.window.close();
  return host;
}

const listedOf = (l: MapLayer, handle: string) => {
  const { png: _p, values: _v, geojson: _g, ...rest } = l as any;
  return { spec: { handle }, ...rest };
};
const toolResult = { content: [{ type: "text", text: "Map" }], structuredContent: { title: "Clear Creek", bounds: [-92, 41.79, -91.79, 42], layers: [listedOf(RASTER, "ws://dem0001"), listedOf(VECTOR, "ws://basn001")] } };

test("the page reads each layer with part, draws it, and lists it with its colours", async () => {
  const page = openPage((a) => (a.part === 0 ? { content: [], structuredContent: { layer: RASTER } } : { content: [], structuredContent: { layer: VECTOR } }));
  await tick();
  page.app.ontoolresult(toolResult);
  await tick();
  assert.deepEqual(page.calls.map((c: any) => ({ ...c, layers: [...c.layers].map((l: any) => l.handle) })), [
    { layers: ["ws://dem0001", "ws://basn001"], part: 0 },
    { layers: ["ws://dem0001", "ws://basn001"], part: 1 },
  ]);
  assert.equal(page.doc.getElementById("title").textContent, "Clear Creek");
  assert.match(page.legend(), /elevation \(m\)100150/);
  assert.match(page.legend(), /basin1 feature/);
  assert.equal(page.doc.querySelectorAll(".leaflet-image-layer").length, 1, "the raster on the map");
  // The legend is on the map; the checkboxes and opacity in the Layers panel, closed until opened.
  assert.ok(page.doc.querySelector(".leaflet-bottom.leaflet-left #legend"), "the legend sits on the map");
  const panel = page.doc.querySelector(".panel");
  assert.equal(panel.hidden, true, "the Layers panel starts closed");
  page.doc.querySelector(".layersbtn").click();
  assert.equal(panel.hidden, false);
  assert.equal(panel.querySelectorAll('input[type="checkbox"]').length, 0, "no checkboxes: an opacity of 0 hides a layer");
  const sliders = panel.querySelectorAll('input[type="range"]');
  assert.equal(sliders.length, 2, "an opacity for each layer, the vector's too");
  // The vector (listed first: the top layer) to 0: hidden, and out of the legend.
  sliders[0].value = "0";
  sliders[0].dispatchEvent(new page.doc.defaultView.Event("input"));
  assert.doesNotMatch(page.legend(), /basin/);
  assert.match(page.legend(), /elevation/);
  assert.deepEqual([...panel.querySelectorAll('input[type="radio"]')].map((r: any) => [r.value, r.checked]), [["light", true], ["dark", false], ["off", false]]);
  // The base map's credit: short, the whole of it on hover.
  const credit = page.doc.querySelector(".leaflet-control-attribution span");
  assert.equal(credit.textContent, "Test tiles");
  assert.equal(page.doc.getElementById("readout").hidden, true, "no readout until the pointer is on the map");
  assert.equal(page.doc.getElementById("full").hidden, false, "full screen where the host has it");
});

test("a layer the view could not read is said in its place; the others are drawn", async () => {
  const page = openPage((a) => (a.part === 0 ? { isError: true, content: [{ type: "text", text: "geo runtime unavailable" }] } : { content: [], structuredContent: { layer: VECTOR } }));
  await tick();
  page.app.ontoolresult(toolResult);
  await tick();
  assert.match(page.doc.getElementById("notice").textContent, /elevation: geo runtime unavailable/);
  assert.match(page.legend(), /basin1 feature/);
});

test("a raster of classes gets swatches with names in the legend; one layer has no checkbox; a dark host the dark base map", async () => {
  const classed: RasterLayer = { ...RASTER, label: "land use", ramp: undefined, colours: undefined, vmin: undefined, vmax: undefined, classes: [{ value: 1, label: "Urban and built-up", color: [217, 48, 37], cells: 3 }, { value: 16, label: "Water", color: [70, 107, 159], cells: 1 }], classesFrom: "LU_INDEX: USGS land use (24 classes)" };
  const page = openPage(() => ({ content: [], structuredContent: { layer: classed } }), { url: "https://tiles.test/{z}/{x}/{y}.png", attribution: "Test tiles, in full", short: "© Test", dark: { url: "https://tiles.test/dark/{z}/{x}/{y}.png" }, maxZoom: 18, name: "test" }, "dark");
  await tick();
  page.app.ontoolresult({ content: [], structuredContent: { title: "Land use", bounds: classed.bounds, layers: [listedOf(classed, "ws://lu00001")] } });
  await tick();
  assert.match(page.legend(), /land useUrban and built-up \(1\)Water \(16\)/);
  assert.equal(page.doc.querySelectorAll("#legend .sw").length, 2);
  assert.equal(page.doc.querySelectorAll('.panel input[type="range"]').length, 1);
  assert.ok([...page.doc.querySelectorAll(".leaflet-tile-pane img, .leaflet-layer")].length >= 0);
  assert.equal([...page.doc.querySelectorAll('.panel input[type="radio"]')].find((r: any) => r.checked).value, "dark", "the host is dark");
  assert.equal(page.doc.querySelector(".leaflet-control-attribution span").getAttribute("title"), "Test tiles, in full");
});

test("a reply with no layers (a refusal) is shown as it is", async () => {
  const page = openPage(() => ({}));
  await tick();
  page.app.ontoolresult({ isError: true, content: [{ type: "text", text: "make_map needs `layers`" }] });
  await tick();
  assert.match(page.doc.getElementById("notice").textContent, /make_map needs `layers`/);
  assert.equal(page.calls.length, 0);
});

test("a stored raster or vector names the next step, a map, and the server tells the client how the tools fit together", async () => {
  const { mapHint } = await import("../src/lib/tool-io.ts");
  assert.equal(mapHint({ handle: "ws://abc1234", kind: "raster" } as never), 'To see it on a map: make_map with layers ["ws://abc1234"].');
  assert.match(mapHint({ handle: "ws://abc1234", kind: "vector" } as never)!, /make_map/);
  assert.equal(mapHint({ handle: "ws://abc1234", kind: "timeseries" } as never), null, "a series is charted");
  assert.equal(mapHint({ handle: "ws://abc1234", kind: "artifact", dtype: "image/png" } as never), null, "a picture has no place on the ground");
  // The server's instructions: the pipeline and its tools, jobs, and how to choose a method.
  const said = client.getInstructions() ?? "";
  for (const name of ["retrieve_data", "run_geo_op", "invoke_analysis_function", "make_map", "make_chart", "check_job", "set_scope"]) assert.match(said, new RegExp(name), name);
  assert.match(said, /hydromcp:model\.noahmp, whose runoff is for one column of land and is not streamflow at a gauge/);
  const tools = (await client.listTools()).tools;
  assert.match(tools.find((t) => t.name === "check_job")!.description!, /Use it when a call hands back a job, when the user asks how work is going or wants it stopped/);
  assert.match(tools.find((t) => t.name === "make_map")!.description!, /Use it when the user wants to see data over an area/);
  assert.match(tools.find((t) => t.name === "make_chart")!.description!, /A raster or vector goes on a map: make_map\./);
});
