// What run_geo_op warns of before an op runs (geo/ranges.ts, geo/fields.ts): coordinates that
// can't be what they say, and a field the input layer doesn't have. Warnings, not refusals
// (decided 2026-10-15): the client tests found each of these failing in PROJ's or GDAL's words,
// or running on zeros, with nothing said of the cause (test/client-test).

import { test } from "node:test";
import assert from "node:assert/strict";
import { rangeWarnings } from "../src/geo/ranges.ts";
import { fieldWarnings, layerFields, namesFields } from "../src/geo/fields.ts";
import type { OpDescriptor } from "../src/geo/ops-registry.ts";

const op = (params: OpDescriptor["params"]): OpDescriptor => ({ id: "test.op", summary: "", returns: "", params }) as unknown as OpDescriptor;
const watershed = op([{ name: "pourPoint", type: "object", required: true }] as OpDescriptor["params"]);
const reproject = op([{ name: "bbox", type: "[number,number,number,number]", required: false, units: "degrees" }] as OpDescriptor["params"]);
const clip = op([{ name: "bbox", type: "number[]", required: false }, { name: "bbox-crs", type: "string", required: false }] as OpDescriptor["params"]);

test("a latitude past 90 is warned of, and a swap is named", () => {
  assert.deepEqual(rangeWarnings(watershed, { pourPoint: { lon: 41.72917, lat: -91.42739 } }, "EPSG:26915"), [
    "pourPoint: lat -91.42739 is not a latitude (-90 to 90): with lon 41.72917, the two look swapped.",
  ]);
  assert.deepEqual(rangeWarnings(watershed, { pourPoint: { lon: -91.42739, lat: 41.72917 } }, "EPSG:26915"), []);
  assert.deepEqual(rangeWarnings(watershed, { lat: 41.7, lon: 268.5 }, undefined), ["lon 268.5 is not a longitude (-180 to 180): on the 0–360 convention it is -91.5."]);
});

test("a bbox in degrees out of range or order is warned of, saying what it looks like", () => {
  assert.match(rangeWarnings(reproject, { bbox: [630000, 4610000, 640000, 4620000] }, "EPSG:4326")[0], /is not \[minLon, minLat, maxLon, maxLat\] in degrees: its numbers look like meters/);
  assert.match(rangeWarnings(reproject, { bbox: [41.6, -92, 41.8, -91.5] }, "EPSG:4326")[0], /looks lat-first/);
  assert.match(rangeWarnings(reproject, { bbox: [268, 41, 269, 42] }, "EPSG:4326")[0], /look 0–360; subtract 360/);
  assert.match(rangeWarnings(reproject, { bbox: [-91, 41, -92, 42] }, "EPSG:4326")[0], /its west is not below its east/);
  assert.deepEqual(rangeWarnings(reproject, { bbox: [-92, 41, -91, 42] }, "EPSG:4326"), []);
});

test("a lon/lat bbox for a projected raster with no bbox-crs is warned of", () => {
  assert.match(rangeWarnings(clip, { bbox: [-91.45, 41.73, -91.4, 41.77] }, "EPSG:26915")[0], /looks like lon\/lat degrees, and without bbox-crs it is read in the input's CRS \(EPSG:26915\).*"bbox-crs": "EPSG:4326"/);
  assert.deepEqual(rangeWarnings(clip, { bbox: [-91.45, 41.73, -91.4, 41.77], "bbox-crs": "EPSG:4326" }, "EPSG:26915"), []);
  assert.deepEqual(rangeWarnings(clip, { bbox: [-91.45, 41.73, -91.4, 41.77] }, "EPSG:4326"), []);
  // With bbox-crs lon/lat, the box is checked as degrees.
  assert.match(rangeWarnings(clip, { bbox: [41.73, -91.45, 41.77, -91.4], "bbox-crs": "EPSG:4326" }, "EPSG:26915")[0], /lat-first/);
});

test("a field the layer doesn't have is warned of, with the nearest it does", () => {
  const layer = { type: "FeatureCollection", features: [{ type: "Feature", properties: { value: 3, site: "a" }, geometry: null }] };
  const fields = layerFields(layer)!;
  assert.deepEqual([...fields], ["value", "site"]);
  assert.ok(namesFields({ zfield: "valeu" }));
  assert.ok(!namesFields({ resolution: [1, 1] }));
  assert.deepEqual(fieldWarnings({ zfield: "valeu" }, fields), ["zfield 'valeu' is not a field of the input layer; did you mean 'value'? Its fields are value, site."]);
  assert.deepEqual(fieldWarnings({ fields: ["site", "value"] }, fields), []);
  assert.equal(layerFields(Buffer.from("not json")), null);
});
