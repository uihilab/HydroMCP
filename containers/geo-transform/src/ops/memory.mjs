// How large a raster the service takes into memory. Our raster ops read the
// whole grid into JavaScript arrays, and HydroLang's fill keeps its queue as objects on Node's
// heap. A raster too large for the container's memory would kill the service, and with it the
// container and every MCP session in it, so such a raster is refused before it is read, saying
// how many cells this machine takes.
//
// The memory is what the container may use (its cgroup limit, HYDRO_MEMORY_LIMIT in
// docker-compose.yml), or the machine's (Docker Desktop's VM) when lower or unlimited. Node sizes
// its heap from the same limit. HYDRO_GEO_MEMORY_BYTES overrides it (for tests).

import os from "node:os";
import v8 from "node:v8";

/** Bytes an op needs per cell, measured on an 11.5 M-cell 3DEP DEM with margin:
 *  the input as read, the grid, the op's own arrays, and the output written. */
export const BYTES_PER_CELL = {
  fill: 48, flow: 40, d8: 24, grid: 16,
  // fillSinks drainFlats: the fill's, and the tilt's copy of the DEM, heap (12 bytes a cell) and
  // marks (geoprocessor.mjs tiltFlats). Estimated from the arrays, not measured as the others were.
  drain: 72,
};
/** HydroLang's fill keeps its queue as objects on Node's heap. On the same DEM the queue's
 *  longest was 2.3% of the cells; this allows 10%, at 40 bytes an entry. */
const HEAP_BYTES_PER_CELL = { fill: 4, drain: 4 };
/** The part of the memory one op may use: MCP sessions, GDAL's own runs and other ops share it. */
const SHARE = 0.5;

/** The memory the service may use, in bytes. */
export function memoryBytes() {
  const set = Number(process.env.HYDRO_GEO_MEMORY_BYTES);
  if (set > 0) return set;
  const constrained = process.constrainedMemory?.() || Infinity;
  return Math.min(constrained, os.totalmem());
}

/** The most cells an op of this cost takes, with `memory` bytes and a heap of `heap` bytes. */
export function cellLimit(cost, memory = memoryBytes(), heap = v8.getHeapStatistics().heap_size_limit) {
  const byMemory = (memory * SHARE) / BYTES_PER_CELL[cost];
  const byHeap = HEAP_BYTES_PER_CELL[cost] ? (heap * SHARE) / HEAP_BYTES_PER_CELL[cost] : Infinity;
  return Math.floor(Math.min(byMemory, byHeap));
}

const millions = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} million` : n.toLocaleString("en-US"));

/** Refuse a width x height raster an op of this cost can't take, before it is read. */
export function checkCells(width, height, cost = "grid") {
  const cells = width * height, limit = cellLimit(cost);
  if (cells <= limit) return;
  const factor = Math.ceil(Math.sqrt(cells / limit) * 10) / 10;
  throw new Error(
    `This raster has ${millions(cells)} cells (${width} x ${height}), and with the memory this service has ` +
    `(${(memoryBytes() / 2 ** 30).toFixed(1)} GB) this op takes up to ${millions(limit)}. Make the cells larger with ` +
    `gdal.raster.resize (each side at least ${factor} times as long), or cut it to the area needed ` +
    "(raster.clipToPolygon, gdal.raster.clip). The server's HYDRO_MEMORY_LIMIT setting gives the service more memory.",
  );
}

/** The limits on this machine, for GET /health. */
export function limits() {
  return { memoryGB: Number((memoryBytes() / 2 ** 30).toFixed(1)), maxCells: Object.fromEntries(Object.keys(BYTES_PER_CELL).map((k) => [k, cellLimit(k)])) };
}
