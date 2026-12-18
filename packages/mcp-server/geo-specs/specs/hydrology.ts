// Hydrology ops: DEM → filled DEM → flow → streams / watershed → polygon.
// Inputs are the generated valleys in geo-specs/data (generate/dems.mjs):
// a 21x21 V-shaped valley, 30 m UTM cells, whose every cell drains to an outlet at the middle of
// the bottom edge (column 10, row 20); the same valley with a closed 3x3 pit on the channel
// (rows and columns 9-11, 5 m deep); and the valley in geographic coordinates. The right answers
// follow from that construction.

import { HYDROLANG_KEPT, type GeoOpSpec, type Output } from "../lib/spec.ts";

const W = 21, H = 21, CELLS = W * H;
const OUTLET = { x: 10, y: 20 };
const at = (o: Output, x: number, y: number) => Number(o.raster!.values[y * o.raster!.width + x]);
const all = (o: Output) => Array.from(o.raster!.values as ArrayLike<number>, Number);
const PIT = (x: number, y: number) => x >= 9 && x <= 11 && y >= 9 && y <= 11;
/** Elevation of the valley at a cell (generate/dems.mjs). */
const valley = (x: number, y: number) => 100 + 3 * Math.abs(x - 10) + (20 - y);
/** The lowest point the pit spills over: the channel cell below it, (10, 12). */
const SPILL = valley(10, 12);

const filledPit = { op: "raster.fillSinks", input: "valley-pit-utm.tif" };
/** The same with drainFlats: the filled pit tilted toward its spill point (ours, opt-in). */
const drainedPit = { op: "raster.fillSinks", params: { drainFlats: true }, input: "valley-pit-utm.tif" };
/** The outlet cell's centre, (620315, 4614385) in UTM 15N, in degrees (GDAL inverse transform). */
const OUTLET_LONLAT = { lon: -91.554643, lat: 41.6721451 };

/** valley-nodata-utm.tif's 2-cell border of -9999, tagged as no-data. */
const NODATA_DEM = "valley-nodata-utm.tif";
const BORDER = (x: number, y: number) => x < 2 || y < 2 || x > W - 3 || y > H - 3;
/** The border comes out as no-data (NaN, tagged), and every other cell has a value. Before, the
 *  HydroLang ops gave the -9999 cells values, untagged, which the next op read as data. */
function borderIsNoData(o: Output): string | null {
  if (!Number.isNaN(Number(o.raster!.nodata))) return `the output tags ${o.raster!.nodata} as no-data, expected NaN`;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const v = at(o, x, y);
    if (BORDER(x, y) !== Number.isNaN(v)) return `(${x}, ${y}) is ${v}${BORDER(x, y) ? ", expected no-data" : ", expected a value"}`;
  }
  return null;
}
const noDataCase = (params: Record<string, unknown> = {}) => ({
  id: "no-data-stays-no-data",
  desc: "a DEM's -9999 border, tagged as no-data, comes out as no-data, not as values the next op reads",
  input: NODATA_DEM,
  params,
  expect: "ok" as const,
  check: borderIsNoData,
});

/** Every cell but the outlet has a flow direction (no cell where water stops). */
function everyCellDrains(o: Output): string | null {
  const stuck = all(o).map((v, i) => [v, i] as const).filter(([v, i]) => v === 0 && i !== OUTLET.y * W + OUTLET.x);
  return stuck.length ? `${stuck.length} cell(s) have no flow direction, e.g. (${stuck[0][1] % W}, ${Math.floor(stuck[0][1] / W)})` : null;
}

export const HYDROLOGY: GeoOpSpec[] = [
  {
    id: "raster.fillSinks",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs fillSinks (priority flood, from HydroLang)",
    consumes: "a DEM (elevations), any CRS",
    produces: "a DEM in the input's units, with every closed depression raised to its spill elevation",
    params: [
      { name: "drainFlats", type: "boolean", default: false, example: true, wrongValue: "yes", misspelling: "drain_flats", note: "no-data outside the DEM; flats tilted toward their outlets" },
    ],
    baseline: {
      input: "valley-utm.tif",
      params: {},
      check: (o) => (all(o).every((v, i) => v === valley(i % W, Math.floor(i / W))) ? null : "a DEM without depressions changed"),
    },
    cases: [
      {
        id: "fills-the-pit-to-its-spill-level",
        desc: "the 3x3 pit rises to the spill elevation (108 m); nothing else changes and nothing goes down",
        input: "valley-pit-utm.tif",
        expect: "ok",
        check: (o) => {
          for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
            const want = PIT(x, y) ? Math.max(valley(x, y) - 5, SPILL) : valley(x, y);
            if (Math.abs(at(o, x, y) - want) > 1e-4) return `(${x}, ${y}): ${at(o, x, y)}, expected ${want}`;
          }
          return null;
        },
      },
      noDataCase(),
      { ...noDataCase({ drainFlats: true }), id: "no-data-stays-no-data-drained", desc: "with drainFlats, the -9999 border is no-data too: outside the DEM" },
      {
        id: "drain-flats-tilts-the-filled-pit",
        desc: "with drainFlats the pit fills to the spill elevation and slopes by millimetres toward it; nothing else changes",
        input: "valley-pit-utm.tif",
        params: { drainFlats: true },
        expect: "ok",
        check: (o) => {
          for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
            const want = PIT(x, y) ? Math.max(valley(x, y) - 5, SPILL) : valley(x, y);
            const rise = at(o, x, y) - want;
            if (rise < -1e-4 || rise > 0.01) return `(${x}, ${y}): ${at(o, x, y)}, expected ${want} plus at most 0.01`;
          }
          return null;
        },
      },
      {
        id: "a-gridded-file-straight-in",
        desc: "a NetCDF file's handle is refused, pointing to raster.extractGrid, not run on whatever GDAL reads first",
        input: { grid: "storm.nc" },
        expect: "reject",
        mentions: /raster\.fillSinks reads a GeoTIFF, and this handle is a NetCDF-4 file\..*raster\.extractGrid/s,
      },
    ],
  },
  {
    id: "raster.flowDirection",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs calculateD8 (from HydroLang)",
    consumes: "a DEM with sinks filled (raster.fillSinks)",
    produces: "D8 flow direction codes, ESRI convention: 1 E, 2 SE, 4 S, 8 SW, 16 W, 32 NW, 64 N, 128 NE; 0 = no outflow",
    params: [],
    baseline: {
      input: "valley-utm.tif",
      params: {},
      check: (o) => {
        if (at(o, 10, 5) !== 4) return `channel cell (10, 5) flows ${at(o, 10, 5)}, expected 4 (south)`;
        if (at(o, 3, 5) !== 1 && at(o, 3, 5) !== 2) return `west wall (3, 5) flows ${at(o, 3, 5)}, expected toward the channel (1 E or 2 SE)`;
        return everyCellDrains(o);
      },
    },
    cases: [
      {
        id: "filled-flat-still-drains",
        desc: "after fillSinks the pit is a flat; water must still cross it to the outlet",
        input: filledPit,
        expect: "ok",
        check: everyCellDrains,
        known: `${HYDROLANG_KEPT}: flats get code 0 (priority flood fills to an exact flat; D8 gives flat cells no direction)`,
      },
      {
        id: "drained-flat-drains",
        desc: "after fillSinks with drainFlats every cell has a direction",
        input: drainedPit,
        expect: "ok",
        check: everyCellDrains,
      },
      noDataCase(),
    ],
  },
  {
    id: "raster.flowAccumulation",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs flowAccumulation (D8, from HydroLang)",
    consumes: "a DEM with sinks filled (raster.fillSinks), not a flow direction raster: it derives directions itself",
    produces: "number of cells draining through each cell, itself included",
    params: [],
    baseline: {
      input: "valley-utm.tif",
      params: {},
      check: (o) => (at(o, OUTLET.x, OUTLET.y) === CELLS ? null : `outlet accumulates ${at(o, OUTLET.x, OUTLET.y)} cells, expected all ${CELLS}`),
    },
    cases: [
      {
        id: "filled-pit-passes-its-flow-on",
        desc: "with the pit filled, every cell still reaches the outlet",
        input: filledPit,
        expect: "ok",
        check: (o) => (at(o, OUTLET.x, OUTLET.y) === CELLS ? null : `outlet accumulates ${at(o, OUTLET.x, OUTLET.y)} cells, expected all ${CELLS}`),
        known: `${HYDROLANG_KEPT}: flow stops on the filled flat (see raster.flowDirection filled-flat-still-drains)`,
      },
      {
        id: "drained-pit-passes-its-flow-on",
        desc: "with the pit filled with drainFlats, every cell reaches the outlet",
        input: drainedPit,
        expect: "ok",
        check: (o) => (at(o, OUTLET.x, OUTLET.y) === CELLS ? null : `outlet accumulates ${at(o, OUTLET.x, OUTLET.y)} cells, expected all ${CELLS}`),
      },
      {
        id: "refuses-a-flow-direction-raster",
        desc: "given raster.flowDirection's output (codes, not elevations), it refuses instead of treating codes as heights",
        input: { op: "raster.flowDirection", input: "valley-utm.tif" },
        expect: "reject",
        mentions: /raster\.flowDirection's output.*Pass the raster it was made from instead: ws:\/\//s,
      },
      noDataCase(),
    ],
  },
  {
    id: "raster.streamExtract",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs streamExtract",
    consumes: "a DEM with sinks filled (raster.fillSinks)",
    produces: "a 0/1 raster: 1 where at least `threshold` cells drain through",
    params: [
      { name: "threshold", type: "number", default: 1000, units: "cells", example: 15, wrongValue: -5, misspelling: "treshold", note: "cells, not area: at 30 m, 1000 cells is 0.9 km²" },
    ],
    baseline: {
      input: "valley-utm.tif",
      params: { threshold: 15 },
      check: (o) => {
        if (!all(o).every((v) => v === 0 || v === 1)) return "values other than 0 and 1";
        if (at(o, OUTLET.x, OUTLET.y) !== 1) return "the outlet isn't on the stream";
        if (at(o, 0, 0) !== 0) return "a corner cell is on the stream";
        return null;
      },
    },
    cases: [
      {
        id: "threshold-above-every-cell",
        desc: "a threshold no cell reaches (the default 1000 on this 441-cell DEM) says so instead of returning an empty network silently",
        input: "valley-utm.tif",
        expect: "ok",
        params: {},
        check: (o) => (/No cell reaches the threshold of 1000 cells: the largest accumulation on this DEM is 441/.test(o.text) ? null : `no note naming the largest accumulation: ${o.text.slice(0, 200)}`),
      },
      noDataCase({ threshold: 15 }),
    ],
  },
  {
    id: "raster.watershed",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs watershed + pourToPixel",
    consumes: "a DEM with sinks filled (raster.fillSinks)",
    produces: "a 0/1 mask: 1 for every cell draining to the pour point",
    params: [
      { name: "pourPoint", type: "object", required: true, example: { x: 10, y: 20 }, wrongValue: "10,20", misspelling: "pour_point", note: "pixel {x, y}, or {lon, lat} in degrees" },
      { name: "snap", type: "number", default: 0, units: "metres", example: 100, wrongValue: -5, misspelling: "snapp", note: "move the point to the highest accumulation within this distance" },
    ],
    baseline: {
      input: "valley-utm.tif",
      params: { pourPoint: OUTLET },
      check: (o) => (all(o).filter((v) => v === 1).length === CELLS ? null : `${all(o).filter((v) => v === 1).length} cells in the watershed, expected all ${CELLS}`),
    },
    cases: [
      {
        id: "lonlat-pour-point-on-a-projected-dem",
        desc: "a {lon, lat} pour point on a UTM DEM is projected to the DEM's CRS before it's placed",
        input: "valley-utm.tif",
        params: { pourPoint: OUTLET_LONLAT },
        expect: "ok",
        check: (o) => (all(o).filter((v) => v === 1).length === CELLS ? null : `${all(o).filter((v) => v === 1).length} cells, expected ${CELLS}: the point wasn't projected onto the DEM`),
      },
      {
        id: "lonlat-pour-point-on-a-geographic-dem",
        desc: "the outlet's {lon, lat} on the geographic copy delineates the whole valley",
        input: "valley-wgs84.tif",
        params: { pourPoint: { lon: -91.6 + 0.0003 * 10.5, lat: 41.7 - 0.0003 * 20.5 } },
        expect: "ok",
        check: (o) => (all(o).filter((v) => v === 1).length === CELLS ? null : `${all(o).filter((v) => v === 1).length} cells, expected ${CELLS}`),
      },
      {
        id: "pour-point-outside-the-dem",
        desc: "a pour point off the DEM is refused, not moved to the nearest edge",
        input: "valley-utm.tif",
        params: { pourPoint: { x: 40, y: 50 } },
        expect: "reject",
        mentions: /outside/i,
      },
      {
        id: "pour-point-snapped-to-the-channel",
        desc: "a pour point one cell off the channel (a gauge's coordinates rarely sit on the D8 stream) still gives the basin",
        input: "valley-utm.tif",
        params: { pourPoint: { x: 9, y: 20 } },
        expect: "ok",
        check: (o) => (all(o).filter((v) => v === 1).length === CELLS ? null : `${all(o).filter((v) => v === 1).length} cells, expected ${CELLS}: the point wasn't snapped to the channel`),
        known: `${HYDROLANG_KEPT}: no snapping to the highest-accumulation cell nearby`,
      },
      {
        id: "pour-point-snapped-with-snap",
        desc: "the same point with snap: 100 (m) moves 30 m onto the channel, and the reply says so",
        input: "valley-utm.tif",
        params: { pourPoint: { x: 9, y: 20 }, snap: 100 },
        expect: "ok",
        check: (o) => {
          const n = all(o).filter((v) => v === 1).length;
          if (n !== CELLS) return `${n} cells, expected ${CELLS}`;
          return /moved 30 m, from pixel \(9, 20\)/.test(o.text) ? null : `the reply doesn't say where the point moved: ${o.text.slice(0, 200)}`;
        },
      },
      {
        id: "area-in-us-feet",
        desc: "on a DEM in US survey feet (100 ft cells) the area is 441 cells of 929 m², 0.4097 km², not 4.41 km² as if the cells were 100 m",
        input: "valley-ftus.tif",
        params: { pourPoint: OUTLET },
        expect: "ok",
        check: (o) => (/441 cell\(s\), 0\.4097 km²/.test(o.text) ? null : `area not 0.4097 km²: ${o.text.slice(0, 200)}`),
      },
    ],
  },
  {
    id: "raster.vectorize",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs traceBlockyPolygons (from HydroLang)",
    consumes: "a 0/1 mask (e.g. raster.watershed's output)",
    produces: "polygons of the 1-cells, GeoJSON in the raster's CRS",
    params: [],
    baseline: {
      input: { op: "raster.watershed", params: { pourPoint: OUTLET }, input: "valley-utm.tif" },
      params: {},
      check: (o) => {
        const feats = o.geojson?.features ?? [];
        if (!feats.length) return "no polygons";
        const area = feats.reduce((s: number, f: any) => s + polygonArea(f.geometry), 0);
        const want = CELLS * 30 * 30;
        return Math.abs(area - want) <= 1e-6 * want ? null : `polygon area ${area} m², expected ${want} (441 cells of 30 m)`;
      },
    },
    cases: [
      {
        id: "refuses-a-continuous-raster",
        desc: "a DEM (continuous values) isn't a mask; tracing it would be meaningless",
        input: "valley-utm.tif",
        expect: "reject",
        // And it says how to get one from this raster.
        mentions: /0\/1 mask.*raster\.mask with min and\/or max, and binary: true/is,
      },
      {
        id: "outlines-a-range-of-a-continuous-raster",
        desc: "the DEM masked to 140 m and above (raster.mask, binary) traces as the valley's two top corners",
        input: { op: "raster.mask", params: { min: 140, binary: true }, input: "valley-utm.tif" },
        expect: "ok",
        check: (o) => {
          const feats = o.geojson?.features ?? [];
          let cells = 0;
          for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (valley(x, y) >= 140) cells++;
          const area = feats.reduce((s: number, f: any) => s + polygonArea(f.geometry), 0);
          if (feats.length !== 2) return `${feats.length} polygon(s), expected 2 (one per corner)`;
          return Math.abs(area - cells * 900) <= 1e-6 * cells * 900 ? null : `polygon area ${area} m², expected ${cells * 900} (${cells} cells of 30 m)`;
        },
      },
    ],
  },
];

/** Planar area of a GeoJSON Polygon or MultiPolygon (outer rings minus holes), in CRS units². */
function polygonArea(g: any): number {
  const ring = (r: number[][]) => Math.abs(r.reduce((s, p, i) => s + p[0] * r[(i + 1) % r.length][1] - r[(i + 1) % r.length][0] * p[1], 0)) / 2;
  const poly = (rings: number[][][]) => ring(rings[0]) - rings.slice(1).reduce((s, h) => s + ring(h), 0);
  if (g.type === "Polygon") return poly(g.coordinates);
  if (g.type === "MultiPolygon") return g.coordinates.reduce((s: number, p: number[][][]) => s + poly(p), 0);
  return 0;
}
