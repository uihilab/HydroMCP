import { test } from "node:test";
import assert from "node:assert/strict";
import { getOp } from "../src/ops/index.mjs";
import { gdal } from "../src/ops/rasterio.mjs";
import { parseCrs, transformer } from "../src/ops/crs.mjs";
import { VALLEY, OUTLET, GT, valleyBytes, demBytes, grid, V21, UTM, LONLAT, v21Bytes, json, parse, square, point, fc } from "./fixtures.mjs";

const run = (id, params, inputs) => getOp(id)({ params, inputs });
const approx = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test("raster.info reports shape, CRS and bbox without writing a blob", async () => {
  const res = await run("raster.info", {}, { data: await valleyBytes() });
  assert.equal(res.bytes, undefined);
  assert.deepEqual(res.descriptor.shape, [16, 16]);
  assert.equal(res.descriptor.crs, "EPSG:4326");
  const [minX, minY, maxX, maxY] = res.descriptor.bbox;
  approx(minX, -92); approx(maxX, -91.84); approx(minY, 41.84); approx(maxY, 42);
});

test("raster.reproject warps to the requested CRS and grid size", async () => {
  const res = await run("raster.reproject", { dstCrs: "EPSG:3857", width: 8, height: 8 }, { data: await valleyBytes() });
  assert.equal(res.descriptor.crs, "EPSG:3857");
  assert.deepEqual(res.descriptor.shape, [8, 8]);
  // -92° longitude is about -10.24 million metres in Web Mercator.
  assert.ok(Math.abs(res.descriptor.bbox[0] - -10_241_392) < 1_000, String(res.descriptor.bbox[0]));
});

test("raster.reproject rejects a missing output-crs, GDAL's name for it, and takes toCrs and dstCrs, its former names", async () => {
  await assert.rejects(run("raster.reproject", {}, { data: await valleyBytes() }), /requires params\['output-crs'\]/);
  for (const name of ["output-crs", "toCrs", "dstCrs"]) {
    assert.equal((await run("raster.reproject", { [name]: "EPSG:3857" }, { data: await valleyBytes() })).descriptor.crs, "EPSG:3857", name);
  }
});

test("raster.reproject under GDAL's names and values gives what the former ones give", async () => {
  const data = await valleyBytes();
  const named = await run("raster.reproject", { "output-crs": "EPSG:4326", size: [30, 0], resampling: "nearest", "output-data-type": "UInt8" }, { data });
  const former = await run("raster.reproject", { toCrs: "EPSG:4326", width: 30, resampling: "near", outputType: "Byte" }, { data });
  assert.deepEqual(named.descriptor.shape, former.descriptor.shape);
  assert.equal(named.descriptor.shape[1], 30, JSON.stringify(named.descriptor.shape));
  assert.equal(Buffer.compare(Buffer.from(named.bytes), Buffer.from(former.bytes)), 0, "the same raster");
  await assert.rejects(run("raster.reproject", { "output-crs": "EPSG:4326", size: [0, 0] }, { data }), /size must be \[width, height\]/);
  await assert.rejects(run("raster.reproject", { "output-crs": "EPSG:4326", size: [30] }, { data }), /size must be \[width, height\]/);
});

test("raster.flowAccumulation routes every cell of the valley to its outlet", async () => {
  const res = await run("raster.flowAccumulation", {}, { data: await valleyBytes() });
  const g = await grid(res.bytes);
  assert.equal(g.dem[OUTLET.y * g.width + OUTLET.x], VALLEY.width * VALLEY.height);
  assert.equal(Math.max(...g.dem), VALLEY.width * VALLEY.height);
  assert.deepEqual(g.geoTransform, GT, "output keeps the input georeferencing");
});

test("raster.watershed at the outlet covers the whole grid; upstream it covers less", async () => {
  const data = await valleyBytes();
  const whole = await grid((await run("raster.watershed", { pourPoint: OUTLET }, { data })).bytes);
  assert.equal(whole.dem.reduce((s, v) => s + v, 0), 256);

  const part = await grid((await run("raster.watershed", { pourPoint: { x: 8, y: 8 } }, { data })).bytes);
  const cells = part.dem.reduce((s, v) => s + v, 0);
  assert.ok(cells > 1 && cells < 256, `upstream watershed has ${cells} cells`);
});

test("raster.watershed accepts a lon/lat pour point", async () => {
  // Centre of cell (8, 15): lon = -92 + 8.5 * 0.01, lat = 42 - 15.5 * 0.01.
  const res = await run("raster.watershed", { pourPoint: { lon: -91.915, lat: 41.845 } }, { data: await valleyBytes() });
  const g = await grid(res.bytes);
  assert.equal(g.dem.reduce((s, v) => s + v, 0), 256);
});

test("raster.fillSinks raises a pit to its spill height and leaves the rest alone", async () => {
  const pit = { x: 4, y: 4 };
  const z = (x, y) => (x === pit.x && y === pit.y ? 50 : VALLEY.z(x, y));
  const res = await run("raster.fillSinks", {}, { data: await demBytes(16, 16, z) });
  const g = await grid(res.bytes);
  const neighbours = [];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (dx || dy) neighbours.push(VALLEY.z(pit.x + dx, pit.y + dy));
  assert.equal(g.dem[pit.y * 16 + pit.x], Math.min(...neighbours));
  assert.equal(g.dem[0], VALLEY.z(0, 0));
});

// The valley with a dam across it at row 10: above the dam a depression, filled to the dam's
// lowest cell (110) as a flat, below every edge cell (the top edge is 115 at its lowest).
const DAMMED = (x, y) => VALLEY.z(x, y) + (y === 10 ? 5 : 0);
const sumOf = (a) => a.reduce((s, v) => s + (Number.isNaN(v) ? 0 : v), 0);

test("raster.fillSinks leaves a filled lake flat, and flow stops on it (HydroLang's, kept)", async () => {
  const data = await demBytes(16, 16, DAMMED);
  const plain = (await run("raster.fillSinks", {}, { data })).bytes;
  const acc = await grid((await run("raster.flowAccumulation", {}, { data: plain })).bytes);
  // The lake is flat, flow stops on it, and the cells above it never reach the outlet.
  assert.ok(acc.dem[OUTLET.y * 16 + OUTLET.x] < 256 / 2, "flow stops on the flat");
});

test("raster.fillSinks carries a no-data corner out as no-data, and the rest drains to the outlet", async () => {
  // The top-left 3 x 3 cells are no-data (-9999).
  const z = (x, y) => (x < 3 && y < 3 ? -9999 : VALLEY.z(x, y));
  const data = await demBytes(16, 16, z, { nodata: -9999 });
  const res = await run("raster.fillSinks", {}, { data });
  assert.equal(res.descriptor.nodata, "NaN");
  const g = await grid(res.bytes);
  assert.ok(Number.isNaN(g.dem[0]) && Number.isNaN(g.dem[2 * 16 + 2]));
  const acc = await grid((await run("raster.flowAccumulation", {}, { data: res.bytes })).bytes);
  assert.equal(acc.dem[OUTLET.y * 16 + OUTLET.x], 256 - 9);
});

test("the HydroLang hydrology ops give the input's no-data cells as no-data, and HydroLang's values elsewhere", async () => {
  // The top-left 3 x 3 cells are no-data (-9999); before, they came out as elevations, flow
  // directions and accumulations (the -9999 a sink the cells beside it drained into), untagged.
  const corner = (x, y) => x < 3 && y < 3;
  const data = await demBytes(16, 16, (x, y) => (corner(x, y) ? -9999 : VALLEY.z(x, y)), { nodata: -9999 });
  const valley = await valleyBytes();
  for (const id of ["raster.fillSinks", "raster.flowDirection", "raster.flowAccumulation", "raster.streamExtract"]) {
    const params = id === "raster.streamExtract" ? { threshold: 5 } : {};
    const res = await run(id, params, { data });
    assert.equal(res.descriptor.nodata, "NaN", id);
    const g = await grid(res.bytes);
    for (let i = 0; i < 256; i++) {
      if (corner(i % 16, Math.floor(i / 16))) assert.ok(Number.isNaN(g.dem[i]), `${id} cell ${i} is ${g.dem[i]}`);
      else assert.ok(Number.isFinite(g.dem[i]), `${id} cell ${i} is ${g.dem[i]}`);
    }
    // Far from the corner, the values are those of the DEM without it.
    const whole = await grid((await run(id, params, { data: valley })).bytes);
    assert.equal(g.dem[15 * 16 + 15], whole.dem[15 * 16 + 15], id);
    // A DEM with no no-data value gives a result with none.
    assert.equal((await run(id, params, { data: valley })).descriptor.nodata, undefined, id);
  }
  // A NaN no-data cell (a raster of ours) goes to HydroLang's fill as the edge it is, not NaN.
  const nan = await demBytes(16, 16, (x, y) => (corner(x, y) ? NaN : VALLEY.z(x, y)), { nodata: NaN });
  const filled = await grid((await run("raster.fillSinks", {}, { data: nan })).bytes);
  assert.deepEqual([...filled.dem].filter((v, i) => !corner(i % 16, Math.floor(i / 16))), [...(await grid(valley)).dem].filter((v, i) => !corner(i % 16, Math.floor(i / 16))));
});

test("raster.watershed measures its area in the CRS's own units: US feet are not metres", async () => {
  // 100 ft cells (US survey feet, EPSG:2235): 256 of them are 0.2378 km², not the 2.56 km² of 100 m.
  const data = await demBytes(16, 16, VALLEY.z, { epsg: 2235, gt: [500000, 100, 0, 500000, 0, -100] });
  const res = await run("raster.watershed", { pourPoint: OUTLET }, { data });
  assert.equal(res.summary.cells, 256);
  const cellM = 100 * (1200 / 3937);
  approx(res.summary.areaKm2, Math.round(((256 * cellM * cellM) / 1e6) * 1e4) / 1e4, 1e-9);
});

test("raster.zonalStats: lon/lat and UTM cutlines one after another don't trade CRSs (gdal-async's stale srs wrappers)", async () => {
  // Reading a cutline layer's srs through gdal-async left a wrapper filed under a pointer its
  // dataset then freed; the next CRS allocated there came back as the old one, a UTM cutline read
  // as lon/lat, and the run failed with "Error transforming point". It depends on
  // when garbage collection runs, so this loop is a smoke test, not a reproduction; the guard
  // below keeps the getters that file such wrappers out of the service.
  const [x0, c, , y0] = UTM.gt;
  const upper = [[x0, y0], [x0 + 21 * c, y0], [x0 + 21 * c, y0 - 11 * c], [x0, y0 - 11 * c], [x0, y0]];
  const toLonLat = transformer(parseCrs("EPSG:26915"), parseCrs("EPSG:4326"));
  const inUtm = { type: "FeatureCollection", crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::26915" } }, features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [upper] } }] };
  const inLonLat = { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [upper.map(([x, y]) => toLonLat(x, y))] } }] };
  const data = await v21Bytes(UTM);
  for (let i = 0; i < 40; i++) {
    for (const other of [inLonLat, inUtm]) assert.equal((await run("raster.zonalStats", {}, { data, other: json(other) })).summary.count, 231, `call ${i}`);
  }
  // UTM coordinates in a GeoJSON that names no CRS are refused, saying why.
  const unnamed = { type: "FeatureCollection", features: inUtm.features };
  await assert.rejects(run("raster.zonalStats", {}, { data, other: json(unnamed) }), /handleB's coordinates \(x 620000 to 620630, .*\) are not longitude and latitude, which a GeoJSON that names no CRS is/);
});

test("the service reads no CRS through gdal-async's getters that leave stale wrappers", async () => {
  // gdal-async's Layer.srs, Geometry.srs and MDArray.srs clone the CRS but file the wrapper under
  // the original's pointer, which outlives it: a CRS created later at that address is answered
  // with the stale wrapper (fromEPSG(26915) came back as lon/lat). Dataset.srs and the
  // SpatialReference constructors are safe while nothing files such a wrapper.
  const { readdir, readFile } = await import("node:fs/promises");
  const offenders = [];
  for (const dir of ["ops", "gdal"]) {
    const base = new URL(`../src/${dir}/`, import.meta.url);
    for (const name of (await readdir(base)).filter((n) => n.endsWith(".mjs"))) {
      const text = await readFile(new URL(name, base), "utf8");
      text.split("\n").forEach((line, i) => {
        if (/^\s*(\/\/|\*)/.test(line)) return;
        if (/\blayers?\b[\w.()\d]*\.srs\b|\.getSpatialReference\(|\bgeom\w*\.srs\b|\bm?d?array\.srs\b/i.test(line)) offenders.push(`${dir}/${name}:${i + 1}: ${line.trim()}`);
      });
    }
  }
  assert.deepEqual(offenders, []);
});

test("raster.zonalStats says when handleB's several polygons were taken as one zone", async () => {
  const data = await valleyBytes();
  const one = await run("raster.zonalStats", {}, { data, other: json(fc(square(-92, 41.84, -91.92, 41.92))) });
  assert.equal(one.summary.note, undefined);
  const two = await run("raster.zonalStats", {}, { data, other: json(fc(square(-92, 41.84, -91.92, 41.92), square(-91.92, 41.92, -91.84, 42))) });
  assert.match(two.summary.note, /2 polygons, and these statistics are over all of them as one zone.*gdal\.raster\.zonal-stats/);
  assert.equal(two.summary.count, 128);
  const kept = await run("raster.zonalStats", { keepRaster: true }, { data, other: json(fc(square(-92, 41.84, -91.92, 41.92), square(-91.92, 41.92, -91.84, 42))) });
  assert.match(kept.summary.note, /^In the polygon: 128 cell\(s\).* 2 polygons/);
});

test("raster.fillSinks drainFlats: flow crosses the filled lake, which HydroLang's fill leaves flat", async () => {
  const data = await demBytes(16, 16, DAMMED);
  const plain = (await run("raster.fillSinks", {}, { data })).bytes;
  const drained = await run("raster.fillSinks", { drainFlats: true }, { data });
  const accAt = async (dem) => (await grid((await run("raster.flowAccumulation", {}, { data: dem })).bytes)).dem[OUTLET.y * 16 + OUTLET.x];
  // HydroLang's: the lake is flat, flow stops on it, and the cells above it never reach the outlet.
  assert.ok((await accAt(plain)) < 256 / 2, "flow stops on the flat");
  assert.equal(await accAt(drained.bytes), 256);
  const shed = await grid((await run("raster.watershed", { pourPoint: OUTLET }, { data: drained.bytes })).bytes);
  assert.equal(sumOf(shed.dem), 256);
  // Only the lake is raised, and by millimetres; the rest is the filled DEM.
  const p = await grid(plain), d = await grid(drained.bytes);
  let changed = 0;
  for (let i = 0; i < 256; i++) {
    assert.ok(d.dem[i] - p.dem[i] >= 0 && d.dem[i] - p.dem[i] < 0.01, `cell ${i} rose ${d.dem[i] - p.dem[i]}`);
    if (d.dem[i] !== p.dem[i]) changed++;
  }
  assert.equal(drained.summary.flatCellsTilted, changed);
  assert.ok(changed > 0 && drained.summary.maxTiltM < 0.01);
  await assert.rejects(run("raster.fillSinks", { drainFlats: "yes" }, { data }), /drainFlats is true or false/);
});

test("raster.fillSinks drainFlats: no-data is outside the DEM, not an elevation", async () => {
  // The top-left 3 x 3 cells are no-data (-9999).
  const z = (x, y) => (x < 3 && y < 3 ? -9999 : VALLEY.z(x, y));
  const data = await demBytes(16, 16, z, { nodata: -9999 });
  const res = await run("raster.fillSinks", { drainFlats: true }, { data });
  assert.equal(res.descriptor.nodata, "NaN");
  assert.equal(res.summary.nodataCells, 9);
  const g = await grid(res.bytes);
  assert.ok(Number.isNaN(g.dem[0]) && Number.isNaN(g.dem[2 * 16 + 2]));
  // The rest still drains down the valley to the outlet.
  const acc = await grid((await run("raster.flowAccumulation", {}, { data: res.bytes })).bytes);
  assert.equal(acc.dem[OUTLET.y * 16 + OUTLET.x], 256 - 9);
});

test("raster.watershed uses the pour point as given, or with snap moves it onto the channel and says so", async () => {
  const data = await valleyBytes();
  // Two cells east of the outlet, off the channel: alone it drains only itself and the cells above it.
  const off = { x: 10, y: 15 };
  const plain = await run("raster.watershed", { pourPoint: off }, { data });
  assert.deepEqual(plain.summary.pourPixel, off);
  assert.ok(plain.summary.cells < 20);
  assert.match(plain.summary.note, /used as given \(pass snap.* missed the D8 stream cell, or flow stopped on a flat \(fill the DEM with drainFlats: true\)/);
  // The valley's cells are 0.01 degrees: about 830 m east-west at 42° N.
  const snapped = await run("raster.watershed", { pourPoint: off, snap: 2000 }, { data });
  assert.deepEqual(snapped.summary.pourPixel, OUTLET);
  assert.deepEqual(snapped.summary.snappedFrom, off);
  assert.equal(snapped.summary.accumulationAtPour, 256);
  assert.equal(snapped.summary.cells, 256);
  assert.ok(Math.abs(snapped.summary.snapDistanceM - 1660) < 20, String(snapped.summary.snapDistanceM));
  assert.match(snapped.summary.note, /moved \d+ m, from pixel \(10, 15\)/);
  // Too short a distance to reach the channel: the point stays.
  const near = await run("raster.watershed", { pourPoint: off, snap: 500 }, { data });
  assert.deepEqual(near.summary.pourPixel, off);
  await assert.rejects(run("raster.watershed", { pourPoint: off, snap: -1 }, { data }), /snap is a distance in meters/);
});

test("raster.slope is positive everywhere on the tilted valley", async () => {
  const g = await grid((await run("raster.slope", {}, { data: await valleyBytes() })).bytes);
  assert.ok(g.dem.every((v) => Number.isFinite(v) && v > 0));
});

test("raster.clipToPixelWindow crops to the pixel window and shifts the origin", async () => {
  const res = await run("raster.clipToPixelWindow", { window: [2, 3, 6, 7] }, { data: await valleyBytes() });
  assert.deepEqual(res.descriptor.shape, [4, 4]);
  approx(res.descriptor.bbox[0], -92 + 2 * 0.01);
  approx(res.descriptor.bbox[3], 42 - 3 * 0.01);
  const g = await grid(res.bytes);
  assert.equal(g.dem[0], VALLEY.z(2, 3));
});

test("raster.bandMath and raster.algebra compute cell by cell", async () => {
  const data = await valleyBytes();
  const doubled = await grid((await run("raster.bandMath", { op: "*", operand: 2 }, { data })).bytes);
  assert.equal(doubled.dem[0], 2 * VALLEY.z(0, 0));

  const diff = await grid((await run("raster.algebra", { op: "-" }, { data, other: data })).bytes);
  assert.ok(diff.dem.every((v) => v === 0));
});

test("raster.vectorize turns a mask into polygon features", async () => {
  const mask = await run("raster.watershed", { pourPoint: { x: 8, y: 8 } }, { data: await valleyBytes() });
  const res = await run("raster.vectorize", {}, { data: mask.bytes });
  assert.equal(res.descriptor.kind, "vector");
  assert.equal(res.encoding, "json");
  assert.ok(res.descriptor.features >= 1);
});

// ---- results that were wrong ----------------------------------
// Each expected value comes from how the input was built, or from PROJ.

const at = (g, x, y) => g.dem[y * g.width + x];
const near = (a, b, tol, what = "") => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} is not ${b} (within ${tol})`);
const DEG = 180 / Math.PI;
const WALL = { x: 3, y: 5 }; // a cell on the valley's west wall: falls 3 m per cell east, 1 m per cell south

/** Ground size in metres of cell (x, y) of the lon/lat valley, measured by PROJ: the cell's
 *  mid-lines in UTM 15N. The reference the lon/lat terrain results are held to. */
function cellSizeByProj(x, y) {
  const [x0, dx, , y0, , dy] = LONLAT.gt;
  const toUtm = transformer(parseCrs("EPSG:4326"), parseCrs("EPSG:32615"));
  const p = (cx, cy) => toUtm(x0 + cx * dx, y0 + cy * dy);
  const [wx, wy] = p(x, y + 0.5), [ex, ey] = p(x + 1, y + 0.5);
  const [nx, ny] = p(x + 0.5, y), [sx, sy] = p(x + 0.5, y + 1);
  return { cw: Math.hypot(ex - wx, ey - wy), ch: Math.hypot(sx - nx, sy - ny) };
}

/** The valley with a 2-cell border of -9999, tagged as no-data. */
const BORDER = (x, y) => x < 2 || y < 2 || x > 18 || y > 18;
const borderBytes = (opts) => demBytes(21, 21, (x, y) => (BORDER(x, y) ? -9999 : V21.z(x, y)), { nodata: -9999, ...opts });

/** A triangle over the lon/lat valley: apex at the top centre, base along the bottom edge. */
const [LX, LC, , LY] = LONLAT.gt;
const TRIANGLE = { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[[LX + 10.5 * LC, LY], [LX + 21 * LC, LY - 21 * LC], [LX, LY - 21 * LC], [LX + 10.5 * LC, LY]]] } }] };
const inTriangle = (x, y) => Math.abs(x + 0.5 - 10.5) <= ((y + 0.5) / 21) * 10.5;

test("raster.slope on projected cells is the slope the valley was built with", async () => {
  const g = await grid((await run("raster.slope", {}, { data: await v21Bytes(UTM) })).bytes);
  near(at(g, WALL.x, WALL.y), Math.atan(Math.hypot(3 / 30, 1 / 30)) * DEG, 1e-3, "wall slope");
});

test("raster.slope on a lon/lat DEM measures cells in metres, not degrees", async () => {
  const g = await grid((await run("raster.slope", {}, { data: await v21Bytes(LONLAT) })).bytes);
  const { cw, ch } = cellSizeByProj(WALL.x, WALL.y);
  const want = Math.atan(Math.hypot(3 / cw, 1 / ch)) * DEG;
  near(at(g, WALL.x, WALL.y), want, want * 0.005, "wall slope");
  assert.ok(Math.max(...g.dem) < 15, `steepest cell ${Math.max(...g.dem)} degrees: the cells were read as degrees`);
});

test("raster.aspect on a lon/lat DEM uses the cells' ground size", async () => {
  const utm = await grid((await run("raster.aspect", {}, { data: await v21Bytes(UTM) })).bytes);
  near(at(utm, WALL.x, WALL.y), 90 + Math.atan(1 / 3) * DEG, 1e-3, "aspect on square cells");
  const g = await grid((await run("raster.aspect", {}, { data: await v21Bytes(LONLAT) })).bytes);
  const { cw, ch } = cellSizeByProj(WALL.x, WALL.y);
  near(at(g, WALL.x, WALL.y), 90 + Math.atan((1 / ch) / (3 / cw)) * DEG, 0.1, "aspect on lon/lat cells");
});

test("raster.hillshade on a lon/lat DEM is lit, and a level surface has one brightness", async () => {
  const flat = await grid((await run("raster.hillshade", {}, { data: await demBytes(8, 8, () => 50, LONLAT) })).bytes);
  for (const v of flat.dem) near(v, 255 * Math.sin(45 / DEG), 1e-3, "level ground under a 45-degree sun");

  const g = await grid((await run("raster.hillshade", {}, { data: await v21Bytes(LONLAT) })).bytes);
  const { cw, ch } = cellSizeByProj(WALL.x, WALL.y);
  const dzdx = -3 / cw, dzdy = -1 / ch, zenith = 45 / DEG, azimuth = (360 - 315 + 90) / DEG;
  const slope = Math.atan(Math.hypot(dzdx, dzdy)), aspect = Math.atan2(dzdy, -dzdx);
  const want = 255 * (Math.cos(zenith) * Math.cos(slope) + Math.sin(zenith) * Math.sin(slope) * Math.cos(azimuth - aspect));
  near(at(g, WALL.x, WALL.y), want, 1, "wall brightness");
  await assert.rejects(run("raster.hillshade", { altitude: 400 }, { data: await v21Bytes(UTM) }), /altitude/);
});

test("terrain ops leave no-data as no-data, and don't read it as an elevation", async () => {
  const plain = await grid((await run("raster.slope", {}, { data: await v21Bytes(UTM) })).bytes);
  for (const op of ["slope", "aspect", "hillshade", "tri", "tpi", "roughness"]) {
    const res = await run(`raster.${op}`, {}, { data: await borderBytes(UTM) });
    const g = await grid(res.bytes);
    assert.ok(Number.isNaN(g.nodata), `${op}: output tags NaN as no-data`);
    assert.ok(Number.isNaN(at(g, 0, 0)), `${op}: a no-data cell stays no-data`);
    assert.ok(Number.isNaN(at(g, 2, 5)), `${op}: a cell beside no-data is no-data`);
    assert.ok(Number.isFinite(at(g, 5, 5)), `${op}: a cell clear of no-data has a value`);
    const finite = [...g.dem].filter(Number.isFinite);
    assert.ok(Math.max(...finite.map(Math.abs)) <= 360, `${op}: largest value ${Math.max(...finite.map(Math.abs))} came from -9999`);
    if (op === "slope") near(at(g, 5, 5), at(plain, 5, 5), 1e-6, "slope clear of the border");
  }
});

test("terrain ops read an Int16 DEM's no-data value too", async () => {
  const g = await grid((await run("raster.roughness", {}, { data: await borderBytes({ ...UTM, type: gdal.GDT_Int16 }) })).bytes);
  assert.ok(Number.isNaN(at(g, 0, 0)));
  assert.equal(at(g, 5, 5), 8); // 3 m per cell across, 1 m per row: (3 + 3) + (1 + 1)
});

test("a raster with no CRS, and one with several bands, say so", async () => {
  const noCrs = await run("raster.slope", {}, { data: await v21Bytes({ gt: UTM.gt, epsg: null }) });
  assert.match(noCrs.summary.note, /no CRS/);
  const twoBands = await run("raster.bandMath", { op: "+", operand: 1 }, { data: await v21Bytes({ ...UTM, bands: 2 }) });
  assert.match(twoBands.summary.note, /2 bands; only band 1/);
  assert.equal((await grid(twoBands.bytes)).dem[0], V21.z(0, 0) + 1);
});

test("raster.info reports the no-data value", async () => {
  assert.equal((await run("raster.info", {}, { data: await borderBytes(UTM) })).summary.nodata, -9999);
  assert.equal((await run("raster.info", {}, { data: await v21Bytes(UTM) })).summary.nodata, undefined);
});

test("raster.bandMath: operands per op, no-data kept, nothing divided by zero", async () => {
  const data = await v21Bytes(UTM);
  const clamped = await grid((await run("raster.bandMath", { op: "clamp", operand: [105, 110] }, { data })).bytes);
  assert.equal(Math.min(...clamped.dem), 105);
  assert.equal(Math.max(...clamped.dem), 110);
  await assert.rejects(run("raster.bandMath", { op: "clamp", operand: 105 }, { data }), /\[low, high\]/);
  await assert.rejects(run("raster.bandMath", { op: "*" }, { data }), /operand as a number/);
  await assert.rejects(run("raster.bandMath", { op: "/", operand: 0 }, { data }), /divide by 0/);
  const abs = await grid((await run("raster.bandMath", { op: "abs" }, { data })).bytes);
  assert.equal(abs.dem[0], V21.z(0, 0));

  const scaled = await grid((await run("raster.bandMath", { op: "*", operand: 2 }, { data: await borderBytes(UTM) })).bytes);
  assert.ok(Number.isNaN(scaled.dem[0]), "no-data times 2 is no-data, not -19998");
  assert.equal(at(scaled, 5, 5), 2 * V21.z(5, 5));

  const log = await run("raster.bandMath", { op: "log" }, { data: await demBytes(4, 4, (x) => x - 1, UTM) });
  const lg = await grid(log.bytes);
  assert.ok(Number.isNaN(at(lg, 0, 0)) && Number.isNaN(at(lg, 1, 0)), "log of -1 and of 0 is no-data");
  near(at(lg, 3, 0), Math.log(2), 1e-6, "log of 2");
  const none = await run("raster.bandMath", { op: "log" }, { data: await demBytes(4, 4, () => -5, UTM) });
  assert.match(none.summary.note, /Every cell of the result is no-data/);
});

test("raster.mask keeps a range and marks the rest no-data", async () => {
  const data = await v21Bytes(UTM);
  const res = await run("raster.mask", { max: 110 }, { data });
  const g = await grid(res.bytes);
  const kept = [...g.dem].filter(Number.isFinite);
  assert.equal(kept.length, [...Array(441).keys()].filter((i) => V21.z(i % 21, Math.floor(i / 21)) <= 110).length);
  assert.equal(res.summary.keptCells, kept.length);
  assert.ok(kept.every((v) => v <= 110) && Number.isNaN(g.nodata));
  assert.ok(!g.dem.includes(0), "removed cells are not written as 0");

  const tagged = await grid((await run("raster.mask", { min: 100, max: 110, nodata: -1 }, { data })).bytes);
  assert.equal(tagged.nodata, -1);
  assert.ok(tagged.dem.includes(-1));
  await assert.rejects(run("raster.mask", {}, { data }), /min, params.max or both/);
  await assert.rejects(run("raster.mask", { min: 5, max: 1 }, { data }), /above its max/);
});

// ---- what a result's summary says ------------------------------

test("a raster result's summary gives the range and mean of its values and its no-data count", async () => {
  const slope = await run("raster.slope", {}, { data: await v21Bytes(UTM) });
  const g = await grid(slope.bytes);
  const values = [...g.dem];
  near(slope.summary.stats.min, Math.min(...values), 1e-6, "min");
  near(slope.summary.stats.max, Math.atan(Math.hypot(3 / 30, 1 / 30)) * DEG, 1e-3, "max (the wall slope)");
  near(slope.summary.stats.mean, values.reduce((s, v) => s + v, 0) / 441, 1e-4, "mean");
  assert.deepEqual([slope.summary.stats.cells, slope.summary.stats.noData], [441, 0]);

  // On the DEM with a 2-cell no-data border: the border, and the ring of cells beside it.
  const bordered = await run("raster.slope", {}, { data: await borderBytes(UTM) });
  assert.equal(bordered.summary.stats.noData, 441 - 15 * 15);
  assert.ok(bordered.summary.stats.max < 7, `max ${bordered.summary.stats.max}`);

  // GDAL-made rasters say the same, and so do the HydroLang ops, whose results don't change.
  const turned = await run("raster.reproject", { dstCrs: "EPSG:4326" }, { data: await v21Bytes(UTM) });
  assert.deepEqual([turned.summary.stats.min, turned.summary.stats.max], [100, 150]);
  const acc = await run("raster.flowAccumulation", {}, { data: await v21Bytes(UTM) });
  assert.deepEqual([acc.summary.stats.min, acc.summary.stats.max], [1, 441]);
  const none = await run("raster.bandMath", { op: "log" }, { data: await demBytes(4, 4, () => -5, UTM) });
  assert.deepEqual(none.summary.stats, { min: null, max: null, mean: null, cells: 16, noData: 16 });
});

test("raster.zonalStats with keepRaster still says the statistics, and raster.render leaves no-data out of its colours", async () => {
  const kept = await run("raster.zonalStats", { keepRaster: true }, { data: await v21Bytes(LONLAT), other: json(TRIANGLE) });
  assert.ok(kept.bytes);
  assert.match(kept.summary.note, /In the polygon: 221 cell\(s\), mean 116\.968\d*, min 100, max 130, sum 25850/);
  const picture = await run("raster.render", {}, { data: await borderBytes(UTM) });
  // Inside the border the lowest cell is (10, 18) and the highest (2, 2).
  assert.deepEqual([picture.summary.stats.min, picture.summary.stats.max], [V21.z(10, 18), V21.z(2, 2)], "the range of the cells inside the -9999 border");
});

test("raster.render gives a picture to show: the stored one as it is, or a large one averaged down to 1024 on its longest side", async () => {
  const small = await run("raster.render", {}, { data: await v21Bytes(UTM) });
  assert.equal(small.shown, small.bytes.toString("base64"), "a 21x21 raster is shown as stored");
  assert.equal(small.summary.shown, undefined);
  // A PNG's width and height: the IHDR chunk's first two integers.
  const size = (png) => [png.readUInt32BE(16), png.readUInt32BE(20)];
  const large = await run("raster.render", {}, { data: await demBytes(1500, 300, (x) => x, UTM) });
  assert.deepEqual(size(large.bytes), [1500, 300], "stored a pixel per cell");
  assert.deepEqual(large.summary.shown, [1024, 205]);
  assert.deepEqual(size(Buffer.from(large.shown, "base64")), [1024, 205]);
});

test("shrink averages the cells each pixel covers, leaving no-data out", async () => {
  const { shrink } = await import("../src/ops/picture.mjs");
  const g = shrink(Float32Array.from([1, 3, NaN, NaN, 5, 7, NaN, 8]), 4, 2, 2);
  assert.deepEqual([g.width, g.height], [2, 1]);
  assert.deepEqual(Array.from(g.data), [4, 8]);
  const all = shrink(Float32Array.from([NaN, NaN, NaN, NaN]), 4, 1, 2);
  assert.ok(all.data.every(Number.isNaN));
  const fits = new Float32Array(4);
  assert.equal(shrink(fits, 2, 2, 2).data, fits);
});

test("raster.vectorize's summary gives the polygons' extent", async () => {
  const mask = await run("raster.watershed", { pourPoint: { x: 10, y: 10 } }, { data: await v21Bytes(UTM) });
  const outline = await run("raster.vectorize", {}, { data: mask.bytes });
  assert.deepEqual(outline.summary.bbox, [620000, 4614670, 620630, 4615000]);
});

test("raster.mask with binary makes the 0/1 mask raster.vectorize outlines", async () => {
  const data = await v21Bytes(UTM);
  // Vectorize refuses the DEM, and says how to get a mask of it.
  await assert.rejects(run("raster.vectorize", {}, { data }), /raster\.mask with min and\/or max, and binary: true/);
  // The cells at 140 m and above: the two top corners of the valley.
  const high = (x, y) => V21.z(x, y) >= 140;
  const mask = await run("raster.mask", { min: 140, binary: true }, { data });
  const g = await grid(mask.bytes);
  assert.ok(g.dem.every((v, i) => v === (high(i % 21, Math.floor(i / 21)) ? 1 : 0)), "1 in the range, 0 outside it");
  assert.equal(g.nodata, null, "a 0/1 mask tags no no-data value");
  const want = [...Array(441).keys()].filter((i) => high(i % 21, Math.floor(i / 21))).length;
  assert.equal(mask.summary.keptCells, want);

  const outline = parse((await run("raster.vectorize", {}, { data: mask.bytes })).bytes);
  const area = (ring) => Math.abs(ring.reduce((s, p, i) => s + p[0] * ring[(i + 1) % ring.length][1] - ring[(i + 1) % ring.length][0] * p[1], 0)) / 2;
  const total = outline.features.reduce((s, f) => s + area(f.geometry.coordinates[0]), 0);
  assert.equal(total, want * 30 * 30, "the polygons cover the masked cells");
  assert.equal(outline.features.length, 2, "one polygon per corner");

  // No-data is outside any range: 0 in the mask.
  const bordered = await grid((await run("raster.mask", { min: 100, binary: true }, { data: await borderBytes(UTM) })).bytes);
  assert.equal(at(bordered, 0, 0), 0);
  assert.equal(at(bordered, 5, 5), 1);
  const empty = await run("raster.mask", { min: 900, binary: true }, { data });
  assert.match(empty.summary.note, /No cell is within the range: the raster's values run from 100 to 150/);
  await assert.rejects(run("raster.mask", { min: 1, binary: true, nodata: -1 }, { data }), /drop nodata/);
});

test("raster.algebra refuses rasters on different grids, and has no value where it divides by zero", async () => {
  const data = await v21Bytes(UTM);
  await assert.rejects(run("raster.algebra", { op: "-" }, { data, other: await v21Bytes(LONLAT) }), /same grid.*CRSs differ/);
  await assert.rejects(run("raster.algebra", { op: "-" }, { data, other: await v21Bytes({ ...UTM, gt: [620030, 30, 0, 4615000, 0, -30] }) }), /same grid.*different ground/);
  await assert.rejects(run("raster.algebra", { op: "-" }, { data, other: await demBytes(5, 5, V21.z, UTM) }), /same grid.*sizes differ/);
  const ratio = await grid((await run("raster.algebra", { op: "/" }, { data, other: await demBytes(21, 21, (x) => x, UTM) })).bytes);
  assert.ok(Number.isNaN(at(ratio, 0, 3)), "a cell divided by 0 is no-data");
  assert.equal(at(ratio, 2, 20), V21.z(2, 20) / 2);
  const sum = await grid((await run("raster.algebra", { op: "+" }, { data: await borderBytes(UTM), other: data })).bytes);
  assert.ok(Number.isNaN(sum.dem[0]), "no-data plus a value is no-data");
});

test("raster.zonalStats counts the cells whose centre is in the polygon, and only those", async () => {
  let n = 0, sum = 0, min = Infinity, max = -Infinity;
  for (let y = 0; y < 21; y++) for (let x = 0; x < 21; x++) if (inTriangle(x, y)) { const z = V21.z(x, y); n++; sum += z; min = Math.min(min, z); max = Math.max(max, z); }
  const { summary, bytes } = await run("raster.zonalStats", {}, { data: await v21Bytes(LONLAT), other: json(TRIANGLE) });
  assert.equal(bytes, undefined);
  assert.equal(summary.count, n);
  near(summary.mean, sum / n, 1e-9, "mean");
  assert.deepEqual([summary.min, summary.max, summary.sum], [min, max, sum]);
});

test("raster.info gives the cell size, in metres on the ground too for a lon/lat raster", async () => {
  assert.deepEqual((await run("raster.info", {}, { data: await v21Bytes(UTM) })).summary.cellSize, { x: 30, y: 30, units: "metre" });
  const lonLat = (await run("raster.info", {}, { data: await v21Bytes(LONLAT) })).summary.cellSize;
  assert.deepEqual([lonLat.x, lonLat.y, lonLat.units], [0.0003, 0.0003, "degree"]);
  // 0.0003 degrees is 33.36 m of latitude, and of longitude that times cos(41.697°).
  near(lonLat.metres[1], 33.3585, 1e-3, "height (m)");
  near(lonLat.metres[0], 33.3585 * Math.cos((41.69685 * Math.PI) / 180), 1e-3, "width (m)");
  // Every raster op's result says it as well.
  assert.deepEqual((await run("raster.bandMath", { op: "*", operand: 2 }, { data: await v21Bytes(UTM) })).descriptor.cellSize, { x: 30, y: 30, units: "metre" });
});

test("raster.zonalStats gives the ground area of the cells it counted", async () => {
  // The valley's upper 11 rows on the UTM grid: 231 cells of 30 m.
  const [x0, c, , y0] = UTM.gt;
  const upper = { type: "FeatureCollection", crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::26915" } }, features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[[x0, y0], [x0 + 21 * c, y0], [x0 + 21 * c, y0 - 11 * c], [x0, y0 - 11 * c], [x0, y0]]] } }] };
  const utm = (await run("raster.zonalStats", {}, { data: await v21Bytes(UTM), other: json(upper) })).summary;
  assert.equal(utm.count, 231);
  near(utm.areaKm2, (231 * 900) / 1e6, 1e-9, "area on the UTM grid (km²)");
  assert.deepEqual(utm.cellSize, { x: 30, y: 30, units: "metre" });
  // On the lon/lat grid the 17 x 17 cells inside the border, each about 33.36 m by 24.9 m.
  const all = square(LX - 1, LY - 1, LX + 1, LY + 1);
  const ll = (await run("raster.zonalStats", {}, { data: await borderBytes(LONLAT), other: json(all) })).summary;
  const flat = 17 * 17 * 33.3585 * 33.3585 * Math.cos((41.69685 * Math.PI) / 180) / 1e6;
  near(ll.areaKm2, flat, flat * 1e-3, "area on the lon/lat grid (km²)");
});

test("raster.zonalStats leaves the raster's no-data cells out", async () => {
  const all = square(LX - 1, LY - 1, LX + 1, LY + 1);
  const { summary } = await run("raster.zonalStats", {}, { data: await borderBytes(LONLAT), other: json(all) });
  assert.equal(summary.count, 17 * 17);
  assert.ok(summary.min >= 100, `min ${summary.min}: -9999 was counted`);
});

test("raster.zonalStats and clipToPolygon take a polygon in the DEM's CRS or in lon/lat", async () => {
  // The valley's upper 11 rows on the UTM grid: 231 cells, mean elevation 130.7143.
  const [x0, c, , y0] = UTM.gt;
  const upper = [[x0, y0], [x0 + 21 * c, y0], [x0 + 21 * c, y0 - 11 * c], [x0, y0 - 11 * c], [x0, y0]];
  let n = 0, sum = 0;
  for (let y = 0; y <= 10; y++) for (let x = 0; x < 21; x++) { n++; sum += V21.z(x, y); }
  const data = await v21Bytes(UTM);

  const inUtm = { type: "FeatureCollection", crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::26915" } }, features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [upper] } }] };
  const a = (await run("raster.zonalStats", {}, { data, other: json(inUtm) })).summary;
  assert.equal(a.count, n);
  near(a.mean, sum / n, 1e-9, "mean, polygon in UTM");

  const toLonLat = transformer(parseCrs("EPSG:26915"), parseCrs("EPSG:4326"));
  const inLonLat = { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [upper.map(([x, y]) => toLonLat(x, y))] } }] };
  const b = (await run("raster.zonalStats", {}, { data, other: json(inLonLat) })).summary;
  assert.equal(b.count, n);
  near(b.mean, sum / n, 1e-9, "mean, polygon in lon/lat");

  // The watershed above the valley's mid-point, traced by vectorize, is that same upper half.
  const mask = await run("raster.watershed", { pourPoint: { x: 10, y: 10 } }, { data });
  const outline = await run("raster.vectorize", {}, { data: mask.bytes });
  assert.equal(parse(outline.bytes).crs.properties.name, "urn:ogc:def:crs:EPSG::26915");
  const viaOutline = (await run("raster.zonalStats", {}, { data, other: outline.bytes })).summary;
  assert.equal(viaOutline.count, n);
  near(viaOutline.mean, sum / n, 1e-9, "mean, vectorize's outline");

  const clipped = await run("raster.clipToPolygon", {}, { data, other: outline.bytes });
  assert.deepEqual(clipped.descriptor.shape, [11, 21]);
  assert.equal(clipped.descriptor.crs, "EPSG:26915");
});

test("raster.vectorize marks a projected CRS in its GeoJSON and leaves lon/lat unmarked", async () => {
  const mask = (await run("raster.watershed", { pourPoint: { x: 10, y: 10 } }, { data: await v21Bytes(LONLAT) })).bytes;
  assert.equal(parse((await run("raster.vectorize", {}, { data: mask })).bytes).crs, undefined);
});

test("raster.clipToPolygon keeps the source grid and marks the outside no-data", async () => {
  const res = await run("raster.clipToPolygon", {}, { data: await v21Bytes(LONLAT), other: json(TRIANGLE) });
  const g = await grid(res.bytes);
  assert.deepEqual([g.width, g.height], [21, 21]);
  g.geoTransform.forEach((v, i) => near(v, LONLAT.gt[i], 1e-12, `geotransform[${i}]`));
  assert.ok(Number.isNaN(g.nodata));
  for (let y = 0; y < 21; y++) for (let x = 0; x < 21; x++) {
    if (inTriangle(x, y)) assert.equal(at(g, x, y), V21.z(x, y), `cell (${x}, ${y}) inside`);
    else assert.ok(Number.isNaN(at(g, x, y)), `cell (${x}, ${y}) outside is ${at(g, x, y)}`);
  }
  const data = await v21Bytes(LONLAT);
  await assert.rejects(run("raster.clipToPolygon", {}, { data, other: data }), /isn't GeoJSON/);
  await assert.rejects(run("raster.clipToPolygon", {}, { data, other: json(fc(point(LX + 0.001, LY - 0.001))) }), /must hold a polygon; it holds Point/);
  await assert.rejects(run("raster.clipToPolygon", {}, { data, other: json(square(10, 10, 11, 11)) }), /doesn't overlap the raster/);

  // An integer raster with no no-data value comes out as Float32, which can hold NaN.
  const int = await grid((await run("raster.clipToPolygon", {}, { data: await v21Bytes({ ...LONLAT, type: gdal.GDT_Int16 }), other: json(TRIANGLE) })).bytes);
  assert.ok(Number.isNaN(at(int, 0, 0)) && at(int, 10, 20) === V21.z(10, 20));
  // One with its own no-data value keeps it.
  const own = await grid((await run("raster.clipToPolygon", {}, { data: await borderBytes(LONLAT), other: json(TRIANGLE) })).bytes);
  assert.equal(own.nodata, -9999);
  assert.equal(at(own, 0, 10), -9999);
});

test("raster.reproject: an integer raster with no no-data value gets no-data corners, not untagged 0s", async () => {
  // A target 5 cells wider than the Int16 DEM on every side. Before: the margin was 0, untagged.
  const params = { dstCrs: "EPSG:4326", bbox: [LX - 5 * LC, LY - 26 * LC, LX + 26 * LC, LY + 5 * LC], width: 31, height: 31 };
  const data = await v21Bytes({ ...LONLAT, type: gdal.GDT_Int16 });
  const res = await run("raster.reproject", params, { data });
  const g = await grid(res.bytes);
  assert.ok(Number.isNaN(at(g, 0, 0)) && at(g, 15, 25) === V21.z(10, 20), `${at(g, 0, 0)}, ${at(g, 15, 25)}`);
  assert.match(res.summary.note, /Int16 with no no-data value, so the result is Float32/);
  // An integer type asked for keeps its 0s, and the reply says what they are.
  const asked = await run("raster.reproject", { ...params, outputType: "Int16" }, { data });
  assert.equal(at(await grid(asked.bytes), 0, 0), 0);
  assert.match(asked.summary.note, /Int16 with no no-data value: the cells the source doesn't cover are 0/);
});

test("raster.aspect: a flat cell is no-data, not -1", async () => {
  const res = await run("raster.aspect", {}, { data: await demBytes(5, 5, () => 100, { gt: UTM.gt, epsg: UTM.epsg }) });
  const g = await grid(res.bytes);
  assert.ok(g.dem.every(Number.isNaN), String([...g.dem].slice(0, 5)));
  assert.match(res.summary.note, /Every cell of the result is no-data/);
});

test("raster.reproject: a lon/lat bbox for a projected target, one of width and height, and no zeros in the corners", async () => {
  const [w, s, e, n] = [LX, LY - 21 * LC, LX + 21 * LC, LY];
  const res = await run("raster.reproject", { dstCrs: "EPSG:26915", bbox: [w, s, e, n] }, { data: await v21Bytes(LONLAT) });
  const toUtm = transformer(parseCrs("EPSG:4326"), parseCrs("EPSG:26915"));
  const corners = [toUtm(w, s), toUtm(w, n), toUtm(e, s), toUtm(e, n)];
  const want = [Math.min(...corners.map((c) => c[0])), Math.min(...corners.map((c) => c[1])), Math.max(...corners.map((c) => c[0])), Math.max(...corners.map((c) => c[1]))];
  res.descriptor.bbox.forEach((v, i) => near(v, want[i], 40, `bbox[${i}]`));
  assert.ok(res.descriptor.shape[0] > 10 && res.descriptor.shape[1] > 10, `shape ${res.descriptor.shape}`);

  const wide = await run("raster.reproject", { dstCrs: "EPSG:4326", width: 32 }, { data: await valleyBytes() });
  assert.deepEqual(wide.descriptor.shape, [32, 32]);

  // A target grid 5 cells wider than the source on every side: the source's cells land where
  // they were, and the ground it doesn't cover is no-data, not 0.
  const wider = { dstCrs: "EPSG:4326", bbox: [LX - 5 * LC, LY - 26 * LC, LX + 26 * LC, LY + 5 * LC], width: 31, height: 31 };
  const padded = await grid((await run("raster.reproject", wider, { data: await v21Bytes(LONLAT) })).bytes);
  assert.ok(Number.isNaN(padded.nodata));
  for (let y = 0; y < 31; y++) for (let x = 0; x < 31; x++) {
    const inside = x >= 5 && x < 26 && y >= 5 && y < 26;
    if (inside) assert.equal(at(padded, x, y), V21.z(x - 5, y - 5), `cell (${x}, ${y})`);
    else assert.ok(Number.isNaN(at(padded, x, y)), `cell (${x}, ${y}) off the source is ${at(padded, x, y)}`);
  }
  // A source with its own no-data value keeps it there.
  const own = await grid((await run("raster.reproject", wider, { data: await borderBytes(LONLAT) })).bytes);
  assert.equal(own.nodata, -9999);
  assert.equal(at(own, 0, 0), -9999);

  const data = await v21Bytes(UTM);
  await assert.rejects(run("raster.reproject", { dstCrs: "EPSG:4326", resampling: "bilinaer" }, { data }), /resampling must be one of.*bilinear/);
  await assert.rejects(run("raster.reproject", { dstCrs: "EPSG:4326", bbox: "-91.6,41.69,-91.59,41.7" }, { data }), /bbox must be/);
  await assert.rejects(run("raster.reproject", { dstCrs: "EPSG:4326", width: 2.5 }, { data }), /size must be \[width, height\] in whole cells.*got \[2\.5,0\]/);
  await assert.rejects(run("raster.reproject", { dstCrs: "EPSG:999999" }, { data }), /unknown CRS/);
});

test("raster.algebra's refusal of two grids names gdal.raster.reproject with like; raster.mask refuses a nodata inside its range", async () => {
  // It sent the caller to raster.reproject (and dstCrs), which can't match a projected grid.
  await assert.rejects(run("raster.algebra", { op: "-" }, { data: await v21Bytes(UTM), other: await v21Bytes(LONLAT) }), /gdal\.raster\.reproject \(like: this raster's handle\)/);
  // A nodata of 0 with min -10 removed the kept zeros.
  await assert.rejects(run("raster.mask", { min: 100, max: 200, nodata: 150 }, { data: await valleyBytes() }), /nodata \(150\) is inside the range kept/);
  assert.ok((await run("raster.mask", { min: 100, max: 200, nodata: -9999 }, { data: await valleyBytes() })).bytes);
});
