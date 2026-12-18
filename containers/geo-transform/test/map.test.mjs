// map.layer: a raster or vector made ready for a web map. Held to known answers: a
// lon/lat raster's corners and values, a UTM raster and polygon placed where their coordinates
// say, a gridded file's step, and the refusals.

import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, rm } from "node:fs/promises";
import { gdal, tmp } from "../src/ops/rasterio.mjs";
import { mapLayer } from "../src/ops/map.mjs";
import { RAMPS } from "../src/ops/picture.mjs";
import { parseCrs, transformer, setGeojsonCrs } from "../src/ops/crs.mjs";
import { demBytes, json, square, point, fc, V21, UTM } from "./fixtures.mjs";
import { STORM, stormBytes } from "./grid-fixtures.mjs";

const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} is not within ${tol} of ${b}`);
const values = (s) => {
  const b = Buffer.from(s.values.data, "base64");
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
};

/** A PNG's size and bands. */
async function pngSize(base64) {
  const path = tmp(".png");
  await writeFile(path, Buffer.from(base64, "base64"));
  try {
    const ds = gdal.open(path);
    const r = { width: ds.rasterSize.x, height: ds.rasterSize.y, bands: ds.bands.count() };
    ds.close();
    return r;
  } finally {
    await rm(path, { force: true });
  }
}

test("a lon/lat raster is placed at its corners, with its own values and the ramp's colours", async () => {
  // 21 x 21 cells of 0.01 degrees from (-92, 42): the box is -92..-91.79, 41.79..42.
  const { summary: s } = await mapLayer({ params: { kind: "raster" }, inputs: { data: await demBytes(V21.width, V21.height, V21.z) } });
  assert.equal(s.kind, "raster");
  near(s.bounds[0], -92, 1e-9, "west");
  near(s.bounds[2], -91.79, 1e-9, "east");
  near(s.bounds[1], 41.79, 1e-9, "south");
  near(s.bounds[3], 42, 1e-9, "north");
  // The picture's size along its longer side, which Mercator makes north-south here: 1/cos(42)
  // = 1.35 times as tall as wide, 762 by 1024.
  assert.deepEqual([s.width, s.height], [762, 1024]);
  assert.deepEqual(await pngSize(s.png), { width: s.width, height: s.height, bands: 4 });
  // Nearest cells: the values drawn are the raster's own. Its lowest is 100, its highest 150.
  assert.equal(s.vmin, 100);
  assert.equal(s.vmax, 150);
  assert.deepEqual(s.colours, RAMPS.viridis);
  const v = values(s);
  assert.equal(v.length, s.values.width * s.values.height);
  assert.equal(v[0], V21.z(0, 0), "the north-west corner's value");
  const own = new Set();
  for (let y = 0; y < V21.height; y++) for (let x = 0; x < V21.width; x++) own.add(V21.z(x, y));
  assert.ok([...v].every((x) => own.has(x)), "nearest cells: no value the raster hasn't");
  assert.ok([...v].every((x) => Number.isFinite(x) && x >= 100 && x <= 150));
  assert.equal(s.crs, "EPSG:4326");
});

test("a UTM raster is placed where its coordinates are, in lon/lat", async () => {
  const bytes = await demBytes(V21.width, V21.height, V21.z, UTM);
  const { summary: s } = await mapLayer({ params: { kind: "raster", ramp: "grayscale" }, inputs: { data: bytes } });
  const to = transformer(parseCrs("EPSG:26915"), parseCrs("EPSG:4326"));
  const [x0, , , y0] = [UTM.gt[0], 0, 0, UTM.gt[3]];
  const [x1, y1] = [x0 + 21 * 30, y0 - 21 * 30];
  const corners = [to(x0, y0), to(x1, y0), to(x0, y1), to(x1, y1)];
  near(s.bounds[0], Math.min(...corners.map((c) => c[0])), 1e-6, "west");
  near(s.bounds[2], Math.max(...corners.map((c) => c[0])), 1e-6, "east");
  near(s.bounds[1], Math.min(...corners.map((c) => c[1])), 1e-6, "south");
  near(s.bounds[3], Math.max(...corners.map((c) => c[1])), 1e-6, "north");
  assert.equal(s.crs, "EPSG:26915");
  assert.equal(s.ramp, "grayscale");
});

test("a band, and a caller's colour range", async () => {
  const bytes = await demBytes(V21.width, V21.height, V21.z, { bands: 2 });
  const { summary: s } = await mapLayer({ params: { kind: "raster", band: 2, vmin: 0, vmax: 2000 }, inputs: { data: bytes } });
  assert.equal(s.band, 2);
  assert.equal(s.bands, 2);
  assert.equal(values(s)[0], V21.z(0, 0) + 1000);
  assert.equal(s.vmin, 0);
  assert.equal(s.vmax, 2000);
  await assert.rejects(mapLayer({ params: { kind: "raster", band: 3 }, inputs: { data: bytes } }), /band must be a whole number from 1 to 2/);
});

test("a coarse grid is drawn with every row the same height", async () => {
  // The storm's 4 rows of half a degree: each about a quarter of the picture.
  const { summary: s } = await mapLayer({ params: { kind: "raster", variable: "precip", t1: 0 }, inputs: { data: await stormBytes("netcdf4") } });
  const b = Buffer.from(s.values.data, "base64");
  const v = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
  const rows = [];
  let run = 1;
  for (let r = 1; r < s.values.height; r++) {
    if (v[r * s.values.width] === v[(r - 1) * s.values.width]) run++;
    else { rows.push(run); run = 1; }
  }
  rows.push(run);
  assert.equal(rows.length, 4);
  assert.ok(Math.max(...rows) - Math.min(...rows) <= 3, `rows of ${rows.join(", ")} pixels`);
});

test("a gridded file: one variable at one step, and the note that says which", async () => {
  const bytes = await stormBytes("netcdf4");
  const { summary: s } = await mapLayer({ params: { kind: "raster", variable: "precip", t1: 2 }, inputs: { data: bytes } });
  assert.equal(s.variable, "precip");
  assert.equal(s.step, 2);
  assert.equal(s.time, STORM.times[2]);
  near(s.bounds[0], STORM.bbox[0], 1e-6, "west");
  near(s.bounds[3], STORM.bbox[3], 1e-6, "north");
  // Step 2's values run from 200 to 235.
  assert.equal(s.vmin, STORM.precip(2, 0, 0));
  assert.equal(s.vmax, STORM.precip(2, 3, 5));
  const first = await mapLayer({ params: { kind: "raster" }, inputs: { data: bytes } });
  assert.match(first.summary.note, /the first of 2 variables/);
  assert.match(first.summary.note, /Time step 0 .* of 3/);
});

test("a UTM polygon comes back in lon/lat, simplified no further than a screen shows, its properties kept", async () => {
  const [x0, y0, x1, y1] = [620000, 4614370, 620630, 4615000];
  const gj = setGeojsonCrs(fc(square(x0, y0, x1, y1, { name: "basin", area: 1 })), "EPSG:26915");
  const { summary: s } = await mapLayer({ params: { kind: "vector" }, inputs: { data: json(gj) } });
  assert.equal(s.kind, "vector");
  assert.equal(s.features, 1);
  assert.deepEqual(s.geometryTypes, ["Polygon"]);
  assert.deepEqual(s.geojson.features[0].properties, { name: "basin", area: 1 });
  assert.equal(s.crs, "EPSG:26915");
  const to = transformer(parseCrs("EPSG:26915"), parseCrs("EPSG:4326"));
  const ring = s.geojson.features[0].geometry.coordinates[0];
  const [lon, lat] = to(x0, y0);
  assert.ok(ring.some(([a, b]) => Math.abs(a - lon) < 1e-5 && Math.abs(b - lat) < 1e-5), "the south-west corner, in lon/lat");
  assert.equal(s.vertices.drawn, 5, "a square keeps its corners");
});

test("a lon/lat layer of points is kept as it is", async () => {
  const gj = fc(point(-91.5, 41.6, { site: "05454500" }), point(-91.4, 41.7, { site: "05453520" }));
  const { summary: s } = await mapLayer({ params: { kind: "vector" }, inputs: { data: json(gj) } });
  assert.equal(s.features, 2);
  assert.deepEqual(s.geojson.features.map((f) => f.geometry.coordinates), [[-91.5, 41.6], [-91.4, 41.7]]);
  assert.deepEqual(s.bounds, [-91.5, 41.6, -91.4, 41.7]);
  assert.deepEqual(s.properties, ["site"]);
});

test("a zipped shapefile is read", async () => {
  const zip = tmp(".shp.zip");
  try {
    const ds = gdal.open(zip, "w", "ESRI Shapefile");
    const layer = ds.layers.create("gauges", gdal.SpatialReference.fromEPSG(4326), gdal.Point);
    layer.fields.add(new gdal.FieldDefn("site", gdal.OFTString));
    const f = new gdal.Feature(layer);
    f.fields.set("site", "05454500");
    f.setGeometry(new gdal.Point(-91.5, 41.6));
    layer.features.add(f);
    ds.close();
    const { readFile } = await import("node:fs/promises");
    const { summary: s } = await mapLayer({ params: { kind: "vector" }, inputs: { data: await readFile(zip) } });
    assert.equal(s.features, 1);
    assert.deepEqual(s.geojson.features[0].properties, { site: "05454500" });
    near(s.geojson.features[0].geometry.coordinates[0], -91.5, 1e-9, "lon");
    near(s.geojson.features[0].geometry.coordinates[1], 41.6, 1e-9, "lat");
  } finally {
    await rm(zip, { force: true });
  }
});

/** A zipped shapefile of one point, in `epsg` (no .prj when null). */
async function shapefile(epsg, x, y) {
  const zip = tmp(".shp.zip");
  const ds = gdal.open(zip, "w", "ESRI Shapefile");
  const layer = ds.layers.create("sites", epsg ? gdal.SpatialReference.fromEPSG(epsg) : null, gdal.Point);
  const f = new gdal.Feature(layer);
  f.setGeometry(new gdal.Point(x, y));
  layer.features.add(f);
  ds.close();
  const { readFile } = await import("node:fs/promises");
  try { return await readFile(zip); } finally { await rm(zip, { force: true }); }
}

test("a UTM shapefile is placed by its .prj; one with none is taken as lon/lat, and said to be", async () => {
  const { summary: s } = await mapLayer({ params: { kind: "vector" }, inputs: { data: await shapefile(26915, 620000, 4615000) } });
  assert.equal(s.crs, "EPSG:26915");
  const [lon, lat] = transformer(parseCrs("EPSG:26915"), parseCrs("EPSG:4326"))(620000, 4615000);
  near(s.geojson.features[0].geometry.coordinates[0], lon, 1e-6, "lon");
  near(s.geojson.features[0].geometry.coordinates[1], lat, 1e-6, "lat");
  const { summary: bare } = await mapLayer({ params: { kind: "vector" }, inputs: { data: await shapefile(null, -91.5, 41.6) } });
  assert.match(bare.note, /names no coordinate system \(no \.prj\); it is taken as lon\/lat/);
  assert.deepEqual(bare.geojson.features[0].geometry.coordinates, [-91.5, 41.6]);
});

test("refusals: a raster with no coordinate system, a ramp it lacks, a kind it doesn't draw", async () => {
  const bare = await demBytes(5, 5, () => 1, { epsg: null });
  await assert.rejects(mapLayer({ params: { kind: "raster" }, inputs: { data: bare } }), /no coordinate system/);
  await assert.rejects(mapLayer({ params: { kind: "raster", ramp: "jet" }, inputs: { data: bare } }), /ramp must be one of/);
  await assert.rejects(mapLayer({ params: { kind: "table" }, inputs: { data: bare } }), /draws a raster or a vector/);
});

// ── classes ──────────────────────────────────────────────────────────

/** A one-band raster of whole numbers z(x, y), with band metadata `meta` and a colour table. */
async function classRaster(z, { meta, colours } = {}) {
  const path = tmp(".tif");
  const ds = gdal.open(path, "w", "GTiff", 6, 4, 1, gdal.GDT_Byte);
  ds.geoTransform = [-92, 0.01, 0, 42, 0, -0.01];
  ds.srs = gdal.SpatialReference.fromEPSG(4326);
  const b = ds.bands.get(1);
  const data = new Uint8Array(24);
  for (let y = 0; y < 4; y++) for (let x = 0; x < 6; x++) data[y * 6 + x] = z(x, y);
  b.pixels.write(0, 0, 6, 4, data);
  if (meta) b.setMetadata(meta);
  if (colours) {
    const ct = new gdal.ColorTable(gdal.GPI_RGB);
    colours.forEach((c, i) => ct.set(i, { c1: c[0], c2: c[1], c3: c[2], c4: 255 }));
    b.colorTable = ct;
  }
  ds.close();
  const { readFile } = await import("node:fs/promises");
  try { return await readFile(path); } finally { await rm(path, { force: true }); }
}

test("a raster of few whole numbers is drawn as classes, and one of amounts on a ramp", async () => {
  const { summary: s } = await mapLayer({ params: { kind: "raster" }, inputs: { data: await classRaster((x) => [1, 3, 7][x % 3]) } });
  assert.deepEqual(s.classes.map((c) => c.value), [1, 3, 7]);
  assert.match(s.classesFrom, /fewer than 10 distinct whole numbers \(3\)/);
  assert.equal(s.ramp, undefined);
  assert.match(s.note, /Drawn as 3 class\(es\)/);
  const ramp = await mapLayer({ params: { kind: "raster", classes: false }, inputs: { data: await classRaster((x) => [1, 3, 7][x % 3]) } });
  assert.equal(ramp.summary.classes, undefined);
  assert.equal(ramp.summary.ramp, "viridis");
  const dem = await mapLayer({ params: { kind: "raster" }, inputs: { data: await demBytes(V21.width, V21.height, V21.z) } });
  assert.equal(dem.summary.classes, undefined, "a DEM's many values are amounts");
});

test("a land-use raster is named by its scheme, from the variable in its band's metadata", async () => {
  const { summary: s } = await mapLayer({ params: { kind: "raster" }, inputs: { data: await classRaster((x) => [1, 3, 5, 7, 11, 16, 19, 2, 4, 6, 12, 14][(x + 6 * 0) % 12] , { meta: { variable: "LU_INDEX" } }) } });
  assert.match(s.classesFrom, /LU_INDEX: USGS land use/);
  assert.equal(s.classes.find((c) => c.value === 1).label, "Urban and built-up");
  assert.equal(s.classes.find((c) => c.value === 16).label, "Water");
  assert.equal(s.variable, "LU_INDEX");
});

test("a file's own colour table colours its classes, and the call can name them", async () => {
  const { summary: s } = await mapLayer({ params: { kind: "raster" }, inputs: { data: await classRaster((x) => x % 2, { colours: [[10, 20, 30], [200, 100, 50]] }) } });
  assert.match(s.classesFrom, /file's own color table/);
  assert.deepEqual(s.classes.map((c) => c.color), [[10, 20, 30], [200, 100, 50]]);
  const named = await mapLayer({ params: { kind: "raster", classes: { 0: "dry", 1: "wet" } }, inputs: { data: await classRaster((x) => x % 2) } });
  assert.deepEqual(named.summary.classes.map((c) => c.label), ["dry", "wet"]);
  await assert.rejects(mapLayer({ params: { kind: "raster", classes: true }, inputs: { data: await demBytes(5, 5, (x) => x + 0.5) } }), /not whole numbers/);
});
