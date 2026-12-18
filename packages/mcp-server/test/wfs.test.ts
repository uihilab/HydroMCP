// Offline: the WFS adapter (nhdplus + wbd) builds requests that avoid each failure the
// source test run hit — axis order, bbox+cql_filter, ignored maxFeatures, relabelled
// layers, unbounded size — and says when a page is not the whole result.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { retrieveWfs, buildFilter, checkFilter, parseBbox, LAYERS } from "../src/retrievers/wfs.ts";

const realFetch = globalThis.fetch;
let requested: URL[] = [];

function stub(...bodies: { status?: number; body: string }[]) {
  requested = [];
  let i = 0;
  globalThis.fetch = (async (url: string | URL) => {
    requested.push(new URL(String(url)));
    const b = bodies[Math.min(i++, bodies.length - 1)];
    return new Response(b.body, { status: b.status ?? 200 });
  }) as typeof fetch;
}
const fc = (n: number) => JSON.stringify({ type: "FeatureCollection", features: Array.from({ length: n }, () => ({ type: "Feature", properties: {}, geometry: null })) });
afterEach(() => { globalThis.fetch = realFetch; });

test("the box goes into the CQL as a real-shape INTERSECTS with its CRS; bbox and cql_filter combine", () => {
  const huc8 = LAYERS.wbd.huc08;
  const box = "INTERSECTS(SHAPE, SRID=4326;POLYGON((-93.65 41.5, -93.5 41.5, -93.5 41.6, -93.65 41.6, -93.65 41.5)))";
  assert.equal(buildFilter(huc8, [-93.65, 41.5, -93.5, 41.6], null), box);
  assert.equal(buildFilter(LAYERS.nhdplus.gages, [-96, 40, -90, 44], "state='IA' AND class='Ref'"),
    "INTERSECTS(the_geom, SRID=4326;POLYGON((-96 40, -90 40, -90 44, -96 44, -96 40))) AND (state='IA' AND class='Ref')");
  assert.equal(buildFilter(huc8, null, "huc8='07080209'"), "huc8='07080209'");
});

test("a filter that could escape its parentheses is refused", () => {
  const huc8 = LAYERS.wbd.huc08;
  for (const bad of ["huc8='x') OR (huc8 LIKE '17%'", "huc8='x'))", "(huc8='x'", "name='O''Brien", "huc8='x) OR (1=1"]) {
    assert.throws(() => buildFilter(huc8, [-91.6, 41.6, -91.5, 41.7], bad), /one complete expression/, bad);
  }
  for (const ok of ["name='O''Brien'", "name='a (b)'", "(huc8='1' OR huc8='2') AND areasqkm > 5", "name LIKE '%)%'"]) {
    assert.doesNotThrow(() => checkFilter(ok), ok);
  }
});

test("bbox accepts an array, a plain string, or the bracketed string the catalog example shows", () => {
  const want = [-91.6, 41.6, -91.5, 41.7];
  assert.deepEqual(parseBbox(want), want);
  assert.deepEqual(parseBbox("-91.6,41.6,-91.5,41.7"), want);
  assert.deepEqual(parseBbox("[-91.6, 41.6, -91.5, 41.7]"), want);
  assert.deepEqual(parseBbox("-91.6,41.6,-91.5,41.7,EPSG:4326"), want);
});

test("the request fixes the layer, version, format and limit; caller protocol fields are ignored", async () => {
  stub({ body: fc(3) });
  await retrieveWfs("wbd", "huc06", { bbox: "-93.65,41.5,-93.5,41.6", typeName: "wmadata:wbd12_20201006", version: "1.0.0", maxFeatures: 5 });
  const q = requested[0].searchParams;
  assert.equal(q.get("typeName"), "wmadata:wbd06_20201006");
  assert.equal(q.get("version"), "2.0.0");
  assert.equal(q.get("outputFormat"), "application/json");
  assert.equal(q.get("count"), "200");
  assert.equal(q.get("bbox"), null, "bbox is never sent as its own parameter");
  assert.match(q.get("cql_filter")!, /^INTERSECTS\(SHAPE, SRID=4326;POLYGON/);
});

test("limit, offset and propertyName map to count, startIndex and propertyName", async () => {
  stub({ body: fc(2) });
  await retrieveWfs("nhdplus", "flowlines", { bbox: [-91.6, 41.6, -91.5, 41.7], limit: 10, offset: 20, propertyName: "comid,gnis_name" });
  const q = requested[0].searchParams;
  assert.equal(q.get("count"), "10");
  assert.equal(q.get("startIndex"), "20");
  assert.equal(q.get("propertyName"), "comid,gnis_name");
});

test("an unbounded request is refused before any fetch", async () => {
  stub({ body: fc(0) });
  await assert.rejects(retrieveWfs("wbd", "huc12", {}), /needs params\.bbox or params\.cql_filter/);
  await assert.rejects(retrieveWfs("wbd", "huc12", { bbox: [-91, 42, -92, 41] }), /\[west, south, east, north\]/);
  await assert.rejects(retrieveWfs("wbd", "huc12", { cql_filter: "x=1", limit: 5000 }), /limit must be a whole number from 1 to 2000/);
  assert.deepEqual(requested, []);
});

test("a full page is checked against the total, and the reply says how many match", async () => {
  stub({ body: fc(5) }, { body: '<wfs:FeatureCollection numberMatched="812" numberReturned="0"/>' });
  const res = await retrieveWfs("nhdplus", "gages", { cql_filter: "state='IA'", limit: 5 });
  assert.equal(requested[1].searchParams.get("resultType"), "hits");
  assert.match(res.note!, /features 1-5 of 812 matching\. Pass offset=5/);
  assert.equal(res.matched, 812, "the total travels as data, not only as text");

  stub({ body: fc(3) });
  const partial = await retrieveWfs("nhdplus", "gages", { cql_filter: "state='IA'", limit: 5 });
  assert.equal(partial.note, undefined, "a short page is the whole result");
  assert.equal(requested.length, 1, "no count request when the page is not full");
});

test("server errors carry the server's own message", async () => {
  stub({ status: 400, body: '<ows:ExceptionReport><ows:Exception><ows:ExceptionText>Illegal property name: nope</ows:ExceptionText></ows:Exception></ows:ExceptionReport>' });
  await assert.rejects(retrieveWfs("wbd", "huc08", { cql_filter: "nope=1" }), /HTTP 400: Illegal property name: nope/);
  stub({ status: 403, body: "<html><body>403 Forbidden</body></html>" });
  await assert.rejects(retrieveWfs("nhdplus", "gages", { cql_filter: "state='IA' AND class='Ref'" }), /firewall rejected the request \(403\).*single condition/);
});

test("propertyName without the geometry column stores attributes only, even when the layer sends geometry", async () => {
  const withGeom = JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature", properties: { comid: 1 }, geometry: { type: "LineString", coordinates: [[0, 0], [1, 1]] } }] });
  stub({ body: withGeom });
  const attrs = await retrieveWfs("nhdplus", "flowlines", { bbox: [-91.6, 41.6, -91.5, 41.7], propertyName: "comid" });
  assert.equal((attrs.raw as any).features[0].geometry, null);
  stub({ body: withGeom });
  const geom = await retrieveWfs("nhdplus", "flowlines", { bbox: [-91.6, 41.6, -91.5, 41.7], propertyName: "comid,the_geom" });
  assert.equal((geom.raw as any).features[0].geometry.type, "LineString");
});
