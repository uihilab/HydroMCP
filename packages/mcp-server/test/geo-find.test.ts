// Finding a geo op, over the op descriptors as the service serves them, with no
// service running: which op an id means, what each op is listed as taking and returning, and
// that every listed op can be found. The search itself is scored in geo-search.test.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { flow, geoIndex, resolveOp, unresolved, searchOps } from "../src/geo/find.ts";
import { listedOps, servedOps, opChanges } from "./geo-ops.ts";

// list_geo_ops lists `ops`; describe_geo_op and run_geo_op resolve an id among all `served`, a
// delisted op among them.
const ops = await listedOps();
const served = await servedOps();
const idOf = (id: string, kind?: string) => {
  const r = resolveOp(served, id, kind);
  return "op" in r ? r.op.id : r;
};

test("an id means its op: as written, as it was once called, and in any letter case", () => {
  assert.equal(idOf("raster.watershed"), "raster.watershed");
  assert.equal(idOf("raster.clipGeo"), "raster.clipToPolygon");
  assert.equal(idOf("Raster.Slope"), "raster.slope");
  assert.equal(idOf("  vector.buffer "), "vector.buffer");
  // Raster ids are camelCase, the others kebab-case: either spelling is the id (the rubric's G6).
  assert.equal(idOf("raster.clip-to-polygon"), "raster.clipToPolygon");
  assert.equal(idOf("vector.clipToPolygon"), "vector.clip-to-polygon");
  assert.equal(idOf("table.groupby_aggregate"), "table.groupby-aggregate");
  assert.equal(idOf("zonal-stats", "raster"), "raster.zonalStats");
});

test("a param given under another of its names is put under the op's own before the check", async () => {
  const { canonicalParams } = await import("../src/tools/geo.ts");
  const op = served.find((o) => o.id === "raster.reproject")!;
  // The op's own names are GDAL's; the ones it had before are put under them.
  assert.deepEqual(canonicalParams(op, { toCrs: "EPSG:3857", resampling: "bilinear" }), { "output-crs": "EPSG:3857", resampling: "bilinear" });
  assert.deepEqual(canonicalParams(op, { dstCrs: "EPSG:3857" }), { "output-crs": "EPSG:3857" });
  // Both given: left as they are, and the check refuses the other name.
  assert.deepEqual(canonicalParams(op, { toCrs: "EPSG:3857", "output-crs": "EPSG:4326" }), { toCrs: "EPSG:3857", "output-crs": "EPSG:4326" });
  for (const [id, alias, name] of [
    ["vector.reproject", "toCrs", "output-crs"], ["vector.reproject", "fromCrs", "input-crs"], ["vector.reproject", "srcCrs", "input-crs"], ["vector.buffer", "radius", "distance"],
    ["raster.reproject", "outputType", "output-data-type"], ["table.to-vector", "crs", "output-crs"],
    ["raster.aggregateGrid", "reduce", "fn"], ["vector.dissolve", "propertyName", "column"], ["raster.extractGrid", "time", "t1"],
  ]) {
    assert.deepEqual(Object.keys(canonicalParams(served.find((o) => o.id === id)!, { [alias]: 1 })), [name], `${id}: ${alias} → ${name}`);
  }
});

test("width and height are put together as GDAL's size, and a value under its former spelling as GDAL's", async () => {
  const { canonicalParams } = await import("../src/tools/geo.ts");
  const op = (id: string) => served.find((o) => o.id === id)!;
  assert.deepEqual(canonicalParams(op("raster.extractGrid"), { variable: "precip", width: 6, height: 4 }), { variable: "precip", size: [6, 4] });
  assert.deepEqual(canonicalParams(op("raster.aggregateGrid"), { width: "6", height: "4" }), { size: [6, 4] }, "numbers written as text");
  // One alone: 0 for the other, which raster.reproject lets follow from the extent.
  assert.deepEqual(canonicalParams(op("raster.reproject"), { width: 42 }), { size: [42, 0] });
  // A size given is what counts; width beside it is left for the check to refuse.
  assert.deepEqual(canonicalParams(op("raster.reproject"), { size: [10, 10], width: 42 }), { size: [10, 10], width: 42 });
  // An op with no size is left alone.
  assert.deepEqual(canonicalParams(op("raster.clipToPixelWindow"), { width: 5 }), { width: 5 });
  assert.deepEqual(canonicalParams(op("raster.reproject"), { resampling: "near", "output-data-type": "Byte" }), { resampling: "nearest", "output-data-type": "UInt8" });
  assert.deepEqual(canonicalParams(op("raster.reproject"), { resampling: "bilinear", outputType: "Float32" }), { resampling: "bilinear", "output-data-type": "Float32" });
});

test("describe_geo_op shows GDAL's names and none of the former ones", () => {
  for (const [id, names, gone] of [
    ["raster.reproject", ["output-crs", "resampling", "size", "bbox", "output-data-type"], ["toCrs", "width", "height", "outputType"]],
    ["vector.reproject", ["output-crs", "input-crs"], ["toCrs", "fromCrs"]],
    ["vector.buffer", ["distance", "units"], ["radius"]],
    ["raster.extractGrid", ["size"], ["width", "height"]],
    ["raster.aggregateGrid", ["size"], ["width", "height"]],
    ["table.to-vector", ["output-crs"], ["crs"]],
  ] as const) {
    const params = served.find((o) => o.id === id)!.params.map((p) => p.name);
    for (const n of names) assert.ok(params.includes(n), `${id} has no ${n}: ${params}`);
    for (const n of gone) assert.ok(!params.includes(n), `${id} still lists ${n}`);
  }
});

test("a number, a list of numbers or an object written as text is converted to the param's type", async () => {
  const { coerceParams, paramsObject } = await import("../src/geo/coerce.ts");
  const op = (id: string) => served.find((o) => o.id === id)!;
  assert.deepEqual(coerceParams(op("raster.bandMath"), { op: "*", operand: "2.5" }), { op: "*", operand: 2.5 });
  assert.deepEqual(coerceParams(op("raster.bandMath"), { op: "clamp", operand: "0, 100" }), { op: "clamp", operand: [0, 100] });
  assert.deepEqual(coerceParams(op("raster.clipToPixelWindow"), { window: "2,3,6,7" }).window, [2, 3, 6, 7]);
  assert.deepEqual(coerceParams(op("raster.clipToPixelWindow"), { window: "2 3 6 7" }).window, [2, 3, 6, 7]);
  assert.deepEqual(coerceParams(op("raster.extractGrid"), { bbox: "[-92, 41, \"-91\", 42]" }).bbox, [-92, 41, -91, 42]);
  assert.deepEqual(coerceParams(op("raster.extractGrid"), { bbox: ["-92", "41", "-91", "42"] }).bbox, [-92, 41, -91, 42]);
  assert.deepEqual(coerceParams(op("raster.watershed"), { pourPoint: '{"x": 10, "y": 20}' }).pourPoint, { x: 10, y: 20 });
  assert.deepEqual(coerceParams(op("table.head"), { n: "5" }), { n: 5 });
  // A guess, or text that isn't a number: left for the check to refuse.
  assert.equal(coerceParams(op("raster.watershed"), { pourPoint: "10,20" }).pourPoint, "10,20");
  assert.equal(coerceParams(op("raster.bandMath"), { operand: "two" }).operand, "two");
  assert.equal(coerceParams(op("raster.extractGrid"), { bbox: "Iowa" }).bbox, "Iowa");
  // Text params are left as text, even when they read as a number.
  assert.equal(coerceParams(op("table.filter"), { column: "q", op: ">", value: "5" }).value, "5");
  // The whole params as JSON text.
  assert.deepEqual(paramsObject('{"op": "*", "operand": 2}'), { op: "*", operand: 2 });
  assert.equal(paramsObject("not json"), "not json");
  assert.equal(paramsObject("[1, 2]"), "[1, 2]");
});

test("a name without its namespace means the one op that has it", () => {
  assert.equal(idOf("watershed"), "raster.watershed");
  assert.equal(idOf("zonalStats"), "raster.zonalStats");
  assert.equal(idOf("groupby-aggregate"), "table.groupby-aggregate");
  assert.equal(idOf("clipGeo"), "raster.clipToPolygon");
});

test("a name two ops share is settled by the kind of the input, and asked about without one", () => {
  assert.deepEqual(idOf("reproject"), { ambiguous: ["raster.reproject", "vector.reproject"] });
  assert.equal(idOf("reproject", "vector"), "vector.reproject");
  assert.equal(idOf("reproject", "raster"), "raster.reproject");
  assert.deepEqual(idOf("reproject", "table"), { ambiguous: ["raster.reproject", "vector.reproject"] });
  assert.equal(unresolved("reproject", { ambiguous: ["raster.reproject", "vector.reproject"] }), "'reproject' is the name of raster.reproject and vector.reproject. Say which.");
});

test("an id that is no op gets the ids it most likely meant", () => {
  const typo = resolveOp(served, "raster.watershd");
  assert.ok("near" in typo && typo.near[0] === "raster.watershed", JSON.stringify(typo));
  const bare = resolveOp(served, "watershd");
  assert.ok("near" in bare && bare.near.includes("raster.watershed"), JSON.stringify(bare));
  const wrongSpace = resolveOp(served, "vector.slope");
  assert.ok("near" in wrongSpace && wrongSpace.near.includes("raster.slope"), JSON.stringify(wrongSpace));
  assert.match(unresolved("raster.watershd", typo as { near: string[] }), /'raster.watershd' is not a geo op. Did you mean 'raster.watershed'.*list_geo_ops finds ops by task/);
  // An internal op is not listed, so it is not an op a caller can name.
  assert.ok("near" in resolveOp(served, "raster.remoteZarrPoint"));
});

test("each op is listed with what it takes and returns", () => {
  const of = (id: string) => flow(served.find((o) => o.id === id)!);
  assert.equal(of("raster.slope"), "raster → raster");
  assert.equal(of("raster.zonalStats"), "raster + vector → inline");
  assert.equal(of("raster.vectorize"), "raster → vector");
  assert.equal(of("gdal.raster.polygonize"), "raster → vector");
  assert.equal(of("gdal.raster.info"), "raster → inline");
  assert.equal(of("raster.render"), "raster → picture");
  assert.equal(of("raster.info"), "raster → inline");
  assert.equal(of("table.join"), "table + table → table");
  assert.equal(of("vector.spatial-join"), "vector + vector → vector");
});

test("every listed op has a group and keywords, and is the first result for its own name", async () => {
  const { ops: ordered, index } = geoIndex(ops);
  // Ours (47, of which 7 are delisted for GDAL's twins) and GDAL's 72, with the ops added as files
  // in the service's ops/added/ and less the ones taken out in ops/removed.mjs.
  const { ours, gdal, removed } = await opChanges();
  const out = Object.keys(removed);
  assert.equal(ordered.length, 40 + ours.filter((o: any) => !o.internal).length - out.filter((id) => !id.startsWith("gdal.")).length + 72 + gdal.length - out.filter((id) => id.startsWith("gdal.")).length, "ops listed: a file in the service's ops/added/ whose group is not one of G in ops/meta.mjs is not listed, and a line in ops/removed.mjs takes one out; check those first");
  assert.ok(!ordered.some((o) => o.delisted));
  assert.deepEqual(ordered.filter((o) => !o.group || !o.keywords?.length).map((o) => o.id), []);
  assert.equal(index.groupOrder.length, 9);
  for (const o of ops) {
    const name = o.id.slice(o.id.indexOf(".") + 1);
    const found = searchOps(ops, name, 40).keyword.map((h) => h.descriptor.id);
    assert.ok(found.includes(o.id), `searching '${name}' finds ${found.join(", ") || "nothing"}, not ${o.id}`);
  }
});

test("a group's name brings its ops", () => {
  const found = searchOps(ops, "terrain", 40);
  const ids = [...found.keyword, ...found.group].map((h) => h.descriptor.id);
  for (const id of ["gdal.raster.slope", "raster.aspect", "gdal.raster.hillshade", "gdal.raster.tri", "gdal.raster.tpi", "gdal.raster.roughness"]) assert.ok(ids.includes(id), `${id} not among ${ids.join(", ")}`);
});

test("a delisted op is out of the listing, still resolves, and its replacement takes its keywords", () => {
  const slope = served.find((o) => o.id === "raster.slope")!;
  assert.equal(slope.delisted?.by, "gdal.raster.slope");
  assert.ok(!ops.some((o) => o.id === "raster.slope"));
  assert.equal(idOf("raster.slope"), "raster.slope");
  const twin = ops.find((o) => o.id === "gdal.raster.polygonize")!;
  for (const k of ["vectorise", "trace the boundary", "basin polygon"]) assert.ok(twin.keywords?.includes(k), `${k} not passed to gdal.raster.polygonize`);
  assert.deepEqual(searchOps(ops, "steepness", 5).keyword.map((h) => h.descriptor.id)[0], "gdal.raster.slope");
  // The terrain algorithms refuse a flow accumulation raster as ours did.
  assert.ok(ops.find((o) => o.id === "gdal.raster.slope")!.consumes?.notFrom?.includes("raster.flowAccumulation"));
});
