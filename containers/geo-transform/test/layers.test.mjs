// table.to-vector and vector.to-table (src/ops/layers.mjs), called with their data:
// each way a table carries geometry, against coordinates written out here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { getOp } from "../src/ops/index.mjs";
import { coordinateColumns, readGeometry } from "../src/ops/layers.mjs";
import { json, parse, square, point, fc } from "./fixtures.mjs";

const run = (id, params, inputs) => getOp(id)({ params, inputs });
const toVector = async (rows, params = {}) => {
  const res = await run("table.to-vector", params, { data: typeof rows === "string" ? Buffer.from(rows, "utf8") : json(rows) });
  return { res, gj: parse(res.bytes) };
};

// NOAA-like station rows: one without coordinates.
const STATIONS = [
  { id: "GHCND:USC00134101", name: "IOWA CITY", latitude: 41.6092, longitude: -91.5052, prcp: 12.4 },
  { id: "GHCND:USW00014990", name: "CEDAR RAPIDS", latitude: 41.8833, longitude: -91.7167, prcp: 3.0 },
  { id: "GHCND:US1IAJH0001", name: "NO PLACE", latitude: null, longitude: null, prcp: 0.5 },
];

test("a point per row, its coordinate columns found by name, the other columns kept", async () => {
  const { res, gj } = await toVector(STATIONS);
  assert.equal(gj.features.length, 2);
  assert.deepEqual(gj.features[0].geometry, { type: "Point", coordinates: [-91.5052, 41.6092] });
  assert.equal(gj.features[1].properties.prcp, 3.0);
  assert.equal(gj.features[1].properties.name, "CEDAR RAPIDS");
  assert.equal(res.descriptor.kind, "vector");
  assert.match(res.summary.note, /^2 feature\(s\) from 3 row\(s\): a point per row, in EPSG:4326\. x and y are columns 'longitude' and 'latitude'\. Left out: 1 with no coordinates/);
});

test("coordinate columns by name: the agencies' own spellings, and none for a table without them", () => {
  assert.deepEqual(coordinateColumns(["site_no", "dec_lat_va", "dec_long_va"]), { x: "dec_long_va", y: "dec_lat_va" });
  assert.deepEqual(coordinateColumns(["MonitoringLocationIdentifier", "LatitudeMeasure", "LongitudeMeasure"]), { x: "LongitudeMeasure", y: "LatitudeMeasure" });
  assert.deepEqual(coordinateColumns(["staid", "lat_gage", "lng_gage"]), { x: "lng_gage", y: "lat_gage" });
  assert.deepEqual(coordinateColumns(["station", "lon", "lat"]), { x: "lon", y: "lat" });
  assert.equal(coordinateColumns(["max", "may", "flow"]), null);
});

test("named columns, a third coordinate, and a vendor's CSV as stored", async () => {
  const { gj } = await toVector("site,east,north,elev\nA,620000,4615000,210.5\nB,620300,4614700,205\n", { x: "east", y: "north", z: "elev", crs: "EPSG:26915" });
  assert.deepEqual(gj.features.map((f) => f.geometry.coordinates), [[620000, 4615000, 210.5], [620300, 4614700, 205]]);
  assert.equal(gj.crs.properties.name, "urn:ogc:def:crs:EPSG::26915");
});

test("coordinates that can't be lon/lat are refused, saying whether they look swapped or need a crs", async () => {
  await assert.rejects(toVector([{ e: 620000, n: 4615000 }], { x: "e", y: "n" }), /not longitude and latitude, which the layer is taken to be in\. Give output-crs/);
  // output-crs is GDAL's name for the CRS the points are in; crs was ours, and is read too.
  const named = await toVector([{ e: 620000, n: 4615000 }], { x: "e", y: "n", "output-crs": "EPSG:26915" });
  const former = await toVector([{ e: 620000, n: 4615000 }], { x: "e", y: "n", crs: "EPSG:26915" });
  assert.equal(named.gj.crs.properties.name, "urn:ogc:def:crs:EPSG::26915");
  assert.deepEqual(named.gj, former.gj);
  await assert.rejects(toVector([{ lat: 41.6, lon: -91.5 }], { x: "lat", y: "lon" }), /look swapped/);
  await assert.rejects(toVector([{ a: 1 }], { x: "a" }), /give both x and y/);
  await assert.rejects(toVector([{ a: 1, b: 2 }], { x: "a", y: "c" }), /no y column 'c'\. It has: a, b/);
  await assert.rejects(toVector([{ flow: 1 }]), /no coordinate columns found .* Columns: flow/);
});

test("a geometry per row: WKT, EWKT naming its CRS, WKB as hex, GeoJSON, Esri JSON", async () => {
  const wkt = await toVector([{ reach: 1, wkt: "LINESTRING(-91.5 41.6, -91.4 41.7)" }, { reach: 2, wkt: "" }]);
  assert.deepEqual(wkt.gj.features[0].geometry, { type: "LineString", coordinates: [[-91.5, 41.6], [-91.4, 41.7]] });
  assert.deepEqual(wkt.gj.features[0].properties, { reach: 1 });
  assert.match(wkt.res.summary.note, /geometries from column 'wkt'.*Left out: 1 with no geometry/);

  const ewkt = await toVector([{ g: "SRID=26915;POINT(620000 4615000)" }], { geometry: "g" });
  assert.equal(ewkt.gj.crs.properties.name, "urn:ogc:def:crs:EPSG::26915");
  assert.match(ewkt.res.summary.note, /They name their CRS: EPSG:26915/);

  // POINT(1 2), little-endian WKB.
  const wkb = await toVector([{ geom: "0101000000000000000000F03F0000000000000040" }]);
  assert.deepEqual(wkb.gj.features[0].geometry, { type: "Point", coordinates: [1, 2] });

  const geojson = await toVector([{ geometry: { type: "Point", coordinates: [3, 4] } }, { geometry: JSON.stringify({ type: "Point", coordinates: [5, 6] }) }]);
  assert.deepEqual(geojson.gj.features.map((f) => f.geometry.coordinates), [[3, 4], [5, 6]]);
});

test("an Esri polygon: its clockwise outer ring and the hole inside it, as GeoJSON's anticlockwise outer ring and its hole", () => {
  // Esri: outer rings clockwise, holes anticlockwise.
  const outer = [[0, 0], [0, 4], [4, 4], [4, 0], [0, 0]];
  const hole = [[1, 1], [2, 1], [2, 2], [1, 2], [1, 1]];
  const { geometry, srid } = readGeometry({ rings: [outer, hole], spatialReference: { wkid: 102100, latestWkid: 3857 } });
  assert.equal(srid, 3857);
  assert.equal(geometry.type, "Polygon");
  assert.deepEqual(geometry.coordinates[0], outer.slice().reverse());
  assert.deepEqual(geometry.coordinates[1], hole.slice().reverse());
  const two = readGeometry({ rings: [outer, [[10, 10], [10, 11], [11, 11], [11, 10], [10, 10]]] }).geometry;
  assert.equal(two.type, "MultiPolygon");
  assert.equal(readGeometry({ paths: [[[0, 0], [1, 1]]] }).geometry.type, "LineString");
  assert.deepEqual(readGeometry({ x: 1, y: 2 }).geometry, { type: "Point", coordinates: [1, 2] });
});

test("vertex rows: a line per group in orderBy's order, a closed polygon, a group too short left out", async () => {
  // A cross-section surveyed out of order, and a second with one vertex.
  const rows = [
    { xs: "A", station_m: 20, lon: -91.50, lat: 41.60, z: 201 },
    { xs: "A", station_m: 0, lon: -91.52, lat: 41.60, z: 205 },
    { xs: "A", station_m: 10, lon: -91.51, lat: 41.60, z: 199 },
    { xs: "B", station_m: 0, lon: -91.40, lat: 41.70, z: 210 },
  ];
  const { res, gj } = await toVector(rows, { shape: "line", groupBy: "xs", orderBy: "station_m" });
  assert.equal(gj.features.length, 1);
  assert.deepEqual(gj.features[0].geometry.coordinates, [[-91.52, 41.6], [-91.51, 41.6], [-91.5, 41.6]]);
  // Only the columns with one value in all its rows, and the vertex count.
  assert.deepEqual(gj.features[0].properties, { xs: "A", vertices: 3 });
  assert.match(res.summary.note, /a line per value of 'xs', vertices in 'station_m' order.*Left out: 1 with a line with fewer than 2 vertices/);

  const ring = await toVector([{ lon: 0, lat: 0 }, { lon: 1, lat: 0 }, { lon: 1, lat: 1 }], { shape: "polygon" });
  assert.deepEqual(ring.gj.features[0].geometry.coordinates[0], [[0, 0], [1, 0], [1, 1], [0, 0]]);
  await assert.rejects(toVector(rows, { groupBy: "xs" }), /give shape 'line' or 'polygon'/);
});

test("a rectangle per row from extent columns", async () => {
  const { res, gj } = await toVector([{ huc: "07080209", minx: -92, miny: 41, maxx: -91, maxy: 42 }, { huc: "bad", minx: 1, miny: 1, maxx: 0, maxy: 2 }], { bbox: ["minx", "miny", "maxx", "maxy"] });
  assert.deepEqual(gj.features[0].geometry.coordinates[0], [[-92, 41], [-91, 41], [-91, 42], [-92, 42], [-92, 41]]);
  assert.match(res.summary.note, /Left out: 1 with an extent whose west isn't below its east/);
  await assert.rejects(toVector([{ a: 1 }], { bbox: ["a"] }), /bbox names four columns/);
});

test("vector.to-table: properties as rows, with a point's coordinates or a polygon's centre of area, or WKT", async () => {
  const data = json(fc(point(-91.5, 41.6, { site: "A", x: 7 }), square(0, 0, 2, 2, { site: "B" })));
  const plain = await run("vector.to-table", {}, { data });
  assert.equal(plain.descriptor.kind, "table");
  // Every row has every column, as a table's do.
  assert.deepEqual(parse(plain.bytes), [{ site: "A", x: 7 }, { site: "B", x: null }]);
  const xy = parse((await run("vector.to-table", { geometry: "xy" }, { data })).bytes);
  // A property already named x keeps it; the coordinate is _x.
  assert.deepEqual(xy[0], { site: "A", x: 7, _x: -91.5, y: 41.6 });
  assert.deepEqual([xy[1]._x, xy[1].y], [1, 1]);
  const wkt = parse((await run("vector.to-table", { geometry: "wkt" }, { data })).bytes);
  assert.equal(wkt[0].wkt, "POINT (-91.5 41.6)");
  await assert.rejects(run("vector.to-table", { geometry: "lonlat" }, { data }), /geometry is one of none, xy, wkt/);
});

test("a table made a layer and back keeps its rows", async () => {
  const { res } = await toVector(STATIONS);
  const back = parse((await run("vector.to-table", { geometry: "xy" }, { data: res.bytes })).bytes);
  assert.deepEqual(back.map((r) => [r.name, r.prcp]), [["IOWA CITY", 12.4], ["CEDAR RAPIDS", 3]]);
});
