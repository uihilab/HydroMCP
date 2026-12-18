// Unit tests for the GeoJSON metadata extractor (retrievers/geojson.ts). Pure — no
// Postgres, no network. Covers the descriptor the retrieve tool returns in place of
// the whole file: feature count, distinct geometry types, computed bbox, CRS.

import { test } from "node:test";
import assert from "node:assert/strict";
import { isGeojson, describeGeojson } from "../src/retrievers/geojson.ts";

test("isGeojson: recognizes FeatureCollection, Feature, bare geometry; rejects plain objects", () => {
  assert.ok(isGeojson({ type: "FeatureCollection", features: [] }));
  assert.ok(isGeojson({ type: "Feature", geometry: { type: "Point", coordinates: [0, 0] } }));
  assert.ok(isGeojson({ type: "Polygon", coordinates: [] }));
  assert.equal(isGeojson({ value: [1, 2, 3] }), false);
  assert.equal(isGeojson([1, 2, 3]), false);
  assert.equal(isGeojson(null), false);
});

test("describeGeojson: counts features, distinct geometry types, and computes bbox", () => {
  const fc = {
    type: "FeatureCollection",
    features: [
      { type: "Feature", geometry: { type: "Point", coordinates: [-91.5, 41.6] } },
      { type: "Feature", geometry: { type: "Point", coordinates: [-93.6, 41.9] } },
      { type: "Feature", geometry: { type: "LineString", coordinates: [[-90, 40], [-92, 43]] } },
    ],
  };
  const m = describeGeojson(fc);
  assert.equal(m.features, 3);
  assert.deepEqual(m.geometryTypes, ["LineString", "Point"]); // sorted, distinct
  assert.deepEqual(m.bbox, [-93.6, 40, -90, 43]); // [minLon, minLat, maxLon, maxLat]
});

test("describeGeojson: single Feature and bare geometry", () => {
  assert.equal(describeGeojson({ type: "Feature", geometry: { type: "Point", coordinates: [5, 6] } }).features, 1);
  const bare = describeGeojson({ type: "Point", coordinates: [5, 6] });
  assert.equal(bare.features, 1);
  assert.deepEqual(bare.geometryTypes, ["Point"]);
  assert.deepEqual(bare.bbox, [5, 6, 5, 6]);
});

test("describeGeojson: honors a spec-provided bbox and legacy CRS", () => {
  const m = describeGeojson({
    type: "FeatureCollection",
    bbox: [-100, 30, -80, 50],
    crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::4326" } },
    features: [{ type: "Feature", geometry: { type: "Point", coordinates: [-91, 41] } }],
  });
  assert.deepEqual(m.bbox, [-100, 30, -80, 50]);
  assert.equal(m.crs, "urn:ogc:def:crs:EPSG::4326");
});

test("describeGeojson: the features' property names, none for a basin polygon without properties", () => {
  const gauges = { type: "FeatureCollection", features: [
    { type: "Feature", properties: { staid: "05454300", drain_sqkm: 254.3 }, geometry: { type: "Point", coordinates: [-91.6, 41.68] } },
    { type: "Feature", properties: { staid: "05454000", huc02: "07" }, geometry: { type: "Point", coordinates: [-91.49, 41.7] } },
  ] };
  assert.deepEqual(describeGeojson(gauges).properties, ["staid", "drain_sqkm", "huc02"]);
  const basin = { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] } }] };
  assert.deepEqual(describeGeojson(basin).properties, []);
});
