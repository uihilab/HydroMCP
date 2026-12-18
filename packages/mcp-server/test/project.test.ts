// Lon/lat to UTM, CONUS Albers and Web Mercator (src/lib/project.ts), against GDAL 3.13's
// transformations of the same points from NAD83 (osr.CoordinateTransformation, 2026-10-08).
// The WGS 84 CRSs (its UTM zones, Web Mercator) get two metres: GDAL shifts the datum from NAD83.

import { test } from "node:test";
import assert from "node:assert/strict";
import { projectionFor, projectBox } from "../src/lib/project.ts";

const CASES: [number, number, number, number, number, number][] = [
  // wkid, lon, lat, x, y, tolerance (m)
  [26915, -91.4877, 41.7, 625833.3476, 4617573.3005, 0.001],
  [26915, -96.5, 43.5, 217035.4106, 4822294.4201, 0.001],
  [32617, -80.2, 25.8, 580198.9234, 2853779.0207, 2],
  [32733, 14.5, -22.6, 448609.036, 7500672.8343, 2],
  [5070, -91.4877, 41.7, 372663.6029, 2086196.854, 0.001],
  [5070, -120, 47, -1814348.8166, 2898017.0135, 0.001],
  [102003, -91.4877, 41.7, 372663.6029, 479410.5934, 0.001],
  [3857, -91.4877, 41.7, -10184363.8956, 5116146.2815, 2],
];

test("projected points match GDAL's", () => {
  for (const [wkid, lon, lat, x, y, tol] of CASES) {
    const [px, py] = projectionFor(wkid)!(lon, lat);
    assert.ok(Math.abs(px - x) <= tol && Math.abs(py - y) <= tol, `${wkid} (${lon}, ${lat}): ${px}, ${py}, expected ${x}, ${y}`);
  }
});

test("a CRS it doesn't know has no projection; a box's edges are walked, since they bow", () => {
  assert.equal(projectionFor(2272), null);
  // Rapid Creek's box in UTM 15N: the north edge is wider than the south's corners give.
  const box = projectBox([-91.5139, 41.6659, -91.366, 41.7912], projectionFor(26915)!);
  const [x0] = projectionFor(26915)!(-91.5139, 41.7912);
  assert.ok(box[0] <= x0 && box[2] - box[0] > 12_000 && box[2] - box[0] < 13_000, JSON.stringify(box));
});
