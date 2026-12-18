import { test } from "node:test";
import assert from "node:assert/strict";
import { getOp } from "../src/ops/index.mjs";
import proj4 from "proj4";
import { json, parse, square, point, fc } from "./fixtures.mjs";

const run = (id, params, inputs) => getOp(id)({ params, inputs });

// ---- vector.* ------------------------------------------------------------

test("vector.buffer turns a point into a polygon of about the right size", async () => {
  const res = await run("vector.buffer", { radius: 1 }, { data: json(fc(point(0, 0))) });
  assert.deepEqual(res.summary.geometryTypes, ["Polygon"]);
  const [, minY, , maxY] = res.descriptor.bbox;
  // 2 km across is about 0.018° of latitude.
  assert.ok(Math.abs(maxY - minY - 0.018) < 0.001, String(maxY - minY));
});

test("vector.buffer rejects a missing distance, GDAL's name for it, and takes radius, its former name", async () => {
  await assert.rejects(run("vector.buffer", {}, { data: json(fc(point(0, 0))) }), /requires numeric params\.distance/);
  const named = await run("vector.buffer", { distance: 1 }, { data: json(fc(point(0, 0))) });
  const former = await run("vector.buffer", { radius: 1 }, { data: json(fc(point(0, 0))) });
  assert.deepEqual(parse(named.bytes), parse(former.bytes));
  assert.equal(parse(named.bytes).features.length, 1);
});

test("vector.attribute-filter keeps matching features", async () => {
  const data = json(fc(point(0, 0, { v: 1 }), point(1, 1, { v: 2 }), point(2, 2, { v: 3 })));
  const out = parse((await run("vector.attribute-filter", { column: "v", op: ">", value: 1 }, { data })).bytes);
  assert.deepEqual(out.features.map((f) => f.properties.v), [2, 3]);
});

test("vector.centroid returns the centre of a square", async () => {
  const out = parse((await run("vector.centroid", {}, { data: json(fc(square(0, 0, 2, 2))) })).bytes);
  assert.deepEqual(out.features[0].geometry.coordinates, [1, 1]);
});

test("vector.clip-to-polygon intersects the target with the second layer", async () => {
  const res = await run("vector.clip-to-polygon", {}, { data: json(fc(square(0, 0, 2, 2))), other: json(fc(square(1, 1, 3, 3))) });
  assert.deepEqual(res.descriptor.bbox, [1, 1, 2, 2]);
});

test("vector.clip-to-polygon requires the second layer", async () => {
  await assert.rejects(run("vector.clip-to-polygon", {}, { data: json(fc(square(0, 0, 2, 2))) }), /handleB/);
});

test("vector.reproject converts degrees to Web Mercator metres", async () => {
  const out = parse((await run("vector.reproject", { toCrs: "EPSG:3857" }, { data: json(fc(point(1, 0))) })).bytes);
  const [x, y] = out.features[0].geometry.coordinates;
  assert.ok(Math.abs(x - 111_319.49) < 0.01, String(x));
  assert.ok(Math.abs(y) < 1e-6);
});

// ---- table.* -------------------------------------------------------------

const flows = [
  { site: "A", year: 2020, q: 10 },
  { site: "A", year: 2021, q: 30 },
  { site: "B", year: 2020, q: 5 },
  { site: "B", year: 2021, q: 7 },
];

test("table.filter keeps rows matching the comparison", async () => {
  const out = parse((await run("table.filter", { column: "q", op: ">=", value: 10 }, { data: json(flows) })).bytes);
  assert.deepEqual(out.map((r) => r.q), [10, 30]);
});

test("table.groupby-aggregate rolls up per group", async () => {
  const params = { groupBy: ["site"], aggregates: { total: { fn: "sum", col: "q" }, n: { fn: "count" } } };
  const out = parse((await run("table.groupby-aggregate", params, { data: json(flows) })).bytes);
  const bySite = Object.fromEntries(out.map((r) => [r.site, r]));
  assert.equal(bySite.A.total, 40);
  assert.equal(bySite.B.total, 12);
  assert.equal(bySite.A.n, 2);
});

test("table.groupby-aggregate rejects an unknown aggregate", async () => {
  const params = { groupBy: ["site"], aggregates: { x: { fn: "eval", col: "q" } } };
  await assert.rejects(run("table.groupby-aggregate", params, { data: json(flows) }), /not in/);
});

test("table.join matches rows from the second table", async () => {
  const sites = [{ site: "A", river: "Iowa" }, { site: "B", river: "Cedar" }];
  const out = parse((await run("table.join", { on: "site" }, { data: json(flows), other: json(sites) })).bytes);
  assert.equal(out.length, 4);
  assert.ok(out.every((r) => r.river === (r.site === "A" ? "Iowa" : "Cedar")));
});

test("table.pivot spreads a column into one column per value", async () => {
  const out = parse((await run("table.pivot", { on: "year", value: "q", groupBy: ["site"] }, { data: json(flows) })).bytes);
  const a = out.find((r) => r.site === "A");
  assert.equal(a["2020"], 10);
  assert.equal(a["2021"], 30);
});

test("table.derive adds a computed column", async () => {
  const out = parse((await run("table.derive", { newCol: "q2", op: "*", left: "q", right: 2 }, { data: json(flows) })).bytes);
  assert.deepEqual(out.map((r) => r.q2), [20, 60, 10, 14]);
});

test("table ops reject input that isn't an array of records", async () => {
  await assert.rejects(run("table.head", {}, { data: json({ not: "a table" }) }), /JSON array/);
});

// ---- results that were wrong ----------------------------------

const UTM15 = { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::26915" } };
/** The spec suite's outlet: this UTM 15N point and its lon/lat (packages/mcp-server/geo-specs). */
const OUTLET_UTM = [620315, 4614385], OUTLET_LONLAT = [-91.554643, 41.6721451];

test("vector.reproject reads the layer's own CRS, and knows any EPSG code", async () => {
  const utm = { ...fc(point(...OUTLET_UTM)), crs: UTM15 };
  const res = await run("vector.reproject", { toCrs: "EPSG:4326" }, { data: json(utm) });
  const out = parse(res.bytes);
  const [lon, lat] = out.features[0].geometry.coordinates;
  // Held to proj4js, a second implementation of the projection, to 1e-5 degrees (about a metre).
  // NAD83 (UTM 15N's datum) and WGS84 differ by up to about a metre. GDAL takes the most accurate transformation PROJ has grids for (here a shift of about 0.2 m), proj4js takes none, so the two agree to about a metre, not to a millimetre.
  const [wantLon, wantLat] = proj4("+proj=utm +zone=15 +datum=NAD83 +units=m +no_defs", "EPSG:4326", OUTLET_UTM);
  assert.ok(Math.abs(lon - wantLon) < 1e-5 && Math.abs(lat - wantLat) < 1e-5, `${lon}, ${lat}`);
  assert.ok(Math.abs(lon - OUTLET_LONLAT[0]) < 1e-5 && Math.abs(lat - OUTLET_LONLAT[1]) < 1e-5);
  assert.equal(res.descriptor.crs, "EPSG:4326");
  assert.equal(out.crs, undefined, "lon/lat output carries no crs member");

  const back = await run("vector.reproject", { toCrs: "EPSG:26915" }, { data: res.bytes });
  const [x, y] = parse(back.bytes).features[0].geometry.coordinates;
  assert.ok(Math.abs(x - OUTLET_UTM[0]) < 0.01 && Math.abs(y - OUTLET_UTM[1]) < 0.01, `${x}, ${y}`);
  assert.deepEqual(parse(back.bytes).crs, UTM15);
  assert.equal(back.descriptor.crs, "EPSG:26915");
  await assert.rejects(run("vector.reproject", { toCrs: "EPSG:999999" }, { data: res.bytes }), /unknown CRS/);
});

test("vector.buffer on a projected layer buffers on the ground and stays in that CRS", async () => {
  const res = await run("vector.buffer", { radius: 1 }, { data: json({ ...fc(point(...OUTLET_UTM)), crs: UTM15 }) });
  const [minX, minY, maxX, maxY] = res.descriptor.bbox;
  // 1 km each way from the point, in metres.
  for (const [got, want] of [[minX, OUTLET_UTM[0] - 1000], [maxX, OUTLET_UTM[0] + 1000], [minY, OUTLET_UTM[1] - 1000], [maxY, OUTLET_UTM[1] + 1000]]) {
    assert.ok(Math.abs(got - want) < 10, `${got} is not ${want}`);
  }
  assert.equal(res.descriptor.crs, "EPSG:26915");
  assert.deepEqual(parse(res.bytes).crs, UTM15);
});

test("vector.buffer with nothing left says so instead of failing", async () => {
  const res = await run("vector.buffer", { radius: -5 }, { data: json(fc(point(0, 0))) });
  assert.equal(res.summary.features, 0);
  assert.equal(res.descriptor.bbox, null);
  assert.match(res.summary.note, /Nothing is left/);
});

test("vector ops keep the layer's CRS on their output", async () => {
  const layer = { ...fc(square(620000, 4614000, 620600, 4614600, { a: 1 })), crs: UTM15 };
  for (const [id, params] of [["vector.centroid", {}], ["vector.simplify", { tolerance: 1 }], ["vector.dissolve", {}], ["vector.attribute-filter", { column: "a", op: "==", value: 1 }]]) {
    const res = await run(id, params, { data: json(layer) });
    assert.equal(res.descriptor.crs, "EPSG:26915", id);
    assert.deepEqual(parse(res.bytes).crs, UTM15, id);
  }
});

test("vector.attribute-filter compares numbers with numbers, and says when nothing matches", async () => {
  const data = json(fc(point(0, 0, { v: 1, site: "05454500" }), point(1, 1, { v: 2, site: "05453520" }), point(2, 2, { site: "x" })));
  const text = parse((await run("vector.attribute-filter", { column: "v", op: ">=", value: "2" }, { data })).bytes);
  assert.deepEqual(text.features.map((f) => f.properties.v), [2]);
  const number = parse((await run("vector.attribute-filter", { column: "site", op: "==", value: 5454500 }, { data })).bytes);
  assert.deepEqual(number.features.map((f) => f.properties.site), ["05454500"]);
  const below = parse((await run("vector.attribute-filter", { column: "v", op: "<", value: 5 }, { data })).bytes);
  assert.equal(below.features.length, 2, "a feature without the property is not 'less than 5'");

  await assert.rejects(run("vector.attribute-filter", { column: "vv", op: ">", value: 1 }, { data }), /no property 'vv'. It has: v, site/);
  const none = await run("vector.attribute-filter", { column: "v", op: ">", value: 99 }, { data });
  assert.equal(none.summary.features, 0);
  assert.equal(none.descriptor.bbox, null);
  assert.match(none.summary.note, /No feature has v > 99. 'v' holds values like 1, 2/);
});

test("vector.spatial-join runs only the predicates it has, and matches a layer in another CRS", async () => {
  const gauges = json(fc(point(0.5, 0.5, { name: "in" }), point(5, 5, { name: "out" })));
  const basin = json(fc(square(0, 0, 1, 1, { basin: "X" })));
  for (const predicate of ["touches", "disjoint", "Within"]) {
    await assert.rejects(run("vector.spatial-join", { predicate }, { data: gauges, other: basin }), /predicate must be one of intersects\|within\|contains/);
  }
  const res = await run("vector.spatial-join", { predicate: "within" }, { data: gauges, other: basin });
  assert.deepEqual(parse(res.bytes).features.map((f) => [f.properties.name, f.properties.basin, f.properties._matched]), [["in", "X", 1], ["out", undefined, 0]]);
  assert.equal(res.summary.matched, 1);

  // The same basin in Web Mercator still contains the lon/lat gauge.
  const mercator = await run("vector.reproject", { toCrs: "EPSG:3857" }, { data: basin });
  const across = await run("vector.spatial-join", { predicate: "within" }, { data: gauges, other: mercator.bytes });
  assert.deepEqual(parse(across.bytes).features.map((f) => f.properties._matched), [1, 0]);
  const clipped = await run("vector.clip-to-polygon", {}, { data: json(fc(square(0.5, 0.5, 2, 2))), other: mercator.bytes });
  clipped.descriptor.bbox.forEach((v, i) => assert.ok(Math.abs(v - [0.5, 0.5, 1, 1][i]) < 1e-9, `bbox[${i}] ${v}`));
});

test("table.filter compares numbers with numbers, skips empty cells, and refuses a column that isn't there", async () => {
  const rows = [{ site: "A", q: 10 }, { site: "B", q: 30 }, { site: "C", q: null }, { site: "D" }];
  const data = json(rows);
  const text = parse((await run("table.filter", { column: "q", op: "==", value: "10" }, { data })).bytes);
  assert.deepEqual(text.map((r) => r.site), ["A"]);
  const below = parse((await run("table.filter", { column: "q", op: "<", value: 20 }, { data })).bytes);
  assert.deepEqual(below.map((r) => r.site), ["A"], "an empty cell is not 'less than 20'");
  const not = parse((await run("table.filter", { column: "q", op: "!=", value: 10 }, { data })).bytes);
  assert.deepEqual(not.map((r) => r.site), ["B", "C", "D"]);
  const ids = parse((await run("table.filter", { column: "id", op: "==", value: 5454500 }, { data: json([{ id: "05454500" }, { id: "05453520" }]) })).bytes);
  assert.deepEqual(ids, [{ id: "05454500" }]);

  await assert.rejects(run("table.filter", { column: "flow", op: ">", value: 1 }, { data }), /no column 'flow'. It has: site, q/);
  const none = await run("table.filter", { column: "q", op: ">", value: 99 }, { data });
  assert.equal(none.summary.rows, 0);
  assert.match(none.summary.note, /No row has q > 99. 'q' holds values like 10, 30/);
});

test("table.join runs only the joins it has, each keeping the rows it should", async () => {
  const data = json([{ site: "A" }, { site: "C" }]), other = json([{ site: "A", v: 1 }, { site: "D", v: 2 }]);
  const sites = async (how) => parse((await run("table.join", { on: "site", how }, { data, other })).bytes).map((r) => r.site).sort();
  assert.deepEqual(await sites("inner"), ["A"]);
  assert.deepEqual(await sites("left"), ["A", "C"]);
  assert.deepEqual(await sites("right"), ["A", "D"]);
  assert.deepEqual(await sites("full"), ["A", "C", "D"]);
  await assert.rejects(run("table.join", { on: "site", how: "outer" }, { data, other }), /how must be one of inner\|left\|right\|full/);
  await assert.rejects(run("table.join", { on: "station" }, { data, other }), /no column in the first table called 'station'. It has: site/);
  await assert.rejects(run("table.join", { on: [["site"], ["station"]] }, { data, other }), /second table \(handleB\) called 'station'. It has: site, v/);
});

test("a vector result's summary names the properties its features carry", async () => {
  const res = await run("vector.centroid", {}, { data: json(fc(square(0, 0, 2, 2, { name: "a", area: 4 }), square(4, 4, 6, 6, { name: "b", basin: "X" }))) });
  assert.deepEqual(res.summary.properties, ["name", "area", "basin"]);
  assert.deepEqual([res.summary.features, res.summary.geometryTypes, res.summary.bbox], [2, ["Point"], [1, 1, 5, 5]]);
});

// ---- chains that used to dead-end -----------------------------

test("vector.clip-to-bbox keeps the points in the box, and cuts lines and polygons at its edge", async () => {
  const layer = fc(point(0.5, 0.5, { name: "in" }), point(5, 5, { name: "out" }), square(0, 0, 2, 2, { name: "poly" }),
    { type: "Feature", properties: { name: "line" }, geometry: { type: "LineString", coordinates: [[-1, 0.5], [3, 0.5]] } },
    { type: "Feature", properties: { name: "multi" }, geometry: { type: "MultiPoint", coordinates: [[0.2, 0.2], [9, 9]] } });
  const out = parse((await run("vector.clip-to-bbox", { bbox: [0, 0, 1, 1] }, { data: json(layer) })).bytes);
  const by = Object.fromEntries(out.features.map((f) => [f.properties.name, f.geometry]));
  assert.deepEqual(Object.keys(by).sort(), ["in", "line", "multi", "poly"]);
  assert.deepEqual(by.in.coordinates, [0.5, 0.5]);
  assert.deepEqual(by.multi.coordinates, [[0.2, 0.2]]);
  assert.deepEqual(by.line.coordinates, [[0, 0.5], [1, 0.5]]);
  const xs = by.poly.coordinates[0].map((c) => c[0]), ys = by.poly.coordinates[0].map((c) => c[1]);
  assert.deepEqual([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], [0, 0, 1, 1]);

  const none = await run("vector.clip-to-bbox", { bbox: [20, 20, 21, 21] }, { data: json(layer) });
  assert.equal(none.summary.features, 0);
  assert.match(none.summary.note, /Nothing in the layer is inside the box. The layer covers lon -1 to 9, lat 0 to 9/);
  await assert.rejects(run("vector.clip-to-bbox", { bbox: [1, 1, 0, 0] }, { data: json(layer) }), /minLon,minLat,maxLon,maxLat/);
});

test("vector.clip-to-bbox takes its lon/lat box to a projected layer", async () => {
  // The outlet in UTM metres, and a point 5 km east of it; a box of 0.01 degrees around the outlet.
  const layer = { ...fc(point(...OUTLET_UTM, { name: "outlet" }), point(OUTLET_UTM[0] + 5000, OUTLET_UTM[1], { name: "east" })), crs: UTM15 };
  const [lon, lat] = OUTLET_LONLAT;
  const res = await run("vector.clip-to-bbox", { bbox: [lon - 0.005, lat - 0.005, lon + 0.005, lat + 0.005] }, { data: json(layer) });
  const out = parse(res.bytes);
  assert.deepEqual(out.features.map((f) => f.properties.name), ["outlet"]);
  const [x, y] = out.features[0].geometry.coordinates;
  assert.ok(Math.abs(x - OUTLET_UTM[0]) < 0.01 && Math.abs(y - OUTLET_UTM[1]) < 0.01, `still in UTM metres: ${x}, ${y}`);
  assert.deepEqual(out.crs, UTM15);
});

const ODD = [
  { site: "A", "flow rate": 10, "00060": 5, month: 1 },
  { site: "A", "flow rate": 30, "00060": 6, month: 2 },
  { site: "B", "flow rate": 5, "00060": 7, month: 1 },
];

test("table ops take columns named with a space or a leading digit", async () => {
  const data = json(ODD);
  const derived = parse((await run("table.derive", { newCol: "x", left: "flow rate", op: "+", right: "00060" }, { data })).bytes);
  assert.deepEqual(derived.map((r) => r.x), [15, 36, 12]);
  const grouped = parse((await run("table.groupby-aggregate", { groupBy: ["site"], aggregates: { "mean flow": { fn: "mean", col: "flow rate" }, n: { fn: "count" } } }, { data })).bytes);
  assert.deepEqual(grouped, [{ site: "A", "mean flow": 20, n: 2 }, { site: "B", "mean flow": 5, n: 1 }]);
  const wide = parse((await run("table.pivot", { on: "month", value: "flow rate", groupBy: ["site"] }, { data })).bytes);
  assert.deepEqual(wide.find((r) => r.site === "A"), { site: "A", 1: 10, 2: 30 });
  const sorted = parse((await run("table.sort", { by: ["flow rate"], desc: true }, { data })).bytes);
  assert.deepEqual(sorted.map((r) => r["flow rate"]), [30, 10, 5]);
  // A name is data, not code: one that would end the expression is only a column that isn't there.
  await assert.rejects(run("table.derive", { newCol: "x", left: 'flow rate"] ; process.exit(1) //', op: "*", right: 2 }, { data }), /no column/);
});

test("table ops refuse a column that isn't there by name, whichever op", async () => {
  const data = json(ODD);
  for (const [id, params] of [
    ["table.derive", { newCol: "x", left: "flow", op: "*", right: 2 }],
    ["table.groupby-aggregate", { groupBy: ["station"], aggregates: { n: { fn: "count" } } }],
    ["table.groupby-aggregate", { groupBy: ["site"], aggregates: { m: { fn: "mean", col: "flow" } } }],
    ["table.pivot", { on: "year", value: "flow rate" }],
    ["table.sort", { by: ["flow"] }],
    ["table.select", { columns: ["flow"] }],
    ["table.rename", { map: { flow: "q" } }],
    ["table.unpivot", { columns: ["flow"] }],
    ["table.dedupe", { keys: ["station"] }],
  ]) {
    await assert.rejects(run(id, params, { data }), /no column '(flow|station|year)'. It has: site, flow rate, 00060, month/, id);
  }
  await assert.rejects(run("table.groupby-aggregate", { groupBy: ["site"], aggregates: { mean: "flow rate" } }, { data }), /must be \{ fn, col \}/);
  await assert.rejects(run("table.groupby-aggregate", { groupBy: ["site"], aggregates: { m: { fn: "mean" } } }, { data }), /needs the column/);
});

test("table.derive leaves a cell empty where it has no number, and aggregates skip empty cells", async () => {
  const rows = [{ site: "A", q: 10 }, { site: "A", q: null }, { site: "A", q: 30 }, { site: "B", q: "7" }, { site: "B" }];
  const derived = parse((await run("table.derive", { newCol: "half", left: "q", op: "/", right: 2 }, { data: json(rows) })).bytes);
  assert.deepEqual(derived.map((r) => r.half), [5, null, 15, 3.5, null], "an empty cell is not 0");
  const byZero = parse((await run("table.derive", { newCol: "x", left: "q", op: "/", right: 0 }, { data: json(rows.slice(0, 1)) })).bytes);
  assert.equal(byZero[0].x, null);
  const none = await run("table.derive", { newCol: "x", left: "site", op: "*", right: 2 }, { data: json(rows) });
  assert.match(none.summary.note, /No row has a number in both operands/);

  const stats = parse((await run("table.groupby-aggregate", { groupBy: ["site"], aggregates: { mean: { fn: "mean", col: "q" }, n: { fn: "count" } } }, { data: json(rows.slice(0, 3)) })).bytes);
  assert.deepEqual(stats, [{ site: "A", mean: 20, n: 3 }]);
  // The sample standard deviation of 1, 2, 3, 4 is sqrt(5/3).
  const sd = parse((await run("table.groupby-aggregate", { groupBy: ["g"], aggregates: { sd: { fn: "stdev", col: "v" } } }, { data: json([1, 2, 3, 4].map((v) => ({ g: 1, v }))) })).bytes);
  assert.ok(Math.abs(sd[0].sd - Math.sqrt(5 / 3)) < 1e-12, String(sd[0].sd));
});

test("table ops read CSV as stored: numbers as numbers, identifiers and dates as written, empty as empty", async () => {
  const csv = Buffer.from("site_no,date,flow rate\n05454500,2020-01-01,10\n05454500,2020-01-02,\n05453520,2020-01-03,7.5\n");
  const res = await run("table.head", { n: 5 }, { data: csv });
  assert.deepEqual(parse(res.bytes), [
    { site_no: "05454500", date: "2020-01-01", "flow rate": 10 },
    { site_no: "05454500", date: "2020-01-02", "flow rate": null },
    { site_no: "05453520", date: "2020-01-03", "flow rate": 7.5 },
  ]);
  assert.deepEqual(res.summary.columns, ["site_no", "date", "flow rate"]);
  const big = parse((await run("table.filter", { column: "flow rate", op: ">", value: 8 }, { data: csv })).bytes);
  assert.deepEqual(big.map((r) => r.date), ["2020-01-01"]);
});

test("a table's columns are all of its rows' columns, not the first row's", async () => {
  const res = await run("table.head", {}, { data: json([{ a: 1 }, { a: 2, b: 3 }]) });
  assert.deepEqual(res.summary.columns, ["a", "b"]);
});

// ---- the ops described last: what each was found doing ----------

test("vector.centroid is a polygon's centre of area, not the mean of its vertices", async () => {
  // A 2x2 square with four extra vertices on its left edge: the vertex mean is (0.5, 0.91).
  const dense = { type: "Feature", properties: { name: "basin" }, geometry: { type: "Polygon", coordinates: [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 1.5], [0, 1], [0, 0.5], [0, 0.25], [0, 0]]] } };
  const out = parse((await run("vector.centroid", {}, { data: json(fc(dense)) })).bytes);
  const [x, y] = out.features[0].geometry.coordinates;
  assert.ok(Math.abs(x - 1) < 1e-9 && Math.abs(y - 1) < 1e-9, `${x}, ${y}`);
  assert.deepEqual(out.features[0].properties, { name: "basin" });
  const line = { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [[0, 0], [2, 0], [4, 6]] } };
  assert.deepEqual(parse((await run("vector.centroid", {}, { data: json(fc(line)) })).bytes).features[0].geometry.coordinates, [2, 2]);
});

test("vector.dissolve merges what touches, takes multipolygons, and groups by a property", async () => {
  const parts = fc(square(0, 0, 2, 2, { basin: "a" }), square(1, 1, 3, 3, { basin: "a" }), square(10, 10, 11, 11, { basin: "b" }));
  const all = parse((await run("vector.dissolve", {}, { data: json(parts) })).bytes);
  assert.equal(all.features.length, 2, "the two that overlap become one; the far one stays");
  const by = parse((await run("vector.dissolve", { propertyName: "basin" }, { data: json(parts) })).bytes);
  assert.deepEqual(by.features.map((f) => f.properties.basin).sort(), ["a", "b"]);
  const multi = { type: "Feature", properties: {}, geometry: { type: "MultiPolygon", coordinates: [square(0, 0, 2, 2).geometry.coordinates, square(1, 1, 3, 3).geometry.coordinates] } };
  assert.equal(parse((await run("vector.dissolve", {}, { data: json(fc(multi)) })).bytes).features.length, 1);
  await assert.rejects(run("vector.dissolve", { propertyName: "name" }, { data: json(parts) }), /no property 'name'. It has: basin/);
});

test("vector.clip-to-polygon cuts lines at the boundary and keeps only the points inside", async () => {
  const layer = fc(
    { type: "Feature", properties: { name: "river" }, geometry: { type: "LineString", coordinates: [[-1, 0.5], [3, 0.5]] } },
    { type: "Feature", properties: { name: "outside" }, geometry: { type: "LineString", coordinates: [[5, 5], [6, 6]] } },
    point(0.5, 0.5, { name: "in" }), point(5, 5, { name: "out" }),
    { type: "Feature", properties: { name: "multi" }, geometry: { type: "MultiPoint", coordinates: [[0.2, 0.2], [9, 9]] } });
  const out = parse((await run("vector.clip-to-polygon", {}, { data: json(layer), other: json(fc(square(0, 0, 1, 1))) })).bytes);
  const by = Object.fromEntries(out.features.map((f) => [f.properties.name, f.geometry.coordinates]));
  assert.deepEqual(Object.keys(by).sort(), ["in", "multi", "river"]);
  assert.deepEqual(by.river, [[0, 0.5], [1, 0.5]], "the river is cut to the part inside");
  assert.deepEqual(by.multi, [[0.2, 0.2]]);
  const none = await run("vector.clip-to-polygon", {}, { data: json(fc(point(5, 5))), other: json(fc(square(0, 0, 1, 1))) });
  assert.match(none.summary.note, /Nothing in the layer is inside the polygon/);
});

test("vector.simplify drops the vertices within the tolerance", async () => {
  const zigzag = { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [[0, 0], [1, 0.1], [2, 0], [3, 0.1], [4, 0]] } };
  const coords = async (tolerance) => parse((await run("vector.simplify", { tolerance }, { data: json(fc(zigzag)) })).bytes).features[0].geometry.coordinates;
  assert.deepEqual(await coords(0.5), [[0, 0], [4, 0]]);
  assert.equal((await coords(0.01)).length, 5);
  await assert.rejects(run("vector.simplify", { tolerance: -1 }, { data: json(fc(zigzag)) }), /tolerance must be a number of 0 or more/);
});

test("table.head takes a whole number of rows; table.sort puts empty cells last either way", async () => {
  const rows = [{ site: "A", q: 3 }, { site: "B", q: 1 }, { site: "C", q: null }, { site: "D", q: 2 }, { site: "E", q: 1 }];
  const data = json(rows);
  assert.equal(parse((await run("table.head", {}, { data })).bytes).length, 5);
  assert.deepEqual(parse((await run("table.head", { n: 2 }, { data })).bytes).map((r) => r.site), ["A", "B"]);
  await assert.rejects(run("table.head", { n: -2 }, { data }), /whole number of rows, 1 or more/);
  await assert.rejects(run("table.head", { n: 2.5 }, { data }), /whole number of rows/);

  const order = async (params) => parse((await run("table.sort", params, { data })).bytes).map((r) => r.site).join("");
  assert.equal(await order({ by: ["q"] }), "BEDAC", "ascending: ties in their own order, the empty cell last");
  assert.equal(await order({ by: ["q"], desc: true }), "ADBEC", "descending: the empty cell still last");
  assert.equal(await order({ by: ["q", "site"], desc: true }), "ADEBC", "the second column breaks the tie");
  const mixed = parse((await run("table.sort", { by: ["v"] }, { data: json([{ v: "b" }, { v: 10 }, { v: "a" }, { v: 9 }]) })).bytes);
  assert.deepEqual(mixed.map((r) => r.v), [9, 10, "a", "b"]);
});

test("table.rename refuses a name that would replace another column; select, dedupe and unpivot do as described", async () => {
  const rows = [{ site: "A", q: 3, n: 1 }, { site: "A", q: 3, n: 2 }, { site: "B", q: 5, n: 3 }];
  const data = json(rows);
  await assert.rejects(run("table.rename", { map: { q: "site" } }, { data }), /two columns the name 'site'/);
  assert.deepEqual(parse((await run("table.rename", { map: { q: "site", site: "q" } }, { data: json(rows.slice(0, 1)) })).bytes), [{ q: "A", site: 3, n: 1 }]);
  assert.deepEqual(parse((await run("table.select", { columns: ["q", "site"] }, { data })).bytes)[0], { q: 3, site: "A" });
  assert.deepEqual(parse((await run("table.dedupe", { keys: ["site"] }, { data })).bytes).map((r) => r.n), [1, 3]);
  assert.equal(parse((await run("table.dedupe", {}, { data })).bytes).length, 3);
  assert.deepEqual(parse((await run("table.unpivot", { columns: ["q", "n"] }, { data: json(rows.slice(0, 1)) })).bytes), [{ site: "A", key: "q", value: 3 }, { site: "A", key: "n", value: 1 }]);
});

test("renamed clip ops still answer to their former ids, and /ops lists only the new ones", async () => {
  const { opIds, canonicalId } = await import("../src/ops/index.mjs");
  for (const [old, now] of [["raster.clip", "raster.clipToPixelWindow"], ["raster.clipGeo", "raster.clipToPolygon"], ["vector.bbox-clip", "vector.clip-to-bbox"], ["vector.clip", "vector.clip-to-polygon"]]) {
    assert.equal(canonicalId(old), now);
    assert.equal(getOp(old), getOp(now));
    assert.ok(opIds().includes(now) && !opIds().includes(old), `${now} listed, ${old} not`);
  }
});

// The rubric's S1 findings, each a call that ran and gave a wrong answer.

test("vector.centroid of a MultiPolygon is the centre of its area, holes left out", async () => {
  // Squares of area 4 and 1: the convex hull's centre was (4.86, 0.83).
  const multi = { type: "Feature", properties: { id: 1 }, geometry: { type: "MultiPolygon", coordinates: [square(0, 0, 2, 2).geometry.coordinates, square(10, 0, 11, 1).geometry.coordinates] } };
  const [c] = parse((await run("vector.centroid", {}, { data: json(fc(multi)) })).bytes).features;
  c.geometry.coordinates.forEach((v, i) => assert.ok(Math.abs(v - [2.9, 0.9][i]) < 1e-9, `${v}`));
  assert.deepEqual(c.properties, { id: 1 });
  // A 4 x 4 square with a 1 x 2 hole right of centre: the centre moves left, to
  // (16 * 2 - 2 * 2.5) / 14 = 27/14; y stays 2. (turf read the outer ring only: x = 2.)
  const holed = { type: "Polygon", coordinates: [square(0, 0, 4, 4).geometry.coordinates[0], square(2, 1, 3, 3).geometry.coordinates[0].slice().reverse()] };
  const [h] = parse((await run("vector.centroid", {}, { data: json(fc({ type: "Feature", properties: {}, geometry: holed })) })).bytes).features;
  h.geometry.coordinates.forEach((v, i) => assert.ok(Math.abs(v - [27 / 14, 2][i]) < 1e-9, `${v}`));
  // Projected coordinates in the millions keep their digits.
  const far = { type: "Feature", properties: {}, geometry: { type: "MultiPolygon", coordinates: [square(620000, 4614000, 620002, 4614002).geometry.coordinates, square(620010, 4614000, 620011, 4614001).geometry.coordinates] } };
  const [f] = parse((await run("vector.centroid", {}, { data: json(fc(far)) })).bytes).features;
  f.geometry.coordinates.forEach((v, i) => assert.ok(Math.abs(v - [620002.9, 4614000.9][i]) < 1e-6, `${v}`));
});

test("numbers held as text compare and sort as numbers, and a date against a time by its day", async () => {
  const rows = [{ id: "a", area: "999", t: "2024-06-30T05:00Z" }, { id: "b", area: "1000", t: "2024-07-01T00:00Z" }, { id: "c", area: "20.5", t: "2024-06-29" }, { id: "d", area: "", t: "2024-06-30T23:00-05:00" }];
  const data = json(rows);
  const ids = async (id, params) => parse((await run(id, params, { data })).bytes).map((r) => r.id);
  // Before: '999' > '950' as text kept 'a' only, and '1000' < '950'.
  assert.deepEqual(await ids("table.filter", { column: "area", op: ">", value: "950" }), ["a", "b"]);
  assert.deepEqual(await ids("table.sort", { by: "area" }), ["c", "a", "b", "d"]);
  assert.deepEqual(await ids("table.sort", { by: "area", desc: true }), ["b", "a", "c", "d"]);
  // Before: '2024-06-30T05:00Z' <= '2024-06-30' was false as text.
  assert.deepEqual(await ids("table.filter", { column: "t", op: "<=", value: "2024-06-30" }), ["a", "c", "d"]);
  assert.deepEqual(await ids("table.filter", { column: "t", op: "==", value: "2024-06-30" }), ["a", "d"]);
  assert.deepEqual(await ids("table.filter", { column: "t", op: "<", value: "2024-06-30" }), ["c"]);
  // Two times compare as instants: 23:00-05:00 on the 30th is 04:00Z on 1 July.
  assert.deepEqual(await ids("table.filter", { column: "t", op: ">", value: "2024-07-01T03:00Z" }), ["d"]);
  assert.deepEqual(await ids("table.sort", { by: "t" }), ["c", "a", "b", "d"]);
  // The same comparison on features.
  const features = json(fc(...rows.map((r, i) => point(i, i, r))));
  const kept = parse((await run("vector.attribute-filter", { column: "area", op: ">", value: "950" }, { data: features })).bytes);
  assert.deepEqual(kept.features.map((f) => f.properties.id), ["a", "b"]);
  // Text that isn't a number still compares as text; an identifier past 15 digits too.
  assert.deepEqual(await ids("table.filter", { column: "id", op: ">", value: "b" }), ["c", "d"]);
  const long = json([{ k: "12345678901234567" }, { k: "12345678901234568" }]);
  assert.equal(parse((await run("table.filter", { column: "k", op: "==", value: "12345678901234567" }, { data: long })).bytes).length, 1);
});

test("table.groupby-aggregate count with a column counts only cells that hold something; numbers as text are numbers", async () => {
  const data = json([{ g: "x", q: 1 }, { g: "x", q: null }, { g: "x", q: "" }, { g: "x", q: "4" }, { g: "x", q: "n/a" }, { g: "y" }]);
  const res = await run("table.groupby-aggregate", { groupBy: "g", aggregates: { rows: { fn: "count" }, filled: { fn: "count", col: "q" }, total: { fn: "sum", col: "q" }, mean: { fn: "mean", col: "q" } } }, { data });
  // Before: filled was 5 for x (every row, '' and 'n/a' included), and total NaN.
  const [x, y] = parse(res.bytes);
  assert.deepEqual(x, { g: "x", rows: 5, filled: 3, total: 5, mean: 2.5 });
  assert.deepEqual([y.rows, y.filled], [1, 0]);
  assert.match(res.summary.note, /1 cell\(s\) of 'q' hold text that isn't a number and were left out/);
});

test("table.pivot reads numbers held as text, and says when cells combine several rows", async () => {
  const data = json([{ site: "A", v: "3" }, { site: "A", v: 4 }, { site: "B", v: 1 }, { site: "B", v: "x" }]);
  const res = await run("table.pivot", { on: "site", value: "v" }, { data });
  assert.deepEqual(parse(res.bytes), [{ A: 7, B: 1 }]);
  assert.match(res.summary.note, /1 cell\(s\) of 'v' hold text that isn't a number/);
  assert.match(res.summary.note, /2 cell\(s\) combine several rows, by sum \(the default\); give groupBy/);
  const one = await run("table.pivot", { on: "site", value: "v", groupBy: "d" }, { data: json([{ d: 1, site: "A", v: 1 }, { d: 1, site: "B", v: 2 }]) });
  assert.equal(one.summary.note, undefined);
});

test("table.join matches keys by value: 5454500 meets '05454500', a date meets its midnight", async () => {
  const gauges = json([{ site: 5454500, name: "Iowa City" }, { site: 5453520, name: "Coralville" }]);
  const flows = json([{ site: "05454500", q: 10 }, { site: "05453520", q: 20 }]);
  const res = await run("table.join", { on: "site" }, { data: gauges, other: flows });
  assert.deepEqual(parse(res.bytes), [{ site: 5454500, name: "Iowa City", q: 10 }, { site: 5453520, name: "Coralville", q: 20 }]);
  assert.match(res.summary.note, /2 key\(s\) of the second table are written differently .* "05454500" to 5454500/);
  const daily = json([{ time: "2024-06-01", p: 5 }, { time: "2024-06-02", p: 0 }]);
  const hourly = json([{ t: "2024-06-01T00:00Z", q: 1 }, { t: "2024-06-01T01:00:00Z", q: 2 }, { t: "2024-06-02T00:00:00+00:00", q: 3 }]);
  const byTime = parse((await run("table.join", { on: [["time"], ["t"]] }, { data: daily, other: hourly })).bytes);
  assert.deepEqual(byTime.map((r) => [r.time, r.q]), [["2024-06-01", 1], ["2024-06-02", 3]]);
  // Nothing in common: the note shows what each side holds.
  const none = await run("table.join", { on: "site" }, { data: gauges, other: json([{ site: "IA-1", q: 1 }]) });
  assert.match(none.summary.note, /No key matched\. The first table's keys hold values like site: 5454500, 5453520; the second's site: "IA-1"/);
});

test("vector.spatial-join keeps the first layer's value of a property both have, and gives the second's as <name>_2", async () => {
  const gauges = json(fc(point(0.5, 0.5, { name: "USGS 05454500" })));
  const basin = json(fc(square(0, 0, 1, 1, { name: "Iowa River", area: 3271 })));
  const res = await run("vector.spatial-join", {}, { data: gauges, other: basin });
  assert.deepEqual(parse(res.bytes).features[0].properties, { name: "USGS 05454500", name_2: "Iowa River", area: 3271, _matched: 1 });
  assert.match(res.summary.note, /Both layers have 'name': the first layer's value is kept, the second's is in 'name_2'/);
});

test("vector.reproject refuses a fromCrs that differs from the CRS the layer carries", async () => {
  const utm = json({ ...fc(point(620315, 4614385)), crs: UTM15 });
  await assert.rejects(run("vector.reproject", { toCrs: "EPSG:4326", fromCrs: "EPSG:3857" }, { data: utm }), /this layer says it is in EPSG:26915, and input-crs is EPSG:3857\. Leave input-crs out/);
  // output-crs and input-crs are GDAL's names; toCrs and fromCrs give the same layer.
  const bare = json(fc(point(620315, 4614385)));
  const named = await run("vector.reproject", { "output-crs": "EPSG:4326", "input-crs": "EPSG:26915" }, { data: bare });
  const former = await run("vector.reproject", { toCrs: "EPSG:4326", fromCrs: "EPSG:26915" }, { data: bare });
  assert.deepEqual(parse(named.bytes), parse(former.bytes));
  await assert.rejects(run("vector.reproject", {}, { data: bare }), /requires params\['output-crs'\]/);
  // The same CRS given again, or a fromCrs for a layer that carries none, are fine.
  for (const data of [utm, json(fc(point(620315, 4614385)))]) {
    const out = parse((await run("vector.reproject", { toCrs: "EPSG:4326", fromCrs: "EPSG:26915" }, { data })).bytes);
    out.features[0].geometry.coordinates.forEach((v, i) => assert.ok(Math.abs(v - OUTLET_LONLAT[i]) < 1e-5, `${v}`));
  }
});

test("vector.dissolve keeps its property's value as written, and a group without one gets none", async () => {
  // turf groups by the value as text: a basin id 3 came back "3", and polygons without it as "undefined".
  const data = json(fc(square(0, 0, 1, 1, { basin: 3 }), square(1, 0, 2, 1, { basin: 3 }), square(5, 5, 6, 6, {})));
  const out = parse((await run("vector.dissolve", { column: "basin" }, { data })).bytes);
  assert.deepEqual(out.features.map((f) => f.properties), [{ basin: 3 }, {}]);
  // propertyName, its former name, still works.
  assert.equal(parse((await run("vector.dissolve", { propertyName: "basin" }, { data })).bytes).features.length, 2);
});

test("vector.dissolve says which properties the merged polygons don't carry, and merges all the same", async () => {
  const data = json(fc(
    square(0, 0, 1, 1, { basin: 3, name: "upper", areaKm2: 12, huc12: "0708", states: "IA", gauge: "05454000" }),
    square(1, 0, 2, 1, { basin: 3, name: "lower", areaKm2: 9 }),
    square(5, 5, 6, 6, { basin: 4, name: "far" }),
  ));
  // Grouped: the column is kept, and the reply names the first three of the others and counts the rest.
  const by = await run("vector.dissolve", { column: "basin" }, { data });
  assert.deepEqual(parse(by.bytes).features.map((f) => f.properties), [{ basin: 3 }, { basin: 4 }]);
  assert.equal(by.summary.note, "name, areaKm2, huc12 (and 2 more) were not aggregated: the merged polygons keep only 'basin'.");
  // Not grouped: none is kept, the column among them.
  const all = await run("vector.dissolve", {}, { data });
  assert.equal(parse(all.bytes).features.length, 2);
  assert.equal(all.summary.note, "basin, name, areaKm2 (and 3 more) were not aggregated: the merged polygons keep no properties.");
  // One property left out, and none: no "more", and no note.
  const one = await run("vector.dissolve", { column: "basin" }, { data: json(fc(square(0, 0, 1, 1, { basin: 3, name: "a" }), square(1, 0, 2, 1, { basin: 3 }))) });
  assert.equal(one.summary.note, "name was not aggregated: the merged polygons keep only 'basin'.");
  assert.equal((await run("vector.dissolve", { column: "basin" }, { data: json(fc(square(0, 0, 1, 1, { basin: 3 }), square(1, 0, 2, 1, { basin: 3 }))) })).summary.note, undefined);
  assert.equal((await run("vector.dissolve", {}, { data: json(fc(square(0, 0, 1, 1), square(1, 0, 2, 1))) })).summary.note, undefined);
});

// The third rubric run's findings, each a call that ran and gave a wrong answer.

test("text that is no number, in a column of numbers, matches only '!=' against a number, and sorts last either way", async () => {
  // USGS writes 'Ice' or 'Eqp' where a flow is missing: '>= 100' kept them, and sorted descending they came first.
  const data = json([{ id: "a", flow: "Ice" }, { id: "b", flow: 50 }, { id: "c", flow: 150 }, { id: "d", flow: "Eqp" }]);
  const ids = (bytes) => parse(bytes).map((r) => r.id);
  const kept = await run("table.filter", { column: "flow", op: ">=", value: 100 }, { data });
  assert.deepEqual(ids(kept.bytes), ["c"]);
  assert.match(kept.summary.note, /2 cell\(s\) of 'flow' hold text that isn't a number \("Ice", "Eqp"\); compared with a number they match only '!='/);
  assert.deepEqual(ids((await run("table.filter", { column: "flow", op: "!=", value: 50 }, { data })).bytes), ["a", "c", "d"]);
  assert.deepEqual(ids((await run("table.sort", { by: ["flow"], desc: true }, { data })).bytes), ["c", "b", "a", "d"]);
  assert.deepEqual(ids((await run("table.sort", { by: ["flow"] }, { data })).bytes), ["b", "c", "d", "a"]);
  // A column of text sorts by letters either way.
  assert.deepEqual(ids((await run("table.sort", { by: ["id"], desc: true }, { data })).bytes), ["d", "c", "b", "a"]);
  const features = json(fc(point(0, 0, { flow: "Ice" }), point(1, 1, { flow: 150 })));
  const f = await run("vector.attribute-filter", { column: "flow", op: ">", value: 100 }, { data: features });
  assert.equal(parse(f.bytes).features.length, 1);
  assert.match(f.summary.note, /1 cell\(s\) of 'flow' hold text/);
});

test("table.join on a list of key names joins on all of them; [leftKeys, rightKeys] still pairs them", async () => {
  // ["site", "date"] ran as left site against right date: no p, and no note.
  const data = json([{ site: "1", date: "d1", q: 1 }, { site: "1", date: "d2", q: 2 }]);
  const other = json([{ site: "1", date: "d1", p: 9 }]);
  assert.deepEqual(parse((await run("table.join", { on: ["site", "date"], how: "left" }, { data, other })).bytes), [{ site: "1", date: "d1", q: 1, p: 9 }, { site: "1", date: "d2", q: 2, p: undefined }].map((r) => JSON.parse(JSON.stringify(r))));
  assert.deepEqual(parse((await run("table.join", { on: ["site"] }, { data, other })).bytes).length, 2);
  const renamed = json([{ station: "1", day: "d1", p: 9 }]);
  assert.deepEqual(parse((await run("table.join", { on: [["site", "date"], ["station", "day"]] }, { data, other: renamed })).bytes).map((r) => r.p), [9]);
});

test("table ops refuse a call that would overwrite a column: an aggregate named like a group, unpivot over key or value, a rename to a non-name", async () => {
  const data = json([{ s: "A", v: 1, key: "K", value: 9 }]);
  await assert.rejects(run("table.groupby-aggregate", { groupBy: ["s"], aggregates: { s: { fn: "mean", col: "v" } } }, { data }), /aggregate 's' has the name of a groupBy column/);
  await assert.rejects(run("table.unpivot", { columns: ["s", "v"] }, { data }), /already has 'key' and 'value', which would be replaced: table.rename it first/);
  assert.equal(parse((await run("table.unpivot", { columns: ["v", "value"] }, { data: json([{ s: "A", v: 1, value: 9 }]) })).bytes).length, 2);
  await assert.rejects(run("table.rename", { map: { s: 5 } }, { data }), /new name for 's' must be text/);
});

test("vector.spatial-join tests a multi-part feature part by part where turf refuses the pair", async () => {
  // A MultiLineString within a polygon threw in turf, and the feature came out unmatched.
  const lines = json(fc({ type: "Feature", properties: { name: "creek" }, geometry: { type: "MultiLineString", coordinates: [[[1, 1], [2, 2]], [[3, 3], [4, 4]]] } }));
  const basin = json(fc(square(0, 0, 10, 10, { basin: "X" })));
  const res = await run("vector.spatial-join", { predicate: "within" }, { data: lines, other: basin });
  assert.deepEqual(parse(res.bytes).features.map((f) => [f.properties.basin, f.properties._matched]), [["X", 1]]);
  // Half outside: not within.
  const half = json(fc({ type: "Feature", properties: {}, geometry: { type: "MultiLineString", coordinates: [[[1, 1], [2, 2]], [[13, 13], [14, 14]]] } }));
  assert.equal(parse((await run("vector.spatial-join", { predicate: "within" }, { data: half, other: basin })).bytes).features[0].properties._matched, 0);
  // The polygon contains the lines.
  const contains = await run("vector.spatial-join", { predicate: "contains" }, { data: basin, other: lines });
  assert.equal(parse(contains.bytes).features[0].properties._matched, 1);
});

test("vector.clip-to-bbox cuts a projected polygon layer, and a layer read as lon/lat that can't be is refused", async () => {
  // turf's bboxClip closes the ring with the first vertex itself, which was converted back twice: "Error transforming point".
  const ring = [[622000, 4616000], [620000, 4616000], [620000, 4614000], [622000, 4614000], [622000, 4616000]];
  const utm = json({ ...fc({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ring] } }), crs: UTM15 });
  const res = await run("vector.clip-to-bbox", { bbox: [-91.57, 41.658, -91.546, 41.6775] }, { data: utm });
  const g = parse(res.bytes).features[0].geometry.coordinates[0];
  assert.ok(g.every(([x, y]) => x > 600000 && y > 4600000), JSON.stringify(g));
  const unnamed = json(fc({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ring] } }));
  await assert.rejects(run("vector.clip-to-bbox", { bbox: [-92, 41, -91, 42] }, { data: unnamed }), /clip-to-bbox: this layer's coordinates \(622000, 4616000\) are not longitude and latitude/);
  await assert.rejects(run("vector.buffer", { radius: 1 }, { data: unnamed }), /buffer: this layer's coordinates .* are not longitude and latitude/);
});

test("vector.reproject to OGC:CRS84 gives a lon/lat layer the next op reads", async () => {
  // crsName wrote "EPSG:CRS84", which the next op refused as an unknown CRS.
  const utm = json({ ...fc(point(OUTLET_UTM[0], OUTLET_UTM[1])), crs: UTM15 });
  const res = await run("vector.reproject", { toCrs: "OGC:CRS84" }, { data: utm });
  assert.equal(res.descriptor.crs, "EPSG:4326");
  assert.equal(parse(res.bytes).crs, undefined);
  await run("vector.buffer", { radius: 1 }, { data: res.bytes });
});
