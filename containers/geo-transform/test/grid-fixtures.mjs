// The gridded-file fixtures in test/data: one small storm in NetCDF4, NetCDF3,
// Zarr v2 and GRIB2, written by test/generate/grids.py with each format's reference library.
// This file holds the numbers the storm was built from, so a test states its answer.

import { readFile } from "node:fs/promises";

/** 6 columns by 4 rows of 0.5 degree cells over lon -93..-90, lat 40..42; three hourly steps. */
export const STORM = {
  nt: 3, rows: 4, cols: 6, cell: 0.5,
  /** Cell edges, [minLon, minLat, maxLon, maxLat]. */
  bbox: [-93, 40, -90, 42],
  times: ["2024-06-01T00:00:00Z", "2024-06-01T01:00:00Z", "2024-06-01T02:00:00Z"],
  /** The one missing precip value: step 1, row 1, column 2. */
  missing: { t: 1, row: 1, col: 2 },
  /** Centre of the cell at (row, col): rows count from the north, columns from the west. */
  centre: (row, col) => ({ lat: 41.75 - 0.5 * row, lon: -92.75 + 0.5 * col }),
  /** precip in mm at step t; NaN at the missing cell. */
  precip: (t, row, col) => (t === 1 && row === 1 && col === 2 ? NaN : 100 * t + 10 * row + col),
  /** temp in K at step t. */
  temp: (t, row, col) => 280 + t + 0.5 * row + 0.25 * col,
};

/** The fixture files. NetCDF4 stores latitude south first, the others north first; GRIB2 stores
 *  longitude as 0 to 360 and names its variables by parameter, not "precip" and "temp". */
export const STORM_FILES = {
  netcdf4: "storm.nc",
  netcdf3: "storm-classic.nc",
  zarr: "storm.zarr.zip",
  grib2: "storm.grib2",
};

export const stormPath = (format) => new URL(`./data/${STORM_FILES[format]}`, import.meta.url).pathname;
export const stormBytes = (format) => readFile(new URL(`./data/${STORM_FILES[format]}`, import.meta.url));

/** Two variables on two time axes, on the storm's grid (clocks.nc, clocks.zarr.zip): precip on
 *  eight hourly steps, soil on four three-hourly ones, both from 2024-06-01T00:00Z. */
export const CLOCKS = {
  files: { netcdf4: "clocks.nc", zarr: "clocks.zarr.zip" },
  hour: (h) => `2024-06-01T0${h}:00:00Z`,
  /** precip in mm at hourly step t. */
  precip: (t, row, col) => 100 * t + 10 * row + col,
  /** soil in kg m-2 at three-hourly step k. */
  soil: (k, row, col) => 1000 * k + 10 * row + col,
};

/** A Lambert conformal grid (lcc.nc, lcc.zarr.zip): the 8 by 6 cells of 3 km of lambert.grib2,
 *  whose JSON gives each cell's latitude and longitude from ecCodes. Two hourly steps; cell k,
 *  counted from the south-west, holds 1000 + k + 100 t. */
export const LCC = {
  files: { netcdf4: "lcc.nc", zarr: "lcc.zarr.zip" },
  nx: 8, ny: 6, cell: 3000,
  proj: "+proj=lcc +lat_1=38.5 +lat_2=38.5 +lat_0=38.5 +lon_0=262.5 +R=6371229 +units=m +no_defs",
  first: { lat: 41.5, lon: -91.6 },
  times: ["2024-06-01T00:00:00Z", "2024-06-01T01:00:00Z"],
  value: (t, k) => 1000 + k + 100 * t,
};

/** A grid over the North Pole (polar.nc): 21 by 21 cells of 100 km on a plane touching the globe
 *  at the pole, cell (10, 10) on the pole. Cell (j, i) holds 100 j + i. Rows 2 to 4 of columns
 *  14 to 17 have no latitude or longitude. */
export const POLAR = {
  n: 21, cell: 100,
  centre(j, i) {
    const x = (i - 10) * 100, y = (j - 10) * 100;
    return { lat: 90 - (Math.hypot(x, y) / 6371.0088) * (180 / Math.PI), lon: (Math.atan2(y, x) * 180) / Math.PI };
  },
  masked: (j, i) => j >= 2 && j <= 4 && i >= 14 && i <= 17,
  value: (j, i) => 100 * j + i,
};

export const fixtureBytes = (name) => readFile(new URL(`./data/${name}`, import.meta.url));

/** A small geogrid in NetCDF's 64-bit offset format (geogrid.nc), laid out as WPS writes
 *  geo_em files: the gridded fields on the record dimension Time, two records, and three fixed
 *  variables of other types. The grid is in its global attributes alone: Lambert conformal, 1 km
 *  cells on WRF's sphere, centred away from the projection's origin. XLAT_M and XLONG_M hold
 *  pyproj's latitude and longitude of each cell centre. In the other fields a value names its
 *  cell: t is the record, m the month, j the row and i the column as stored (j from the south). */
export const GEOGRID = {
  nt: 2, nm: 3, ny: 5, nx: 7, dx: 1000,
  centre: { lat: 41.6, lon: -91.5 },
  proj: "+proj=lcc +lat_1=30 +lat_2=60 +lat_0=40 +lon_0=-97 +x_0=0 +y_0=0 +a=6370000 +b=6370000 +units=m +no_defs",
  times: ["2000-01-01_00:00:00", "2000-01-02_00:00:00"],
  luIndex: (t, j, i) => 10000 * t + 100 * j + i,
  greenfrac: (t, m, j, i) => 10000 * t + 1000 * m + 100 * j + i,
  soilcat: (t, j, i) => -(10000 * t + 100 * j + i),
  /** On the staggered columns: nx + 1 of them. */
  xlatU: (j, i) => 0.5 * (100 * j + i),
  slopecat: (j, i) => 100 * j + i,
  mask: (j, i) => (j === 0 && i === 0 ? -1 : (j + i) % 2),
  hgt: (j, i) => 100 + 0.125 * (100 * j + i),
};

/** A curvilinear grid turned 25 degrees from north with its columns stretched (rotated.nc,
 *  rotated.zarr.zip): 12 rows by 16 columns placed by two-dimensional lat and lon arrays, two
 *  hourly steps. Row j and column i are counted as stored; cell (j, i) at step t holds
 *  10000 t + 100 j + i, so a value names the cell it came from. */
export const ROTATED = {
  files: { netcdf4: "rotated.nc", zarr: "rotated.zarr.zip" },
  nt: 2, ny: 12, nx: 16,
  times: ["2024-06-01T00:00:00Z", "2024-06-01T01:00:00Z"],
  /** The centre of cell (j, i). */
  centre(j, i) {
    const a = (25 * Math.PI) / 180, u = 0.1 * i * (1 + 0.01 * i), v = 0.08 * j;
    return { lat: 40 + u * Math.sin(a) + v * Math.cos(a), lon: -93 + u * Math.cos(a) - v * Math.sin(a) };
  },
  value: (t, j, i) => 10000 * t + 100 * j + i,
};
