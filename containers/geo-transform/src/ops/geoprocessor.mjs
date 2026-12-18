// The ported HydroLang geoprocessor. The pure-JS
// hydrology algorithms are copied VERBATIM from HydroLang's geoprocessor.worker.js
// (the worker was only UI offload; the math is browser-incidental-free). The GDAL
// terrain derivatives, which HydroLang delegated to Loam/GDALDEMProcessing, are
// reimplemented here as standard pure-JS neighborhood math (Horn's method et al.)
// — no dependency on gdal-async exposing GDALDEMProcessing. Raster I/O is via
// gdal-async (ops/rasterio.mjs), preserving geotransform + CRS. The hydrology ops give
// HydroLang's results, with its limitations, unless the caller opts in to two
// params of ours that work around them: fillSinks drainFlats and watershed snap.

import { decodeDem, encodeRaster, gridStats, gdal } from "./rasterio.mjs";
import { setGeojsonCrs } from "./crs.mjs";

// ===================================================================
// Pure-JS hydrology algorithms — copied verbatim from geoprocessor.worker.js
// ===================================================================

class MinHeap {
  constructor() { this.data = []; }
  push(val) { this.data.push(val); this.bubbleUp(this.data.length - 1); }
  pop() {
    const res = this.data[0];
    const last = this.data.pop();
    if (this.data.length > 0) { this.data[0] = last; this.bubbleDown(0); }
    return res;
  }
  size() { return this.data.length; }
  bubbleUp(n) {
    while (n > 0) {
      const p = (n - 1) >>> 1;
      if (this.data[n].val >= this.data[p].val) break;
      [this.data[n], this.data[p]] = [this.data[p], this.data[n]];
      n = p;
    }
  }
  bubbleDown(n) {
    const len = this.data.length;
    while (true) {
      const l = (n << 1) + 1, r = l + 1;
      let min = n;
      if (l < len && this.data[l].val < this.data[min].val) min = l;
      if (r < len && this.data[r].val < this.data[min].val) min = r;
      if (min === n) break;
      [this.data[n], this.data[min]] = [this.data[min], this.data[n]];
      n = min;
    }
  }
}

function fillSinks(dem, w, h) {
  const filled = new Float32Array(dem);
  const visited = new Uint8Array(w * h);
  const heap = new MinHeap();
  for (let x = 0; x < w; x++) {
    const i1 = x, i2 = (h - 1) * w + x;
    heap.push({ idx: i1, val: filled[i1] });
    heap.push({ idx: i2, val: filled[i2] });
    visited[i1] = 1; visited[i2] = 1;
  }
  for (let y = 1; y < h - 1; y++) {
    const i1 = y * w, i2 = y * w + (w - 1);
    heap.push({ idx: i1, val: filled[i1] });
    heap.push({ idx: i2, val: filled[i2] });
    visited[i1] = 1; visited[i2] = 1;
  }
  const dX = [-1, 0, 1, -1, 1, -1, 0, 1];
  const dY = [-1, -1, -1, 0, 0, 1, 1, 1];
  while (heap.size() > 0) {
    const { idx, val } = heap.pop();
    const x = idx % w, y = (idx / w) | 0;
    for (let i = 0; i < 8; i++) {
      const nx = x + dX[i], ny = y + dY[i];
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const nIdx = ny * w + nx;
      if (visited[nIdx]) continue;
      visited[nIdx] = 1;
      if (filled[nIdx] < val) filled[nIdx] = val;
      heap.push({ idx: nIdx, val: filled[nIdx] });
    }
  }
  return filled;
}

function calculateD8(dem, w, h) {
  const flowDir = new Uint8Array(w * h);
  const dX = [-1, 0, 1, -1, 1, -1, 0, 1];
  const dY = [-1, -1, -1, 0, 0, 1, 1, 1];
  const dCode = [32, 64, 128, 16, 1, 8, 4, 2];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const z = dem[idx];
      let maxSlope = 0, bestDir = 0, hasDownhill = false;
      for (let i = 0; i < 8; i++) {
        const nx = x + dX[i], ny = y + dY[i];
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        if (z - dem[ny * w + nx] > 0) { hasDownhill = true; break; }
      }
      for (let i = 0; i < 8; i++) {
        const nx = x + dX[i], ny = y + dY[i];
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const dz = z - dem[ny * w + nx];
        if (dz < 0) continue;
        if (dz === 0 && hasDownhill) continue;
        const dist = (dX[i] === 0 || dY[i] === 0) ? 1 : Math.SQRT2;
        const slope = dz / dist;
        if (slope > maxSlope) { maxSlope = slope; bestDir = dCode[i]; }
      }
      flowDir[idx] = bestDir;
    }
  }
  return flowDir;
}

function flowAccumulation(dem, w, h) {
  const flowDir = calculateD8(dem, w, h);
  const acc = new Float32Array(w * h).fill(1);
  const indegree = new Uint8Array(w * h);
  const neighbors = { 1: [1, 0], 2: [1, 1], 4: [0, 1], 8: [-1, 1], 16: [-1, 0], 32: [-1, -1], 64: [0, -1], 128: [1, -1] };
  const len = w * h;
  for (let i = 0; i < len; i++) {
    const code = flowDir[i];
    if (!neighbors[code]) continue;
    const [dx, dy] = neighbors[code];
    const x = i % w, y = (i / w) | 0;
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
    indegree[ny * w + nx]++;
  }
  const stack = [];
  for (let i = 0; i < len; i++) if (indegree[i] === 0) stack.push(i);
  while (stack.length) {
    const i = stack.pop();
    const code = flowDir[i];
    if (!neighbors[code]) continue;
    const [dx, dy] = neighbors[code];
    const x = i % w, y = (i / w) | 0;
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
    const nIdx = ny * w + nx;
    acc[nIdx] += acc[i];
    indegree[nIdx]--;
    if (indegree[nIdx] === 0) stack.push(nIdx);
  }
  return acc;
}

function watershed(dem, w, h, pour) {
  const flowDir = calculateD8(dem, w, h);
  const mask = new Uint8Array(w * h);
  const queue = [pour.y * w + pour.x];
  const reverse = [[1, -1, 8], [0, -1, 4], [-1, -1, 2], [1, 0, 16], [-1, 0, 1], [1, 1, 32], [0, 1, 64], [-1, 1, 128]];
  while (queue.length) {
    const idx = queue.pop();
    if (mask[idx]) continue;
    mask[idx] = 1;
    const x = idx % w, y = (idx / w) | 0;
    for (let i = 0; i < 8; i++) {
      const nx = x + reverse[i][0], ny = y + reverse[i][1];
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const nIdx = ny * w + nx;
      if (flowDir[nIdx] === reverse[i][2]) queue.push(nIdx);
    }
  }
  return mask;
}

// Blocky polygon tracing for vectorize (copied verbatim; used for mask/binary rasters).
function traceBlockyPolygons(dem, w, h, gt = [0, 1, 0, 0, 0, 1]) {
  const getVal = (c, r) => {
    if (c < 0 || r < 0 || c >= w || r >= h) return 0;
    const v = dem[r * w + c];
    return (v !== 0 && !Number.isNaN(v)) ? 1 : 0;
  };
  const visitedVert = new Uint8Array((w + 1) * h);
  const visitedHoriz = new Uint8Array(w * (h + 1));
  const polylines = [];
  const markVisited = (x, y, type) => {
    if (type === 0) { if (x >= 0 && x < w && y >= 0 && y <= h) visitedHoriz[y * w + x] = 1; }
    else { if (x >= 0 && x <= w && y >= 0 && y < h) visitedVert[y * (w + 1) + x] = 1; }
  };
  const isVisited = (x, y, type) => {
    if (type === 0) { if (x < 0 || x >= w || y < 0 || y > h) return true; return visitedHoriz[y * w + x] === 1; }
    else { if (x < 0 || x > w || y < 0 || y >= h) return true; return visitedVert[y * (w + 1) + x] === 1; }
  };
  const dx = [1, 0, -1, 0], dy = [0, 1, 0, -1];
  function trace(startX, startY, startDir) {
    let cx = startX, cy = startY, dir = startDir, points = [], loop = 0;
    const max = w * h * 4;
    do {
      points.push({ x: cx, y: cy });
      if (dir === 0) markVisited(cx, cy, 0);
      else if (dir === 1) markVisited(cx, cy, 1);
      else if (dir === 2) markVisited(cx - 1, cy, 0);
      else if (dir === 3) markVisited(cx, cy - 1, 1);
      cx += dx[dir]; cy += dy[dir];
      const pNW = getVal(cx - 1, cy - 1), pNE = getVal(cx, cy - 1), pSW = getVal(cx - 1, cy), pSE = getVal(cx, cy);
      const checks = [-1, 2, 0, 1];
      let found = false;
      for (let k = 0; k < 4; k++) {
        const nd = (dir + checks[k] + 4) % 4;
        let solid = 0, empty = 0;
        if (nd === 0) { solid = pSE; empty = pNE; }
        else if (nd === 1) { solid = pSW; empty = pSE; }
        else if (nd === 2) { solid = pNW; empty = pSW; }
        else if (nd === 3) { solid = pNE; empty = pNW; }
        if (solid === 1 && empty === 0) { dir = nd; found = true; break; }
      }
      if (!found) break;
    } while ((cx !== startX || cy !== startY || dir !== startDir) && loop++ < max);
    return points;
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (getVal(x, y) === 0) continue;
      if (getVal(x, y - 1) === 0 && !isVisited(x, y, 0)) polylines.push(trace(x, y, 0));
      if (getVal(x, y + 1) === 0 && !isVisited(x, y + 1, 0)) polylines.push(trace(x + 1, y + 1, 2));
      if (getVal(x - 1, y) === 0 && !isVisited(x, y, 1)) polylines.push(trace(x, y + 1, 3));
      if (getVal(x + 1, y) === 0 && !isVisited(x + 1, y, 1)) polylines.push(trace(x + 1, y, 1));
    }
  }
  const geojson = { type: "FeatureCollection", features: [] };
  const ox = gt[0], sx = gt[1], oy = gt[3], sy = gt[5];
  let fId = 0;
  for (const poly of polylines) {
    if (!poly || poly.length < 3) continue;
    const coords = poly.map((pt) => [ox + pt.x * sx, oy + pt.y * sy]);
    coords.push(coords[0]);
    coords.reverse();
    geojson.features.push({ type: "Feature", id: fId++, properties: { id: fId }, geometry: { type: "Polygon", coordinates: [coords] } });
  }
  return geojson;
}

// ===================================================================
// Ours, opt-in: drainFlats for fillSinks, snap for watershed
// ===================================================================

/** A binary min-heap of (value, cell) in typed arrays: a DEM's millions of cells as objects
 *  would cost a few hundred MB. */
class CellHeap {
  constructor(n) { this.v = new Float64Array(n); this.i = new Int32Array(n); this.n = 0; }
  push(val, idx) {
    const v = this.v, ii = this.i;
    let k = this.n++;
    while (k > 0) { const p = (k - 1) >> 1; if (v[p] <= val) break; v[k] = v[p]; ii[k] = ii[p]; k = p; }
    v[k] = val; ii[k] = idx;
  }
  pop() {
    const v = this.v, ii = this.i, top = ii[0], last = --this.n, lv = v[last], li = ii[last];
    let k = 0;
    for (;;) {
      let c = 2 * k + 1;
      if (c >= last) break;
      if (c + 1 < last && v[c + 1] < v[c]) c++;
      if (v[c] >= lv) break;
      v[k] = v[c]; ii[k] = ii[c]; k = c;
    }
    v[k] = lv; ii[k] = li;
    return top;
  }
}

const F32 = new Float32Array(1), F32_BITS = new Int32Array(F32.buffer);
/** The next Float32 above x: the smallest rise a stored DEM can hold. */
function nextUp(x) {
  F32[0] = x;
  if (F32[0] === 0) return 1e-45;
  F32_BITS[0] += F32[0] > 0 ? 1 : -1;
  return F32[0];
}

/**
 * Tilt the flats of a filled DEM toward their outlets (Priority-Flood+epsilon, Barnes et al.
 * 2014), so every cell has a lower neighbour and D8 flow crosses flats instead of stopping. A
 * flood from the edges and from cells next to no-data (NaN, outside the DEM) visits cells in
 * order of height; a cell no higher than the one it is reached from is raised to the next Float32
 * above it. On a filled DEM only flats are raised, by a few ulps per cell (millimetres).
 */
function tiltFlats(z, w, h) {
  const out = Float32Array.from(z), seen = new Uint8Array(w * h), heap = new CellHeap(w * h);
  const dX = [-1, 0, 1, -1, 1, -1, 0, 1], dY = [-1, -1, -1, 0, 0, 1, 1, 1];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (Number.isNaN(out[i])) { seen[i] = 1; continue; }
      let edge = x === 0 || y === 0 || x === w - 1 || y === h - 1;
      for (let k = 0; !edge && k < 8; k++) edge = Number.isNaN(out[(y + dY[k]) * w + x + dX[k]]);
      if (edge) { seen[i] = 1; heap.push(out[i], i); }
    }
  }
  let raised = 0;
  while (heap.n) {
    const i = heap.pop(), x = i % w, y = (i / w) | 0, v = out[i];
    for (let k = 0; k < 8; k++) {
      const nx = x + dX[k], ny = y + dY[k];
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const n = ny * w + nx;
      if (seen[n]) continue;
      seen[n] = 1;
      if (out[n] <= v) { out[n] = nextUp(v); raised++; }
      heap.push(out[n], n);
    }
  }
  let maxRise = 0;
  for (let i = 0; i < out.length; i++) if (out[i] - z[i] > maxRise) maxRise = out[i] - z[i];
  return { data: out, raised, maxRise };
}

/** fillSinks with drainFlats: no-data is outside the DEM (water reaching it leaves, as at the
 *  edges), HydroLang's fill, then tiltFlats. The output tags no-data as NaN. */
function fillAndDrain(g) {
  const { dem, width: w, height: h } = g;
  // HydroLang's fill reads NaN as an elevation; -Infinity makes no-data joined to the edge an
  // outlet. A hole of no-data inside the DEM is filled over, then put back as no-data.
  const filled = fillSinks(Float32Array.from(dem, (v) => (Number.isNaN(v) ? -Infinity : v)), w, h);
  let nodata = 0;
  for (let i = 0; i < filled.length; i++) if (Number.isNaN(dem[i])) { filled[i] = NaN; nodata++; }
  const { data, raised, maxRise } = tiltFlats(filled, w, h);
  return {
    data,
    summary: {
      drainFlats: true, flatCellsTilted: raised, maxTiltM: Number(maxRise.toPrecision(3)), nodataCells: nodata,
      note: `${raised} cell(s) on flats were raised by at most ${maxRise.toPrecision(2)} so flow crosses them; no-data cells (${nodata}) are outside the DEM.`,
    },
  };
}

/** The cell with the highest accumulation within `metres` of the pour point (ties: the nearer). */
function snapPour(g, pour, metres) {
  const acc = flowAccumulation(g.dem, g.width, g.height);
  const cell = cellMetres(g);
  const ry = Math.ceil(metres / cell.ch);
  let best = pour, bestAcc = acc[pour.y * g.width + pour.x], bestD = 0;
  for (let y = Math.max(0, pour.y - ry); y <= Math.min(g.height - 1, pour.y + ry); y++) {
    const cw = cell.cw(y), rx = Math.ceil(metres / cw);
    for (let x = Math.max(0, pour.x - rx); x <= Math.min(g.width - 1, pour.x + rx); x++) {
      const d = Math.hypot((x - pour.x) * cw, (y - pour.y) * cell.ch);
      if (d > metres) continue;
      const a = acc[y * g.width + x];
      if (a > bestAcc || (a === bestAcc && d < bestD)) { best = { x, y }; bestAcc = a; bestD = d; }
    }
  }
  return { pour: best, from: pour, accumulation: bestAcc, distanceM: Math.round(bestD) };
}

// ===================================================================
// Pure-JS terrain derivatives (Horn's method et al.) — replace GDALDEMProcessing
// ===================================================================

const DEG = 180 / Math.PI;

/** 3x3 window with edge replication; returns [a,b,c,d,e,f,g,h,i] (row-major, e=center). */
function window3(dem, w, h, x, y) {
  const at = (cx, cy) => {
    const xx = cx < 0 ? 0 : cx >= w ? w - 1 : cx;
    const yy = cy < 0 ? 0 : cy >= h ? h - 1 : cy;
    return dem[yy * w + xx];
  };
  return [
    at(x - 1, y - 1), at(x, y - 1), at(x + 1, y - 1),
    at(x - 1, y),     at(x, y),     at(x + 1, y),
    at(x - 1, y + 1), at(x, y + 1), at(x + 1, y + 1),
  ];
}

/** Horn's dz/dx, dz/dy given a 3x3 window and cell sizes. */
function hornGradient(win, cw, ch) {
  const [a, b, c, d, , f, g, hh, i] = win;
  const dzdx = ((c + 2 * f + i) - (a + 2 * d + g)) / (8 * cw);
  const dzdy = ((g + 2 * hh + i) - (a + 2 * b + c)) / (8 * ch);
  return [dzdx, dzdy];
}

const EARTH_RADIUS_M = 6371008.8; // mean Earth radius

/**
 * Ground size of the grid's cells in metres: the height `ch`, and the width `cw(y)` of row y.
 * A projected grid's cell size is in its CRS's linear unit. A geographic grid's is in degrees,
 * and left that way a 3 m rise over a 0.0003-degree cell reads as a 90-degree slope, so degrees
 * are converted on a sphere of mean radius, the width at the row's latitude. A grid with no CRS
 * is taken as it is (`known: false`).
 */
function cellMetres(grid) {
  const [, dx, , y0, , dy] = grid.geoTransform;
  if (grid.srsWkt && isGeographic(grid)) {
    const perDegree = (Math.PI / 180) * EARTH_RADIUS_M;
    const lat = (y) => ((y0 + dy * (y + 0.5)) * Math.PI) / 180;
    return { known: true, ch: Math.abs(dy) * perDegree, cw: (y) => Math.abs(dx) * perDegree * Math.max(Math.cos(lat(y)), 1e-6) };
  }
  let unit = 1;
  if (grid.srsWkt) { try { unit = gdal.SpatialReference.fromWKT(grid.srsWkt).getLinearUnits().value || 1; } catch { /* metres */ } }
  const cw = (Math.abs(dx) || 1) * unit;
  return { known: !!grid.srsWkt, ch: (Math.abs(dy) || 1) * unit, cw: () => cw };
}

/** A terrain derivative of a DEM (elevations in metres). A cell whose 3x3 window holds a
 *  no-data cell comes out no-data (NaN), as gdaldem does. */
function terrain(kind, grid, params = {}) {
  const { dem, width: w, height: h } = grid;
  const altitude = params.altitude ?? 45, azimuthDeg = params.azimuth ?? 315;
  if (kind === "hillshade") {
    if (!(altitude >= 0 && altitude <= 90)) throw new Error(`hillshade altitude must be 0 to 90 degrees above the horizon, got ${altitude}`);
    if (!(azimuthDeg >= 0 && azimuthDeg <= 360)) throw new Error(`hillshade azimuth must be 0 to 360 degrees clockwise from north, got ${azimuthDeg}`);
  }
  const cell = cellMetres(grid);
  const ch = cell.ch;
  const out = new Float32Array(w * h);
  const zenith = (90 - altitude) / DEG;
  const azimuth = (360 - azimuthDeg + 90) / DEG;
  for (let y = 0; y < h; y++) {
    const cw = cell.cw(y);
    for (let x = 0; x < w; x++) {
      const win = window3(dem, w, h, x, y);
      if (win.some(Number.isNaN)) { out[y * w + x] = NaN; continue; }
      const [dzdx, dzdy] = hornGradient(win, cw, ch);
      const e = win[4];
      let v = 0;
      if (kind === "slope") {
        v = Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy)) * DEG;
      } else if (kind === "aspect") {
        let a = Math.atan2(dzdy, -dzdx) * DEG;
        a = 90 - a; if (a < 0) a += 360; if (a >= 360) a -= 360;
        // A flat cell faces no direction: no-data, as gdaldem has it. It was -1, a value a mean
        // over a zone counted as a direction.
        v = (dzdx === 0 && dzdy === 0) ? NaN : a;
      } else if (kind === "hillshade") {
        const slope = Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy));
        const aspect = Math.atan2(dzdy, -dzdx);
        v = 255 * (Math.cos(zenith) * Math.cos(slope) + Math.sin(zenith) * Math.sin(slope) * Math.cos(azimuth - aspect));
        if (v < 0) v = 0;
      } else if (kind === "tri") {
        // Wilson TRI: mean abs difference to the 8 neighbours.
        let s = 0; for (let k = 0; k < 9; k++) if (k !== 4) s += Math.abs(win[k] - e);
        v = s / 8;
      } else if (kind === "tpi") {
        let s = 0; for (let k = 0; k < 9; k++) if (k !== 4) s += win[k];
        v = e - s / 8;
      } else if (kind === "roughness") {
        let mn = Infinity, mx = -Infinity;
        for (let k = 0; k < 9; k++) { if (win[k] < mn) mn = win[k]; if (win[k] > mx) mx = win[k]; }
        v = mx - mn;
      }
      out[y * w + x] = v;
    }
  }
  if (cell.known) return out;
  return { data: out, summary: { note: "This raster has no CRS, so its cell size was taken to be in meters." } };
}

// ===================================================================
// Op wrappers ({ params, inputs }) -> { bytes, encoding, descriptor, summary }
// ===================================================================

/** Add a sentence to a summary's note, which the host puts in the tool's reply. */
function addNote(summary, text) {
  summary.note = summary.note ? `${summary.note} ${text}` : text;
}

/**
 * Wrap a grid computation as an op. `compute` returns the output grid, or { data, summary }
 * to add what the op found (counts, areas, a note for the caller) to the result's summary.
 *
 * `missing: true` is for our own ops: the input's no-data cells arrive as NaN, anything the
 * computation can't give a number for (log of 0, a window touching no-data) leaves as NaN, and
 * the output tags NaN as its no-data value (or the value `compute` returns as `nodata`). The
 * HydroLang hydrology ops run without it, on the grid as stored.
 *
 * `carry: true` is for those: their result at the input's no-data cells (the tagged value, or
 * NaN) is set to NaN and tagged, so a -9999 border doesn't come out as elevations or flow that
 * the next op reads as data. The values at the other cells are HydroLang's.
 *
 * `cost` is what the computation needs per cell (memory.mjs), checked before the grid is read.
 */
function rasterOp(compute, { missing = false, carry = false, cost = "grid" } = {}) {
  return async ({ params, inputs }) => {
    const grid = await decodeDem(inputs.data, { missing, cost });
    let holes = null;
    if (carry) {
      const nd = grid.nodata === null || Number.isNaN(grid.nodata) ? null : Math.fround(grid.nodata);
      for (let i = 0; i < grid.dem.length; i++) {
        if (Number.isNaN(grid.dem[i]) || grid.dem[i] === nd) (holes ??= []).push(i);
      }
    }
    const result = compute(grid, params ?? {});
    let out = ArrayBuffer.isView(result) ? result : result.data;
    const summary = ArrayBuffer.isView(result) ? {} : { ...result.summary };
    let tag;
    if (holes) {
      if (!(out instanceof Float32Array || out instanceof Float64Array)) out = Float32Array.from(out);
      for (const i of holes) out[i] = NaN;
      tag = NaN;
    }
    if (missing) {
      // `nodata: null` from compute: the result has no missing cells, and no tag.
      tag = ArrayBuffer.isView(result) || result.nodata === undefined ? NaN : result.nodata;
      let valid = 0;
      for (let i = 0; i < out.length; i++) {
        if (!Number.isFinite(out[i])) out[i] = NaN;
        else if (out[i] !== tag) valid++;
      }
      if (!valid && tag !== null) addNote(summary, "Every cell of the result is no-data.");
    }
    if (grid.bands > 1) addNote(summary, `This raster has ${grid.bands} bands; only band 1 was used.`);
    const { bytes, descriptor } = await encodeRaster(out, grid, { nodata: tag });
    return { bytes, encoding: "binary", descriptor, summary: { ...descriptor, ...summary, stats: gridStats(out, tag) } };
  };
}

/** Whether two grids have the same cells: shape, origin, cell size and CRS. */
function gridDifference(a, b) {
  if (a.width !== b.width || a.height !== b.height) return `their sizes differ (${a.width}x${a.height} and ${b.width}x${b.height} cells)`;
  if (a.srsWkt && b.srsWkt) {
    let same = true;
    try { same = gdal.SpatialReference.fromWKT(a.srsWkt).isSame(gdal.SpatialReference.fromWKT(b.srsWkt)); } catch { /* compare the grids only */ }
    if (!same) return `their CRSs differ (${a.crs ?? "unnamed"} and ${b.crs ?? "unnamed"})`;
  }
  const cell = Math.min(Math.abs(a.geoTransform[1]), Math.abs(a.geoTransform[5])) || 1;
  const moved = a.geoTransform.some((v, i) => Math.abs(v - b.geoTransform[i]) > cell * 1e-6);
  return moved ? "they cover different ground (origin or cell size differs)" : null;
}

const LONLAT = gdal.SpatialReference.fromProj4("+proj=longlat +datum=WGS84 +no_defs");

/** Whether the grid's CRS is geographic (degrees). No CRS is treated as geographic. */
function isGeographic(grid) {
  if (!grid.srsWkt) return true;
  try { return gdal.SpatialReference.fromWKT(grid.srsWkt).isGeographic(); } catch { return true; }
}

/** A lon/lat point in the grid's CRS. Built from PROJ strings: gdal-async has no axis-order switch,
 *  and the EPSG:4326 definition puts latitude first. */
function lonLatToGridCrs(lon, lat, grid) {
  if (isGeographic(grid)) return { X: lon, Y: lat };
  const target = gdal.SpatialReference.fromProj4(gdal.SpatialReference.fromWKT(grid.srsWkt).toProj4());
  const p = new gdal.CoordinateTransformation(LONLAT, target).transformPoint(lon, lat);
  return { X: p.x, Y: p.y };
}

/** The grid's extent, for messages: in degrees when it's geographic, else in its CRS units. */
function extentText(grid) {
  const [x0, dx, , y0, , dy] = grid.geoTransform;
  const xs = [x0, x0 + dx * grid.width].sort((a, b) => a - b);
  const ys = [y0, y0 + dy * grid.height].sort((a, b) => a - b);
  const r = (v) => Math.round(v * 1e6) / 1e6;
  return isGeographic(grid)
    ? `lon ${r(xs[0])} to ${r(xs[1])}, lat ${r(ys[0])} to ${r(ys[1])}`
    : `x ${r(xs[0])} to ${r(xs[1])}, y ${r(ys[0])} to ${r(ys[1])} (${grid.crs ?? "its CRS"}), pixels 0-${grid.width - 1} by 0-${grid.height - 1}`;
}

/** Area of one cell in km² (row `y`), from the geotransform: the CRS's own units for a projected
 *  grid (a US-feet CRS's cells taken as metres made areas 10.8 times too large), or degrees
 *  scaled by latitude for a geographic one. */
function cellAreaKm2(grid, y) {
  const [, dx, , y0, , dy] = grid.geoTransform;
  if (!isGeographic(grid)) {
    const cell = cellMetres(grid);
    return (cell.cw(y) * cell.ch) / 1e6;
  }
  const lat = ((y0 + dy * (y + 0.5)) * Math.PI) / 180;
  const R = 6371.0088; // mean Earth radius, km
  return Math.abs(((dx * Math.PI) / 180) * R * Math.cos(lat) * ((dy * Math.PI) / 180) * R);
}

/** Resolve a pour point (pixel {x,y} or geographic {lon,lat}) to pixel indices. Our code, not
 *  HydroLang's (its worker takes pixel {x,y} only): the cell containing the point (floor, not
 *  round: a point at a cell's centre is in that cell), a lon/lat projected to the DEM's CRS first,
 *  and a point off the DEM refused rather than moved to the edge. */
function pourToPixel(params, grid) {
  const p = params.pourPoint;
  if (!p) throw new Error("watershed requires params.pourPoint: { x, y } (pixel) or { lon, lat }");
  let x, y, given;
  if (typeof p.x === "number" && typeof p.y === "number") {
    x = Math.floor(p.x); y = Math.floor(p.y); given = `pixel (${p.x}, ${p.y})`;
  } else if (typeof p.lon === "number" && typeof p.lat === "number") {
    const { X, Y } = lonLatToGridCrs(p.lon, p.lat, grid);
    const gt = grid.geoTransform;
    x = Math.floor((X - gt[0]) / gt[1]); y = Math.floor((Y - gt[3]) / gt[5]); given = `lon ${p.lon}, lat ${p.lat}`;
  } else {
    throw new Error("watershed requires params.pourPoint as { x, y } (pixel) or { lon, lat } (degrees)");
  }
  if (x < 0 || y < 0 || x >= grid.width || y >= grid.height) {
    throw new Error(`pourPoint ${given} is outside the DEM, which covers ${extentText(grid)}. Use a point on the DEM, or retrieve a DEM that covers it.`);
  }
  return { x, y };
}

// Safe scalar map for bandMath (replaces HydroLang's eval-based raster calculator).
// A result with no number (a division by zero, the log of zero or less) is NaN, which rasterOp
// writes as no-data: a 0 there would read as a value.
const SCALAR = {
  "+": (o) => (v) => v + o, "-": (o) => (v) => v - o, "*": (o) => (v) => v * o,
  "/": (o) => (v) => v / o, pow: (o) => (v) => v ** o,
  min: (o) => (v) => Math.min(v, o), max: (o) => (v) => Math.max(v, o),
  abs: () => (v) => Math.abs(v), log: () => (v) => (v > 0 ? Math.log(v) : NaN),
  clamp: (o) => (v) => Math.min(Math.max(v, o[0]), o[1]),
};
/** The ops that take no operand, and the one that takes a pair. */
const NO_OPERAND = new Set(["abs", "log"]);
const ARITH2 = { "+": (a, b) => a + b, "-": (a, b) => a - b, "*": (a, b) => a * b, "/": (a, b) => (b !== 0 ? a / b : NaN) };
const isNumber = (v) => typeof v === "number" && Number.isFinite(v);

/** "100 to 150" for a grid's values, for a message. */
function rangeText(values) {
  let min = Infinity, max = -Infinity;
  for (const v of values) if (Number.isFinite(v)) { if (v < min) min = v; if (v > max) max = v; }
  return Number.isFinite(min) ? `${min} to ${max}` : "nothing (every cell is no-data)";
}

/** bandMath's operand, checked for its op: a number, [low, high] for clamp, none for abs and log. */
function scalarOperand(op, operand) {
  if (NO_OPERAND.has(op)) return undefined;
  if (op === "clamp") {
    if (!Array.isArray(operand) || operand.length !== 2 || !operand.every(isNumber) || operand[0] > operand[1]) {
      throw new Error(`bandMath clamp requires params.operand as [low, high], e.g. [0, 100]; got ${JSON.stringify(operand)}`);
    }
    return operand;
  }
  if (!isNumber(operand)) throw new Error(`bandMath '${op}' requires params.operand as a number; got ${JSON.stringify(operand)}`);
  if (op === "/" && operand === 0) throw new Error("bandMath can't divide by 0");
  return operand;
}

// A NaN cell (no-data in a raster of ours) goes to HydroLang's fill as -Infinity, as it treats a
// -9999 border: NaN would break the order of its priority queue.
const hydrolangFill = rasterOp((g) => fillSinks(g.dem.map((v) => (Number.isNaN(v) ? -Infinity : v)), g.width, g.height), { carry: true, cost: "fill" });
const drainedFill = rasterOp((g) => fillAndDrain(g), { missing: true, cost: "drain" });

/** raster.watershed: HydroLang's, from the pour point as given or, with snap, moved onto the
 *  stream. */
function delineate(g, p) {
  const given = pourToPixel(p, g);
  const snapped = p.snap > 0 ? snapPour(g, given, p.snap) : null;
  const pour = snapped ? snapped.pour : given;
  const mask = watershed(g.dem, g.width, g.height, pour);
  let cells = 0, areaKm2 = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) { cells++; areaKm2 += cellAreaKm2(g, Math.floor(i / g.width)); }
  const area = Math.round(areaKm2 * 1e4) / 1e4;
  const drained = `${cells} cell(s), ${area} km², drain to pixel (${pour.x}, ${pour.y}).`;
  const note = snapped
    ? `${drained} The pour point was moved ${snapped.distanceM} m, from pixel (${given.x}, ${given.y}) to the cell with the highest flow accumulation within ${p.snap} m (${snapped.accumulation} cells).`
    : `${drained} The pour point is used as given (pass snap, e.g. 150 m, to move it onto the stream). Much smaller than the gauge's drainage area means the point missed the D8 stream cell, or flow stopped on a flat (fill the DEM with drainFlats: true).`;
  return {
    data: mask,
    summary: { pourPixel: pour, ...(snapped ? { snappedFrom: given, snapDistanceM: snapped.distanceM, accumulationAtPour: snapped.accumulation } : {}), cells, areaKm2: area, note },
  };
}
// Snapping computes the flow accumulation, so it needs that op's memory.
const plainWatershed = rasterOp(delineate, { cost: "d8" });
const snappedWatershed = rasterOp(delineate, { cost: "flow" });

export const geoprocessor = {
  bandMath: rasterOp((g, p) => {
    const factory = SCALAR[p.op];
    if (!factory) throw new Error(`bandMath requires params.op in ${Object.keys(SCALAR).join(",")} (+ params.operand)`);
    const fn = factory(scalarOperand(p.op, p.operand));
    const out = new Float32Array(g.dem.length);
    for (let i = 0; i < g.dem.length; i++) out[i] = fn(g.dem[i]);
    return out;
  }, { missing: true }),
  algebra: async ({ params, inputs }) => {
    if (!inputs.other) throw new Error("algebra requires a second raster (provide handleB)");
    const fn = ARITH2[params?.op];
    if (!fn) throw new Error(`algebra requires params.op in ${Object.keys(ARITH2).join(",")}`);
    const a = await decodeDem(inputs.data, { missing: true, cost: "d8" }), b = await decodeDem(inputs.other, { missing: true, cost: "d8" });
    // Cell i of one must be the same ground as cell i of the other.
    const differ = gridDifference(a, b);
    if (differ) {
      throw new Error(`algebra needs two rasters on the same grid, and ${differ}. Put handleB on this raster's grid with gdal.raster.reproject (like: this raster's handle).`);
    }
    const out = new Float32Array(a.dem.length);
    let valid = 0;
    for (let i = 0; i < out.length; i++) {
      const v = fn(a.dem[i], b.dem[i]);
      out[i] = Number.isFinite(v) ? v : NaN;
      if (Number.isFinite(v)) valid++;
    }
    const { bytes, descriptor } = await encodeRaster(out, a, { nodata: NaN });
    const summary = { ...descriptor, stats: gridStats(out, NaN) };
    if (!valid) addNote(summary, "Every cell of the result is no-data.");
    return { bytes, encoding: "binary", descriptor, summary };
  },
  mask: rasterOp((g, p) => {
    if (!isNumber(p.min) && !isNumber(p.max)) throw new Error("mask requires params.min, params.max or both: the range of values to keep");
    if (isNumber(p.min) && isNumber(p.max) && p.min > p.max) throw new Error(`mask's min (${p.min}) is above its max (${p.max})`);
    const min = p.min ?? -Infinity, max = p.max ?? Infinity;
    // `binary`: 1 in the range and 0 outside it, the 0/1 mask raster.vectorize traces. It is how
    // a continuous raster (elevation, slope) becomes a polygon of where it is in a range.
    if (p.binary && p.nodata !== undefined) throw new Error("mask with binary writes 0 in the cells outside the range; drop nodata");
    if (isNumber(p.nodata) && p.nodata >= (p.min ?? -Infinity) && p.nodata <= (p.max ?? Infinity)) {
      throw new Error(`mask's nodata (${p.nodata}) is inside the range kept, so kept cells of that value would read as no-data: give one outside it (e.g. -9999)`);
    }
    // Otherwise cells outside the range become no-data: NaN, or the number asked for, tagged as
    // the file's no-data value either way so later ops don't read it as a value.
    const nodata = p.binary ? 0 : isNumber(p.nodata) ? p.nodata : NaN;
    const out = new Float32Array(g.dem.length);
    let kept = 0;
    for (let i = 0; i < g.dem.length; i++) {
      const v = g.dem[i];
      if (v >= min && v <= max) { out[i] = p.binary ? 1 : v; kept++; } else out[i] = nodata;
    }
    const summary = { keptCells: kept, removedCells: out.length - kept };
    // A 0/1 mask has no missing cells: its 0 is a value, and isn't tagged.
    if (p.binary) return { data: out, nodata: null, summary: kept ? summary : { ...summary, note: `No cell is within the range: the raster's values run from ${rangeText(g.dem)}.` } };
    return { data: out, nodata, summary };
  }, { missing: true }),
  clipToPixelWindow: async ({ params, inputs }) => {
    const g = await decodeDem(inputs.data);
    const win = params?.window;
    if (!Array.isArray(win) || win.length !== 4) throw new Error("clip requires params.window: [minCol,minRow,maxCol,maxRow] (pixel)");
    const x0 = Math.max(0, Math.round(win[0])), y0 = Math.max(0, Math.round(win[1]));
    const x1 = Math.min(g.width, Math.round(win[2])), y1 = Math.min(g.height, Math.round(win[3]));
    const nw = x1 - x0, nh = y1 - y0;
    if (nw <= 0 || nh <= 0) throw new Error("clip window is empty");
    const out = new Float32Array(nw * nh);
    for (let r = 0; r < nh; r++) for (let c = 0; c < nw; c++) out[r * nw + c] = g.dem[(y0 + r) * g.width + (x0 + c)];
    const gt = g.geoTransform;
    const newGt = [gt[0] + x0 * gt[1] + y0 * gt[2], gt[1], gt[2], gt[3] + x0 * gt[4] + y0 * gt[5], gt[4], gt[5]];
    const { bytes, descriptor } = await encodeRaster(out, { width: nw, height: nh, geoTransform: newGt, srsWkt: g.srsWkt }, { nodata: g.nodata });
    return { bytes, encoding: "binary", descriptor, summary: { ...descriptor, stats: gridStats(out, g.nodata) } };
  },
  fillSinks: async (args) => {
    const drain = args.params?.drainFlats;
    if (drain !== undefined && typeof drain !== "boolean") throw new Error(`fillSinks drainFlats is true or false; got ${JSON.stringify(drain)}`);
    return drain ? drainedFill(args) : hydrolangFill(args);
  },
  flowDirection: rasterOp((g) => calculateD8(g.dem, g.width, g.height), { carry: true, cost: "d8" }),
  flowAccumulation: rasterOp((g) => flowAccumulation(g.dem, g.width, g.height), { carry: true, cost: "flow" }),
  streamExtract: rasterOp((g, p) => {
    const acc = flowAccumulation(g.dem, g.width, g.height);
    const thr = p.threshold ?? 1000;
    const out = new Float32Array(acc.length);
    let streamCells = 0, maxAccumulation = 0;
    for (let i = 0; i < acc.length; i++) {
      out[i] = acc[i] >= thr ? 1 : 0;
      streamCells += out[i];
      if (acc[i] > maxAccumulation) maxAccumulation = acc[i];
    }
    const summary = { threshold: thr, streamCells, maxAccumulation };
    if (!streamCells) {
      summary.note = `No cell reaches the threshold of ${thr} cells: the largest accumulation on this DEM is ${maxAccumulation} cells. Use a threshold below ${maxAccumulation}.`;
    }
    return { data: out, summary };
  }, { carry: true, cost: "flow" }),
  watershed: async (args) => {
    const snap = args.params?.snap;
    if (snap !== undefined && !(isNumber(snap) && snap >= 0)) throw new Error(`watershed snap is a distance in meters, 0 or more; got ${JSON.stringify(snap)}`);
    return snap > 0 ? snappedWatershed(args) : plainWatershed(args);
  },
  slope: rasterOp((g, p) => terrain("slope", g, p), { missing: true }),
  aspect: rasterOp((g, p) => terrain("aspect", g, p), { missing: true }),
  hillshade: rasterOp((g, p) => terrain("hillshade", g, p), { missing: true }),
  tri: rasterOp((g, p) => terrain("tri", g, p), { missing: true }),
  tpi: rasterOp((g, p) => terrain("tpi", g, p), { missing: true }),
  roughness: rasterOp((g, p) => terrain("roughness", g, p), { missing: true }),
  vectorize: async ({ params, inputs }) => {
    const g = await decodeDem(inputs.data);
    // It traces the 1-cells of a mask; a continuous raster (a DEM, a slope) would come back as
    // meaningless blocks.
    const other = g.dem.find((v) => !Number.isNaN(v) && v !== 0 && v !== 1);
    if (other !== undefined) {
      throw new Error(`vectorize needs a 0/1 mask (e.g. raster.watershed's or raster.streamExtract's output); this raster has other values (e.g. ${other}). Make a mask of the values to outline first: raster.mask with min and/or max, and binary: true.`);
    }
    const gj = traceBlockyPolygons(g.dem, g.width, g.height, g.geoTransform);
    // The polygons are in the raster's CRS. Say so in the GeoJSON (ours, not HydroLang's), or the
    // outline of a watershed on a UTM DEM reads as lon/lat when it is used as a cutline or buffered.
    const summary = { features: gj.features.length, geometryTypes: ["Polygon"], bbox: null, properties: ["id"] };
    if (gj.features.length) {
      const b = [Infinity, Infinity, -Infinity, -Infinity];
      for (const f of gj.features) for (const [x, y] of f.geometry.coordinates[0]) { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y); }
      summary.bbox = b;
    }
    if (g.crs) setGeojsonCrs(gj, g.crs);
    else if (g.srsWkt) addNote(summary, "The raster's CRS has no EPSG code, so the polygons carry no CRS: their coordinates are in the raster's CRS, not lon/lat.");
    return {
      bytes: Buffer.from(JSON.stringify(gj), "utf8"),
      encoding: "json",
      descriptor: { kind: "vector", dtype: "application/geo+json", features: gj.features.length, crs: g.crs },
      summary,
    };
  },
};
