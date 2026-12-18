// Terrain ops: slope, aspect, hillshade, TRI, TPI, roughness.
// Inputs are the generated valleys in geo-specs/data (generate/dems.mjs): 21x21 cells, walls
// falling 3 m per cell to the centre column, which falls 1 m per row to the bottom edge. On the
// 30 m UTM grid every answer follows from that. On the lon/lat copy the cells
// are 0.0003 degrees, and their ground size is PROJ's: cell (3, 5) is
// 24.9665 m wide and 33.3125 m high (its mid-lines in EPSG:32615, PROJ through GDAL 3.12.3).

import { type GeoOpSpec, type Output } from "../lib/spec.ts";

const DEG = 180 / Math.PI;
const at = (o: Output, x: number, y: number) => Number(o.raster!.values[y * o.raster!.width + x]);
const all = (o: Output) => Array.from(o.raster!.values as ArrayLike<number>, Number);
const near = (got: number, want: number, tol: number, what: string) => (Math.abs(got - want) <= tol ? null : `${what}: ${got}, expected ${want} (within ${tol})`);

/** A cell on the west wall, and one on the channel. */
const WALL = { x: 3, y: 5 }, CHANNEL = { x: 10, y: 5 };
/** Ground size of the lon/lat valley's cell (3, 5), in metres (see the header). */
const LONLAT_CELL = { cw: 24.9665, ch: 33.3125 };

const UTM_SLOPE = Math.atan(Math.hypot(3 / 30, 1 / 30)) * DEG; // 6.0173
const LONLAT_SLOPE = Math.atan(Math.hypot(3 / LONLAT_CELL.cw, 1 / LONLAT_CELL.ch)) * DEG; // 7.0603

/** Brightness of a west-wall cell (falling 3 m per cell east, 1 m per cell south) under a sun at
 *  `azimuth`, `altitude`, for cells `cw` by `ch` metres: the standard hillshade equation. */
function wallShade(cw: number, ch: number, azimuth = 315, altitude = 45): number {
  const dzdx = -3 / cw, dzdy = -1 / ch, zenith = (90 - altitude) / DEG, az = (360 - azimuth + 90) / DEG;
  const slope = Math.atan(Math.hypot(dzdx, dzdy)), aspect = Math.atan2(dzdy, -dzdx);
  return 255 * (Math.cos(zenith) * Math.cos(slope) + Math.sin(zenith) * Math.sin(slope) * Math.cos(az - aspect));
}

const DEM = "a DEM: elevations in metres, in any CRS";
const NODATA_DEM = "valley-nodata-utm.tif";

/** On the DEM with a no-data border: no-data stays no-data, the cells beside it are no-data,
 *  and a cell clear of it has the value `want`. */
const besideNoData = (want: number, tol = 1e-3) => (o: Output) => {
  if (!Number.isNaN(at(o, 0, 0))) return `the no-data cell (0, 0) came out as ${at(o, 0, 0)}`;
  if (!Number.isNaN(at(o, 2, 5))) return `cell (2, 5), beside no-data, came out as ${at(o, 2, 5)}: -9999 was read as an elevation`;
  if (!Number.isNaN(Number(o.raster!.nodata))) return `the output tags ${o.raster!.nodata} as no-data, expected NaN`;
  return near(at(o, 5, 5), want, tol, "cell (5, 5), clear of the border");
};

const refusesCodes = {
  id: "refuses-a-flow-direction-raster",
  desc: "given raster.flowDirection's output (codes, not elevations), it refuses instead of treating codes as heights",
  input: { op: "raster.flowDirection", input: "valley-utm.tif" },
  expect: "reject" as const,
  mentions: /raster\.flowDirection's output.*Pass the raster it was made from instead: ws:\/\//s,
};

export const TERRAIN: GeoOpSpec[] = [
  {
    id: "raster.slope",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs terrain (Horn's method) + cellMetres",
    consumes: DEM,
    produces: "slope in degrees, 0 (flat) to 90",
    params: [],
    baseline: { input: "valley-utm.tif", params: {}, check: (o) => near(at(o, WALL.x, WALL.y), UTM_SLOPE, 1e-3, "wall slope") },
    cases: [
      {
        id: "lonlat-dem-in-metres",
        desc: "on a lon/lat DEM the cell size is the ground distance, not 0.0003 (which gives 90 degrees everywhere)",
        input: "valley-wgs84.tif",
        expect: "ok",
        check: (o) => near(at(o, WALL.x, WALL.y), LONLAT_SLOPE, LONLAT_SLOPE * 0.005, "wall slope") ?? (Math.max(...all(o)) < 15 ? null : `steepest cell is ${Math.max(...all(o))} degrees`),
      },
      { id: "no-data-is-not-an-elevation", desc: "a -9999 border stays no-data and doesn't steepen the cells beside it", input: NODATA_DEM, expect: "ok", check: besideNoData(UTM_SLOPE) },
      {
        id: "reply-says-what-the-raster-holds",
        desc: "the reply gives the range, units and mean of the slopes, and how many cells have none",
        expect: "ok",
        check: (o) => (/Values 0\.95\d* to 6\.017\d* \(degrees\), mean 5\.5\d*; 441 cells, none no-data\./.test(o.text) ? null : `the reply doesn't describe the values: ${o.text.slice(0, 200)}`),
      },
      {
        id: "reply-counts-no-data",
        desc: "on the DEM with a no-data border, the reply counts the border and the ring of cells beside it",
        input: NODATA_DEM,
        expect: "ok",
        check: (o) => (/441 cells, 216 no-data\./.test(o.text) ? null : `the reply doesn't count the no-data cells: ${o.text.slice(0, 200)}`),
      },
      { id: "not-a-session", desc: "a session id that isn't one is refused before the op runs", session: "not-a-session", expect: "reject", mentions: /'not-a-session' isn't a session of this workspace/ },
      refusesCodes,
    ],
  },
  {
    id: "raster.aspect",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs terrain (Horn's method) + cellMetres",
    consumes: DEM,
    produces: "the direction each cell faces downslope, degrees clockwise from north; no-data for a flat cell",
    params: [],
    baseline: {
      input: "valley-utm.tif",
      params: {},
      // The west wall falls 3 east for every 1 south: east-south-east, 90 + atan(1/3).
      check: (o) => near(at(o, WALL.x, WALL.y), 90 + Math.atan(1 / 3) * DEG, 1e-3, "wall aspect") ?? near(at(o, CHANNEL.x, CHANNEL.y), 180, 1e-3, "channel aspect (south)"),
    },
    cases: [
      {
        id: "lonlat-dem-in-metres",
        desc: "on a lon/lat DEM, cells are narrower than they are tall, which turns the downslope direction",
        input: "valley-wgs84.tif",
        expect: "ok",
        check: (o) => near(at(o, WALL.x, WALL.y), 90 + Math.atan((1 / LONLAT_CELL.ch) / (3 / LONLAT_CELL.cw)) * DEG, 0.1, "wall aspect"),
      },
      { id: "no-data-is-not-an-elevation", desc: "a -9999 border stays no-data", input: NODATA_DEM, expect: "ok", check: besideNoData(90 + Math.atan(1 / 3) * DEG) },
      {
        id: "flat-cell-is-no-data",
        desc: "a level DEM (the valley times 0) faces no direction: every cell no-data, not -1, which a zone's mean would count",
        input: { op: "raster.bandMath", params: { op: "*", operand: 0 }, input: "valley-utm.tif" },
        expect: "ok",
        check: (o) => (Array.from(o.raster!.values as ArrayLike<number>, Number).every(Number.isNaN) ? null : `a flat cell is ${at(o, 5, 5)}`),
      },
      refusesCodes,
    ],
  },
  {
    id: "raster.hillshade",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs terrain (hillshade) + cellMetres",
    consumes: DEM,
    produces: "brightness, 0 (in shadow) to 255 (facing the sun)",
    params: [
      { name: "azimuth", type: "number", default: 315, units: "degrees", example: 135, wrongValue: 400, misspelling: "azimut", note: "clockwise from north; 0 to 360" },
      { name: "altitude", type: "number", default: 45, units: "degrees", example: 30, wrongValue: 400, misspelling: "altitud", note: "above the horizon; 0 to 90" },
    ],
    baseline: { input: "valley-utm.tif", params: {}, check: (o) => near(at(o, WALL.x, WALL.y), wallShade(30, 30), 0.01, "wall brightness") },
    cases: [
      {
        id: "sun-from-the-south-east",
        desc: "azimuth 135, altitude 30: the east-south-east facing wall is brighter than under the default north-west sun",
        params: { azimuth: 135, altitude: 30 },
        expect: "ok",
        check: (o) => near(at(o, WALL.x, WALL.y), wallShade(30, 30, 135, 30), 0.01, "wall brightness"),
      },
      {
        id: "lonlat-dem-in-metres",
        desc: "on a lon/lat DEM the relief is lit (read in degrees every cell is a cliff, and comes out 0)",
        input: "valley-wgs84.tif",
        expect: "ok",
        check: (o) => near(at(o, WALL.x, WALL.y), wallShade(LONLAT_CELL.cw, LONLAT_CELL.ch), 1, "wall brightness"),
      },
      { id: "no-data-is-not-an-elevation", desc: "a -9999 border stays no-data", input: NODATA_DEM, expect: "ok", check: besideNoData(wallShade(30, 30), 0.01) },
      refusesCodes,
    ],
  },
  {
    id: "raster.tri",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs terrain (tri)",
    consumes: DEM,
    produces: "mean absolute elevation difference between a cell and its 8 neighbours, in the DEM's units",
    params: [],
    // Wall neighbours differ by 4, 3, 2, 1, 1, 2, 3, 4 m: mean 2.5.
    baseline: { input: "valley-utm.tif", params: {}, check: (o) => near(at(o, WALL.x, WALL.y), 2.5, 1e-6, "wall TRI") },
    cases: [
      { id: "lonlat-dem", desc: "elevation differences don't depend on the CRS", input: "valley-wgs84.tif", expect: "ok", check: (o) => near(at(o, WALL.x, WALL.y), 2.5, 1e-6, "wall TRI") },
      { id: "no-data-is-not-an-elevation", desc: "a -9999 border doesn't give ruggedness in the thousands", input: NODATA_DEM, expect: "ok", check: besideNoData(2.5, 1e-6) },
      refusesCodes,
    ],
  },
  {
    id: "raster.tpi",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs terrain (tpi)",
    consumes: DEM,
    produces: "a cell's elevation minus the mean of its 8 neighbours, in the DEM's units",
    params: [],
    baseline: {
      input: "valley-utm.tif",
      params: {},
      // A wall cell sits on a plane: 0. A channel cell's neighbours average 2.25 m above it.
      check: (o) => near(at(o, WALL.x, WALL.y), 0, 1e-4, "wall TPI") ?? near(at(o, CHANNEL.x, CHANNEL.y), -2.25, 1e-4, "channel TPI"),
    },
    cases: [
      { id: "no-data-is-not-an-elevation", desc: "a -9999 border stays no-data", input: NODATA_DEM, expect: "ok", check: besideNoData(0, 1e-4) },
      refusesCodes,
    ],
  },
  {
    id: "raster.roughness",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs terrain (roughness)",
    consumes: DEM,
    produces: "the highest minus the lowest elevation in a cell's 3x3 neighbourhood, in the DEM's units",
    params: [],
    baseline: {
      input: "valley-utm.tif",
      params: {},
      check: (o) => near(at(o, WALL.x, WALL.y), 8, 1e-6, "wall roughness") ?? near(at(o, CHANNEL.x, CHANNEL.y), 5, 1e-6, "channel roughness"),
    },
    cases: [
      { id: "no-data-is-not-an-elevation", desc: "a -9999 border doesn't give roughness of 10,000 m", input: NODATA_DEM, expect: "ok", check: besideNoData(8, 1e-6) },
      refusesCodes,
    ],
  },
];
