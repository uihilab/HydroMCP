// The geo spec suite: every op spec in geo-specs/specs, run through
// run_geo_op as a model would call it, against the running geo-transform service. Needs the
// container (docker compose up) and Postgres; not part of `npm test`.
//
//   npm run test:geo-specs                          (from packages/mcp-server)
//
// Inputs and outputs travel through the shared blob folder, so the server here uses the same
// root the container mounts (HYDRO_BLOB_ROOT or packages/mcp-server/_blobs).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { fromArrayBuffer } from "geotiff";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext, sharedBlobRoot } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { containerUrl } from "../src/geo/remote.ts";
import { tableInput } from "../src/geo/table-input.ts";
import { type GeoCase, type GeoInput, type GeoOpSpec, type Output } from "./lib/spec.ts";
import { HYDROLOGY } from "./specs/hydrology.ts";
import { TERRAIN } from "./specs/terrain.ts";
import { RASTER } from "./specs/raster.ts";
import { VECTOR } from "./specs/vector.ts";
import { TABLE } from "./specs/table.ts";
import { GRIDDED } from "./specs/gridded.ts";
import { GDAL } from "./specs/gdal.ts";

// An op taken out in the service's ops/removed.mjs is left out: it is no longer offered.
const { REMOVED } = (await import(new URL("../../../containers/geo-transform/src/ops/removed.mjs", import.meta.url).href)) as { REMOVED: Record<string, string> };
const SPECS: GeoOpSpec[] = [...HYDROLOGY, ...TERRAIN, ...RASTER, ...GRIDDED, ...VECTOR, ...TABLE, ...GDAL].filter((spec) => !(spec.id in REMOVED));
const DATA = fileURLToPath(new URL("./data/", import.meta.url));
const GRIDS = fileURLToPath(new URL("../../../containers/geo-transform/test/data/", import.meta.url));
const GRID_DTYPE: [RegExp, string][] = [[/\.grib2?$/, "application/wmo-grib2"], [/\.nc$/, "application/x-netcdf"], [/\.zarr\.zip$/, "application/zarr"]];

let ctx: ServerContext;
let client: Client;
let session: string;

before(async () => {
  const health = await fetch(`${containerUrl()}/health`).catch(() => null);
  if (!health?.ok) throw new Error(`The geo-transform service isn't answering at ${containerUrl()}: docker compose up -d first.`);
  ctx = new ServerContext({ blobRoot: sharedBlobRoot() });
  await ctx.init();
  const server = await createServer(ctx);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "geo-specs", version: "0.0.0" });
  await Promise.all([client.connect(clientT), server.connect(serverT)]);
  session = await ctx.store.createSession();
  ctx.setCurrent(session);
});

after(async () => {
  await client?.close();
  await ctx?.close();
});

const inputs = new Map<string, string>();

/** A handle for an input: a stored fixture, another op's output, or a non-raster handle. */
async function handleFor(input: GeoInput): Promise<string> {
  const key = JSON.stringify(input);
  const cached = inputs.get(key);
  if (cached) return cached;
  let handle: string;
  if (typeof input === "string") {
    const put = await ctx.store.put(session, readFileSync(join(DATA, input)), { kind: "raster", dtype: "image/tiff", forceHandle: true });
    handle = put.kind === "handle" ? put.descriptor.handle : "";
  } else if ("grid" in input) {
    const dtype = GRID_DTYPE.find(([re]) => re.test(input.grid))?.[1];
    const put = await ctx.store.put(session, readFileSync(join(GRIDS, input.grid)), { kind: "raster", dtype, forceHandle: true });
    handle = put.kind === "handle" ? put.descriptor.handle : "";
  } else if ("csv" in input) {
    const put = await ctx.store.put(session, Buffer.from(input.csv, "utf8"), { kind: "table", dtype: "text/csv", forceHandle: true });
    handle = put.kind === "handle" ? put.descriptor.handle : "";
  } else if ("series" in input) {
    const times = input.series.map((p) => p[0]);
    const put = await ctx.store.put(session, input.series, {
      kind: "timeseries", standard_name: input.name, units: input.units, forceHandle: true,
      temporal: { start: times[0], end: times[times.length - 1], step: "P1D" },
    });
    handle = put.kind === "handle" ? put.descriptor.handle : "";
  } else if ("vector" in input || "table" in input) {
    const vector = "vector" in input;
    const put = await ctx.store.put(session, vector ? input.vector : input.table, { kind: vector ? "vector" : "table", dtype: vector ? "application/geo+json" : undefined, forceHandle: true });
    handle = put.kind === "handle" ? put.descriptor.handle : "";
  } else if ("kind" in input) {
    const payload = input.kind === "vector"
      ? { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [-91.5, 41.66] } }] }
      : [{ site: "05454500", flow: 410 }];
    const put = await ctx.store.put(session, payload, { kind: input.kind, dtype: input.kind === "vector" ? "application/geo+json" : undefined, forceHandle: true });
    handle = put.kind === "handle" ? put.descriptor.handle : "";
  } else {
    const handleB = input.inputB ? await handleFor(input.inputB) : undefined;
    const r: any = await client.callTool({ name: "run_geo_op", arguments: { id: input.op, handle: await handleFor(input.input), handleB, params: await withHandles(input.params ?? {}), session } });
    assert.ok(!r.isError, `input step ${input.op} failed: ${r.content?.[0]?.text}`);
    handle = r.structuredContent.descriptor.handle;
  }
  inputs.set(key, handle);
  return handle;
}

/** Params with each { handle: input } (or a list of them) stored and given as its handle. */
async function withHandles(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const one = async (v: unknown): Promise<unknown> => (v && typeof v === "object" && !Array.isArray(v) && "handle" in v ? handleFor((v as { handle: GeoInput }).handle) : v);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) out[k] = Array.isArray(v) ? await Promise.all(v.map(one)) : await one(v);
  return out;
}

async function run(id: string, input: GeoInput, params: Record<string, unknown>, inputB?: GeoInput, as: string = session): Promise<{ error: boolean; out: Output }> {
  const handleB = inputB ? await handleFor(inputB) : undefined;
  const r: any = await client.callTool({ name: "run_geo_op", arguments: { id, handle: await handleFor(input), handleB, params: await withHandles(params), session: as } });
  const text = r.content?.map((c: any) => c.text ?? "").join("\n") ?? "";
  if (r.isError) return { error: true, out: { kind: "error", text } };
  const d = r.structuredContent?.descriptor;
  if (!d) return { error: false, out: { kind: "inline", text, inline: r.structuredContent?.value } };
  const { bytes } = await ctx.store.getBytes(d.handle);
  const out: Output = { kind: d.kind, dtype: d.dtype, text };
  const shown = (r.content ?? []).filter((c: any) => c.type === "image");
  if (shown.length) {
    // A PNG's width and height are the IHDR chunk's first two 4-byte integers (bytes 16 to 23).
    out.images = shown.map((c: any) => {
      const png = Buffer.from(c.data, "base64");
      return { mimeType: c.mimeType, width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    });
  }
  if (d.kind === "raster" && (!d.dtype || d.dtype === "image/tiff")) {
    const tiff = await fromArrayBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const image = await tiff.getImage();
    const [values] = (await image.readRasters()) as unknown as Float32Array[];
    const keys = image.getGeoKeys() as Record<string, number> | null;
    out.raster = { width: image.getWidth(), height: image.getHeight(), values, epsg: keys?.ProjectedCSTypeGeoKey ?? keys?.GeographicTypeGeoKey, nodata: image.getGDALNoData() };
  } else if (d.kind === "vector") {
    out.geojson = JSON.parse(bytes.toString("utf8"));
  } else if (d.kind === "table") {
    out.rows = JSON.parse(bytes.toString("utf8"));
  } else if (d.kind === "timeseries") {
    out.rows = tableInput(JSON.parse(bytes.toString("utf8")), d)?.rows;
    out.series = { standard_name: d.standard_name, units: d.units, step: d.temporal?.step, start: d.temporal?.start, end: d.temporal?.end, derivedFrom: d.derived_from };
  }
  return { error: false, out };
}

/** The standard cases every op gets, from its params; then the spec's own. */
function casesFor(spec: GeoOpSpec): GeoCase[] {
  const base = spec.baseline;
  const cases: GeoCase[] = [{ id: "baseline", desc: "a known-good call", input: base.input, params: base.params, expect: "ok", check: base.check }];
  for (const p of spec.params) {
    if (!p.required && !p.noOptionalCase) {
      const rest = Object.fromEntries(Object.entries(base.params).filter(([k]) => !p.replaces?.includes(k)));
      cases.push({ id: `optional:${p.name}`, desc: `optional ${p.name}=${JSON.stringify(p.example)}`, params: { ...rest, [p.name]: p.example }, expect: "ok" });
    }
    // A list param's allowed value goes as a list of one.
    for (const v of p.allowed ?? []) cases.push({ id: `allowed:${p.name}=${v}`, desc: `${p.name}=${v}`, params: { ...base.params, [p.name]: p.type === "array" ? [v] : v }, expect: "ok" });
    if (p.required) {
      const { [p.name]: _, ...rest } = base.params;
      cases.push({ id: `missing:${p.name}`, desc: `without the required ${p.name}`, params: rest, expect: "reject", mentions: new RegExp(p.name) });
    }
    if (p.wrongValue !== undefined) {
      cases.push({ id: `wrong-value:${p.name}`, desc: `${p.name}=${JSON.stringify(p.wrongValue)}`, params: { ...base.params, [p.name]: p.wrongValue }, expect: "reject", mentions: new RegExp(p.name) });
    }
    if (p.misspelling) {
      const { [p.name]: v, ...rest } = { ...base.params, [p.name]: base.params[p.name] ?? p.example };
      cases.push({ id: `misspelled:${p.name}`, desc: `'${p.misspelling}' for '${p.name}'`, params: { ...rest, [p.misspelling]: v }, expect: "reject", mentions: new RegExp(`${p.name}`) });
    }
  }
  cases.push({ id: "unknown-param", desc: "a param the op doesn't have", params: { ...base.params, colour: "blue" }, expect: "reject", mentions: /colour/ });
  const kind = spec.kind ?? spec.id.split(".")[0];
  // A raster op gets a vector and a table handle; vector and table specs add their own cases.
  for (const other of (["vector", "table"] as const).filter((k) => k !== kind)) {
    // The refusal must say what it got (the op's own id already names the kind it wanted, so
    // matching that would pass any error, e.g. GDAL's "rasterSize is null").
    cases.push({ id: `wrong-kind:${other}`, desc: `a ${other} handle instead of a ${kind}`, input: { kind: other }, params: base.params, expect: "reject", mentions: new RegExp(`\\b${other}\\b`, "i") });
  }
  return [...cases, ...(spec.cases ?? [])];
}

for (const spec of SPECS) {
  for (const c of casesFor(spec)) {
    test(`${spec.id} ${c.id}: ${c.desc}`, { todo: c.known }, async () => {
      const { error, out } = await run(spec.id, c.input ?? spec.baseline.input, c.params ?? spec.baseline.params, c.inputB ?? spec.baseline.inputB, c.session);
      if (c.expect === "reject") {
        assert.ok(error, `accepted; expected a refusal${c.mentions ? ` mentioning ${c.mentions}` : ""}`);
        if (c.mentions) assert.match(out.text, c.mentions, `refused, but the message doesn't say what's wrong: ${out.text.slice(0, 200)}`);
        return;
      }
      assert.ok(!error, out.text.slice(0, 300));
      const problem = c.check?.(out) ?? null;
      assert.equal(problem, null);
    });
  }
}

// What a run leaves behind: a provenance row whether it worked or not, and no file
// in the blob folder's scratch directories.
test("a run that fails in the service logs a row, and no run leaves an output file", async () => {
  const fresh = await ctx.store.createSession();
  const dem = await ctx.store.put(fresh, readFileSync(join(DATA, "valley-utm.tif")), { kind: "raster", dtype: "image/tiff", forceHandle: true });
  const handle = dem.kind === "handle" ? dem.descriptor.handle : "";
  const call = (id: string, params: Record<string, unknown>) => client.callTool({ name: "run_geo_op", arguments: { id, handle, params, session: fresh } }) as Promise<any>;
  assert.ok(!(await call("raster.slope", {})).isError);
  // Past the server's checks (a number is a valid operand), refused by the op: clamp needs a pair.
  assert.ok((await call("raster.bandMath", { op: "clamp", operand: 5 })).isError);
  // Refused by the server's checks: never sent, so not a run.
  assert.ok((await call("raster.slope", { colour: "blue" })).isError);
  const rows = await ctx.store.lineage(fresh);
  assert.deepEqual(rows.map((r) => [(r.params as any).op, r.status]), [["slope", "ok"], ["bandMath", "error"]]);
  for (const dir of ["_geo_in", "_geo_out"]) {
    const left = existsSync(join(sharedBlobRoot(), dir)) ? readdirSync(join(sharedBlobRoot(), dir)) : [];
    assert.deepEqual(left, [], `files left in ${dir}`);
  }
});

// Plausible wrong-shaped params are converted quietly (src/geo/coerce.ts), and one that would need
// a guess is refused.
test("a number, a bbox or params written as text run as the values they hold", async () => {
  const fresh = await ctx.store.createSession();
  const dem = await ctx.store.put(fresh, readFileSync(join(DATA, "valley-utm.tif")), { kind: "raster", dtype: "image/tiff", forceHandle: true });
  const handle = dem.kind === "handle" ? dem.descriptor.handle : "";
  const call = (id: string, params: unknown) => client.callTool({ name: "run_geo_op", arguments: { id, handle, params, session: fresh } }) as Promise<any>;
  const text = (r: any) => r.content?.map((c: any) => c.text ?? "").join("\n") ?? "";
  // What the result holds: the reply without its first line and the new handle.
  const first = (r: any) => text(r).split("\n").slice(1).filter((l: string) => !l.startsWith("handle:")).join("\n");
  for (const [id, given, canonical] of [
    ["raster.clipToPixelWindow", { window: "2,3,6,7" }, { window: [2, 3, 6, 7] }],
    ["raster.clipToPixelWindow", { window: "[2, 3, 6, 7]" }, { window: [2, 3, 6, 7] }],
    ["raster.bandMath", { op: "*", operand: "2" }, { op: "*", operand: 2 }],
    ["raster.bandMath", '{"op": "*", "operand": 2}', { op: "*", operand: 2 }],
    ["raster.hillshade", { azimuth: " 270 " }, { azimuth: 270 }],
  ] as const) {
    const [a, b] = [await call(id, given), await call(id, canonical)];
    assert.ok(!a.isError, `${id} ${JSON.stringify(given)}: ${text(a).slice(0, 300)}`);
    assert.equal(first(a), first(b), `${id} ${JSON.stringify(given)}`);
  }
  // Pixels or degrees: a guess, so refused with the shape wanted.
  const guess = await call("raster.watershed", { pourPoint: "10,20" });
  assert.ok(guess.isError && /Param 'pourPoint' must be an object, got '10,20'/.test(text(guess)), text(guess));
  // Text that isn't a number stays text, and is refused.
  assert.ok((await call("raster.bandMath", { op: "*", operand: "two" })).isError);
});

// The op descriptors (containers/geo-transform/src/ops/meta.mjs, served by GET /ops) held to the
// specs, as datasource-catalog.test.ts holds the catalog to the vendor specs.
for (const spec of SPECS) {
  test(`${spec.id}: describe_geo_op matches the spec`, async () => {
    const r: any = await client.callTool({ name: "describe_geo_op", arguments: { id: spec.id } });
    assert.ok(!r.isError, r.content?.[0]?.text);
    const d = r.structuredContent.descriptor;
    const problems: string[] = [];
    const byName = new Map<string, any>(d.params.map((p: any) => [p.name, p]));
    for (const p of spec.params) {
      const m = byName.get(p.name);
      if (!m) { problems.push(`missing ${p.name}`); continue; }
      if (Boolean(m.required) !== Boolean(p.required)) problems.push(`${p.name} required=${Boolean(m.required)}, spec says ${Boolean(p.required)}`);
      if (p.default !== undefined && JSON.stringify(m.default) !== JSON.stringify(p.default)) problems.push(`${p.name} default ${JSON.stringify(m.default)}, spec ${JSON.stringify(p.default)}`);
      if (p.units && m.units !== p.units) problems.push(`${p.name} has no units (spec: ${p.units})`);
    }
    for (const name of byName.keys()) if (!spec.params.some((p) => p.name === name)) problems.push(`undocumented in the spec: ${name}`);
    if (!d.consumes) problems.push(`doesn't say what it consumes (spec: ${spec.consumes})`);
    if (!d.produces) problems.push(`doesn't say what it produces (spec: ${spec.produces})`);
    assert.deepEqual(problems, []);
  });
}
