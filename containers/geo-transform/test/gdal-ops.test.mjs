// GDAL's own algorithms as ops (src/gdal/ops.mjs): every offered algorithm is
// described and registered, and a run of each shape (one input, a dataset param, several inputs,
// a report, a multidimensional file) gives GDAL's answer as a handle's bytes or inline, with no
// path of the service's in anything it says.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { getOp, opIds } from "../src/ops/index.mjs";
import { GDAL_META } from "../src/gdal/ops.mjs";
import { LISTING } from "../src/gdal/listing.mjs";
import { ADDED_GDAL, REMOVED } from "../src/ops/added.mjs";
import { OVERLAY } from "../src/gdal/overlay.mjs";
import { G, OP_META } from "../src/ops/meta.mjs";
import { RELAY_SUMMARY, RELAY_KEYWORDS, RELAY_UNITS, relayed, RELAY_BACKGROUND } from "../src/ops/gdal-relay.mjs";
import { setGeojsonCrs } from "../src/ops/crs.mjs";
import { v21Bytes, demBytes, UTM, V21, grid, json, parse, square, point, fc } from "./fixtures.mjs";

const run = (id, params, inputs) => getOp(id)({ params, inputs });
const utm = (gj) => (setGeojsonCrs(gj, "EPSG:26915"), gj);
/** Nothing the service says names its own folder. */
const noPath = (value) => assert.doesNotMatch(JSON.stringify(value), /\/tmp\/|gdal-[A-Za-z0-9]{6}/);
/** The UTM valley's extent: x 620000 to 620630, y 4614370 to 4615000 (30 m cells). */
const X0 = 620000, Y1 = 4615000;

test("every offered GDAL algorithm is an op, described without the service's own arguments", () => {
  const offered = Object.entries(LISTING).filter(([, d]) => d.list).map(([id]) => `gdal.${id}`);
  // GDAL's 72 we offer, with the ones offered by a file in src/ops/added/, less the ones taken out
  // in src/ops/removed.mjs.
  assert.equal(offered.length, 72 + ADDED_GDAL.length - Object.keys(REMOVED).filter((id) => id.startsWith("gdal.")).length);
  assert.deepEqual(Object.keys(GDAL_META).sort(), offered.sort());
  const ids = new Set(opIds());
  for (const id of offered) {
    assert.ok(ids.has(id) && getOp(id), `${id} is not registered`);
    const d = GDAL_META[id];
    const names = d.params.map((p) => p.name);
    for (const hidden of ["output", "output-format", "creation-option", "overwrite", "open-option", "input-format", "output-string"]) {
      assert.ok(!names.includes(hidden), `${id} shows '${hidden}'`);
    }
    assert.ok(d.consumes.kind === "raster" || d.consumes.kind === "vector", `${id} consumes ${d.consumes.kind}`);
    assert.match(d.notes, /gdal\.org/);
  }
  const zonal = GDAL_META["gdal.raster.zonal-stats"];
  assert.deepEqual(zonal.params.find((p) => p.name === "zones"), { ...zonal.params.find((p) => p.name === "zones"), type: "handle", required: true, kinds: ["raster", "vector"] });
  assert.equal(GDAL_META["gdal.raster.mosaic"].params[0].type, "handle[]");
  assert.deepEqual(GDAL_META["gdal.raster.slope"].params.find((p) => p.name === "unit").allowed, ["degree", "percent"]);
  assert.equal(GDAL_META["gdal.raster.info"].produces.kind, "inline");
});

test("every offered algorithm is relayed under a summary of ours, with GDAL's own kept beside it", () => {
  const offered = Object.entries(LISTING).filter(([, d]) => d.list).map(([id]) => `gdal.${id}`).sort();
  // An algorithm a GDAL upgrade adds is listed under GDAL's line until it has a summary here; a
  // summary for one no longer offered is a leftover.
  assert.deepEqual(Object.keys(RELAY_SUMMARY).sort(), offered);
  const served = relayed(offered.map((id) => ({ id, ...GDAL_META[id] })));
  for (const op of served) {
    assert.equal(op.summary, RELAY_SUMMARY[op.id]);
    // GDAL's line, as its catalog has it, with the command it is.
    assert.match(op.gdalSummary, /\(GDAL's `gdal [a-z -]+`\)\.$/, op.id);
    assert.equal(op.gdalSummary, GDAL_META[op.id].summary);
    // Its keywords are GDAL's overlay's, then the relay's own: each new, and in lower case.
    const own = GDAL_META[op.id].keywords, more = RELAY_KEYWORDS[op.id] ?? [];
    assert.deepEqual(op.keywords, [...own, ...more], op.id);
    for (const k of more) assert.ok(k === k.toLowerCase() && !own.includes(k) && more.indexOf(k) === more.lastIndexOf(k), `${op.id}: '${k}'`);
    // The rest of the descriptor is GDAL's: the relay changes nothing a call is checked against,
    // and adds to what it produces only the units of it, and whether it may run as a job.
    const { units: _u, unitsBy: _b, ...produced } = op.produces ?? {};
    const { background, ...rest } = op;
    assert.equal(background, RELAY_BACKGROUND.has(op.id) ? true : undefined, op.id);
    assert.deepEqual({ ...rest, summary: null, gdalSummary: null, keywords: null, produces: op.produces ? produced : undefined }, { ...GDAL_META[op.id], id: op.id, summary: null, gdalSummary: null, keywords: null });
    const units = RELAY_UNITS[op.id];
    if (typeof units === "string") assert.equal(op.produces.units, units, op.id);
    else if (units) {
      // A unit chosen by a param of GDAL's: the param, its choices and its default as GDAL's catalog has them.
      assert.deepEqual(op.produces.unitsBy, units, op.id);
      const param = GDAL_META[op.id].params.find((p) => p.name === units.param);
      assert.ok(param, `${op.id} has no param '${units.param}'`);
      assert.deepEqual([...(param.allowed ?? param.choices ?? [])].sort(), Object.keys(units.by).sort(), op.id);
      assert.equal(String(param.default), units.default, op.id);
    } else assert.equal(op.produces?.units, GDAL_META[op.id].produces?.units, op.id);
    // A line a listing can show: one sentence first, of a length the others have.
    assert.ok(op.summary.length >= 40 && op.summary.length <= 280 && /[.]$/.test(op.summary), `${op.id}: ${op.summary.length} characters`);
    // An op of ours a summary points to exists.
    for (const [named] of op.summary.matchAll(/(?<!gdal\.)\b(?:raster|vector|table)\.[A-Za-z-]+\b/g)) assert.ok(OP_META[named], `${op.id} names ${named}, which is no op of ours`);
    for (const [named] of op.summary.matchAll(/\bgdal\.[a-z]+\.[a-z.-]+[a-z]\b/g)) assert.ok(GDAL_META[named], `${op.id} names ${named}, which GDAL doesn't offer`);
  }
  for (const id of Object.keys(RELAY_UNITS)) assert.ok(offered.includes(id), `${id} has units and is not offered`);
  // No keywords for an algorithm that is not offered.
  for (const id of Object.keys(RELAY_KEYWORDS)) assert.ok(offered.includes(id), `${id} has keywords and is not offered`);
  // Our own ops are served as they are.
  assert.deepEqual(relayed([{ id: "raster.watershed", summary: "x" }]), [{ id: "raster.watershed", summary: "x" }]);
});

test("the overlay covers the offered algorithms, and its examples use their params", () => {
  const offered = Object.entries(LISTING).filter(([, d]) => d.list).map(([id]) => id).sort();
  assert.deepEqual(Object.keys(OVERLAY).sort(), offered);
  const groups = new Set(Object.values(G));
  for (const [id, o] of Object.entries(OVERLAY)) {
    assert.ok(groups.has(o.group), `${id}: group '${o.group}'`);
    assert.ok(o.keywords.length && o.keywords.every((k) => k === k.toLowerCase()), `${id}: keywords`);
    const d = GDAL_META[`gdal.${id}`];
    for (const [name, v] of Object.entries(o.example.params)) {
      const p = d.params.find((x) => x.name === name);
      assert.ok(p, `gdal.${id}'s example uses '${name}', which it doesn't take`);
      if (p.type.startsWith("handle")) assert.match(JSON.stringify(v), /^\[?"<[^>]+>"\]?$/, `gdal.${id} '${name}' should be a <placeholder>`);
    }
    for (const p of d.params.filter((x) => x.required)) assert.ok(p.name in o.example.params, `gdal.${id}'s example leaves out the required '${p.name}'`);
    assert.equal(d.group, o.group);
    assert.ok(d.rank >= 10_000);
  }
});

test("gdal.raster.slope gives the valley's wall slope", async () => {
  const res = await run("gdal.raster.slope", {}, { data: await v21Bytes(UTM) });
  assert.equal(res.descriptor.crs, "EPSG:26915");
  const g = await grid(res.bytes);
  // A wall cell away from the channel and the edges: atan(sqrt(0.1^2 + (1/30)^2)).
  assert.ok(Math.abs(g.dem[5 * V21.width + 3] - 6.0173) < 1e-3, String(g.dem[5 * V21.width + 3]));
  assert.ok(res.summary.stats.max > 6 && res.summary.stats.min >= 0);
  const pct = await grid((await run("gdal.raster.slope", { unit: "percent" }, { data: await v21Bytes(UTM) })).bytes);
  assert.ok(Math.abs(pct.dem[5 * V21.width + 3] - 10.541) < 1e-2);
});

test("gdal.raster.info reports inline, without the file's name", async () => {
  const res = await run("gdal.raster.info", { stats: true }, { data: await v21Bytes(UTM) });
  assert.equal(res.bytes, undefined);
  assert.deepEqual(res.summary.size, [21, 21]);
  assert.match(JSON.stringify(res.summary.coordinateSystem), /26915|UTM zone 15N/);
  noPath(res.summary);
});

test("gdal.raster.zonal-stats takes its zones as a second handle", async () => {
  // Two squares: the left wall's top rows and the right wall's.
  const zones = utm(fc(square(X0, Y1 - 150, X0 + 150, Y1, { zone: "west" }), square(X0 + 480, Y1 - 150, X0 + 630, Y1, { zone: "east" })));
  // GDAL carries a zone's properties over only when asked (include-field).
  const res = await run("gdal.raster.zonal-stats", { stat: ["mean", "count"], "include-field": ["zone"] }, { data: await v21Bytes(UTM), "param.zones": json(zones) });
  assert.equal(res.descriptor.kind, "vector");
  const gj = parse(res.bytes);
  const west = gj.features.find((f) => f.properties.zone === "west").properties;
  assert.equal(west.count, 25);
  // Columns 0-4, rows 0-4: 100 + 3|x-10| + (20-y), averaged.
  let s = 0;
  for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) s += V21.z(x, y);
  assert.ok(Math.abs(west.mean - s / 25) < 1e-6, String(west.mean));
  noPath(res.summary);
});

test("gdal.raster.calc names the run's handle A and further inputs B, C", async () => {
  const a = await demBytes(4, 3, () => 5, { gt: UTM.gt, epsg: 26915 });
  const b = await demBytes(4, 3, (x) => x, { gt: UTM.gt, epsg: 26915 });
  const res = await run("gdal.raster.calc", { calc: ["A-B"] }, { data: a, "input.1": b });
  const g = await grid(res.bytes);
  assert.deepEqual(Array.from(g.dem.slice(0, 4)), [5, 4, 3, 2]);
});

test("gdal.vector.buffer buffers in the layer's CRS, and keeps it", async () => {
  const res = await run("gdal.vector.buffer", { distance: 100 }, { data: json(utm(fc(point(X0 + 300, Y1 - 300, { id: 1 })))) });
  const gj = parse(res.bytes);
  assert.equal(res.descriptor.crs, "EPSG:26915");
  // GDAL writes buffers as MultiPolygons.
  assert.deepEqual(res.summary.geometryTypes, ["MultiPolygon"]);
  assert.deepEqual(res.summary.properties, ["id"]);
  // A 100 m circle drawn with GDAL's 8 segments a quadrant: a little under pi * 100^2.
  const ring = gj.features[0].geometry.coordinates[0][0];
  const area = Math.abs(ring.reduce((s, p, i) => s + p[0] * ring[(i + 1) % ring.length][1] - ring[(i + 1) % ring.length][0] * p[1], 0)) / 2;
  assert.ok(area > 0.98 * Math.PI * 1e4 && area < Math.PI * 1e4, String(area));
});

test("gdal.raster.polygonize outlines a mask's regions with their values", async () => {
  const mask = await demBytes(6, 6, (x, y) => (x >= 2 && x < 5 && y >= 1 && y < 4 ? 1 : 0), { gt: UTM.gt, epsg: 26915 });
  const res = await run("gdal.raster.polygonize", {}, { data: mask });
  const gj = parse(res.bytes);
  const one = gj.features.filter((f) => f.properties.DN === 1);
  assert.equal(one.length, 1);
  assert.equal(res.descriptor.crs, "EPSG:26915");
});

test("gdal.raster.color-map takes the colour map as text", async () => {
  const res = await run("gdal.raster.color-map", { "color-map": "100 0 0 255\n200 255 0 0" }, { data: await v21Bytes(UTM) });
  assert.equal(res.descriptor.bands, 3);
  assert.match(res.summary.note, /3 bands/);
});

test("gdal.mdim.info reads a NetCDF handle", async () => {
  const nc = await readFile(new URL("./data/storm.nc", import.meta.url));
  const res = await run("gdal.mdim.info", {}, { data: nc });
  assert.ok(res.summary.arrays.precip, Object.keys(res.summary.arrays ?? {}).join(", "));
  noPath(res.summary);
});

test("gdal.raster.footprint does not write the input's path into the result", async () => {
  const res = await run("gdal.raster.footprint", {}, { data: await v21Bytes(UTM) });
  assert.equal(res.summary.features, 1);
  noPath(parse(res.bytes));
});

test("gdal.vector.concat merges its inputs into one layer; a result GeoJSON can't hold is refused with GDAL's reason", async () => {
  const a = json(utm(fc(point(X0, Y1, { id: 1 })))), b = json(utm(fc(point(X0 + 30, Y1, { id: 2 }))));
  const res = await run("gdal.vector.concat", {}, { data: a, "input.1": b });
  assert.deepEqual(parse(res.bytes).features.map((f) => f.properties.id), [1, 2]);
  // Its other modes write a layer per input, which GeoJSON can't hold: mode isn't a param.
  assert.ok(!GDAL_META["gdal.vector.concat"].params.some((p) => p.name === "mode"));
  await assert.rejects(run("gdal.vector.concat", { mode: "stack" }, { data: a, "input.1": b }), /has no param 'mode'/);
  // Two statements, two layers: refused with GDAL's reason (whether GDAL exits 0 or not).
  const err = await run("gdal.vector.sql", { sql: ["SELECT * FROM input", "SELECT * FROM input"] }, { data: a }).catch((e) => e);
  assert.match(err.message, /^GDAL.*GeoJSON driver does not support multiple layers/);
  noPath(err.message);
  assert.ok(!GDAL_META["gdal.raster.zonal-stats"].params.find((p) => p.name === "stat").allowed.includes("median"), "median is listed by GDAL and refused");
});

test("gdal.raster.compare reports the differences it finds (GDAL exits with their count)", async () => {
  const a = await demBytes(4, 3, () => 5, { gt: UTM.gt, epsg: 26915 });
  const b = await demBytes(4, 3, (x) => (x === 0 ? 6 : 5), { gt: UTM.gt, epsg: 26915 });
  const res = await run("gdal.raster.compare", {}, { data: a, "param.reference": b });
  assert.ok(res.summary.differences > 0, JSON.stringify(res.summary));
  assert.match(res.summary.report, /differ/i);
  noPath(res.summary);
  assert.equal((await run("gdal.raster.compare", {}, { data: a, "param.reference": a })).summary.differences, 0);
});

test("zones and a method layer in another CRS are reprojected to the input's, and the reply says so", async () => {
  const lonlat = parse((await run("gdal.vector.reproject", { "output-crs": "EPSG:4326" }, { data: json(utm(fc(square(X0, Y1 - 150, X0 + 150, Y1, { zone: "west" })))) })).bytes);
  const res = await run("gdal.raster.zonal-stats", { stat: ["mean", "count"], "include-field": ["zone"] }, { data: await v21Bytes(UTM), "param.zones": json(lonlat) });
  const west = parse(res.bytes).features[0].properties;
  assert.ok(west.count >= 25 && west.count <= 30, `count ${west.count}`);
  assert.match(res.summary.note, /zones were reprojected from EPSG:4326 to the input's EPSG:26915/);
  // The rows are in the reply: the stored layer has no geometry to show.
  assert.match(res.summary.note, /the rows: \[\{"zone":"west"/);
  const pts = json(utm(fc(point(X0 + 50, Y1 - 50, { id: 1 }), point(X0 + 500, Y1 - 500, { id: 2 }))));
  const erased = await run("gdal.vector.layer-algebra", { operation: "erase" }, { data: pts, "param.method": json(lonlat) });
  assert.deepEqual(parse(erased.bytes).features.map((f) => f.properties.id), [2]);
});

test("only the algorithms that take several inputs offer params.input, and the grids keep a real 0", async () => {
  for (const id of ["gdal.vector.info", "gdal.vector.export-schema", "gdal.raster.footprint", "gdal.vector.grid.nearest"]) {
    assert.ok(!GDAL_META[id].params.some((p) => p.name === "input"), `${id} offers further inputs`);
  }
  for (const id of ["gdal.raster.calc", "gdal.raster.mosaic", "gdal.raster.stack", "gdal.vector.concat", "gdal.mdim.mosaic"]) {
    assert.ok(GDAL_META[id].params.some((p) => p.name === "input"), `${id} doesn't offer further inputs`);
  }
  const gauges = json(utm(fc(...[[50, 50, 0], [550, 50, 0], [50, 550, 4], [550, 550, 8]].map(([dx, dy, v]) => point(X0 + dx, Y1 - dy, { precip: v })))));
  const res = await run("gdal.vector.grid.nearest", { zfield: "precip", size: [10, 10] }, { data: gauges });
  assert.equal(res.descriptor.nodata, -9999);
  assert.equal(res.summary.stats.min, 0);
  assert.equal(GDAL_META["gdal.vector.grid.nearest"].params.find((p) => p.name === "nodata").default, -9999);
  assert.equal(GDAL_META["gdal.vector.grid.invdistnn"].params.find((p) => p.name === "radius").required, true);
});

test("proximity tags the cells beyond max-distance", async () => {
  const mask = await demBytes(10, 10, (x) => (x === 0 ? 1 : 0), { gt: UTM.gt, epsg: 26915 });
  const res = await run("gdal.raster.proximity", { "target-values": [1], "max-distance": 3 }, { data: mask });
  assert.equal(res.descriptor.nodata, -9999);
  assert.ok(res.summary.stats.max <= 3, JSON.stringify(res.summary.stats));
});

test("the kernels the neighbors description names all run", async () => {
  for (const kernel of ["equal", "gaussian", "u", "v", "edge1", "edge2", "sharpen", "unsharp-masking", "[[1,1,1],[1,1,1],[1,1,1]]"]) {
    const res = await run("gdal.raster.neighbors", { kernel: [kernel], size: kernel === "unsharp-masking" ? 5 : 3 }, { data: await v21Bytes(UTM) }).catch((e) => e);
    assert.ok(!(res instanceof Error), `${kernel}: ${res.message}`);
  }
});

test("a list GDAL takes once goes as one comma-separated value", async () => {
  const res = await run("gdal.raster.resize", { size: ["7", "50%"] }, { data: await v21Bytes(UTM) });
  assert.deepEqual(res.descriptor.shape, [10, 7]); // 50% of 21 rows, rounded down
});

test("a value that would read a file is refused, and GDAL's own refusals carry no path", async () => {
  const data = json(utm(fc(point(X0, Y1, { id: 1 }))));
  await assert.rejects(run("gdal.vector.sql", { sql: "@/etc/passwd" }, { data }), /looks like a file name or a URL/);
  await assert.rejects(run("gdal.vector.filter", { where: "id IN (SELECT 1 FROM x)", bbox: [0, 0, 1, 1], "output-format": "CSV" }, { data }), /has no param 'output-format'/);
  await assert.rejects(run("gdal.vector.sql", { sql: "ATTACH DATABASE 'x.db' AS x" }, { data }), /looks like a file name/);
  const err = await run("gdal.vector.sql", { sql: "SELECT nope FROM input" }, { data }).catch((e) => e);
  assert.match(err.message, /^GDAL: /);
  noPath(err.message);
  await assert.rejects(run("gdal.raster.info", { stats: true, "approx-stats": true }, { data: await v21Bytes(UTM) }), /takes one of 'stats' and 'approx-stats', not both/);
});
