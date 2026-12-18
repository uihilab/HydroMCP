// The 3DEP export's grid (src/retrievers/threedep.ts exportGrid): in a CRS it can project to, cells
// of exactly the resolution asked for over the box the lon/lat box covers; the reply's note says
// the grid. Checked live on 2026-10-08: GDAL read the UTM export's cells as 10 m, the Albers
// one's as 30 m.

import { test } from "node:test";
import assert from "node:assert/strict";
import { exportGrid } from "../src/retrievers/threedep.ts";

const RAPID: [number, number, number, number] = [-91.5139, 41.6659, -91.366, 41.7912];

test("in UTM the box is whole cells of the resolution asked for, covering the lon/lat box", () => {
  const g = exportGrid(RAPID, 10, 26915);
  assert.equal(g.boxSR, 26915);
  const [x0, y0, x1, y1] = g.box;
  assert.ok(Math.abs((x1 - x0) / g.width - 10) < 1e-9 && Math.abs((y1 - y0) / g.height - 10) < 1e-9, JSON.stringify(g));
  assert.deepEqual([g.width, g.height], [1256, 1414]);
  assert.match(g.note, /^1256×1414 cells of 10 m in EPSG:26915, x 623478\.\d+ to 636038\.\d+/);
});

test("past 8000 cells a side the cells grow, and the note says so and what to do", () => {
  const g = exportGrid([-92, 41, -90, 43], 10, 26915);
  assert.ok(Math.max(g.width, g.height) <= 8000);
  assert.match(g.note, /^6047×7999 cells of 28\.25 m in EPSG:26915, .*\. 3DEP exports at most 8000 cells a side, so the cells are larger than the 10 m asked; .*gdal\.raster\.mosaic/);
});

test("in lon/lat the note gives the cells in degrees and on the ground; in a CRS it can't project, that the size is approximate", () => {
  assert.match(exportGrid(RAPID, 30, 4326).note, /^410×465 cells of 0\.000360732° × 0\.000269462° \(about 29\.94 m × 29\.96 m on the ground\) in EPSG:4326/);
  const other = exportGrid(RAPID, 30, 2272);
  assert.equal(other.boxSR, 4326);
  assert.match(other.note, /sized from the lon\/lat box: in this CRS a cell is about 30 m, not exactly \(raster\.info gives its size\)/);
});
