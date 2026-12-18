// NOAA Analysis of Record for Calibration (AORC) v1.1, 1 km hourly forcing for CONUS, read
// in place from the AWS Zarr stores (registry.opendata.aws/noaa-nws-aorc):
//   https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com/{year}.zarr   1979 (from Feb 1) .. 2025
// Each variable is [time, 4201 lat, 8401 lon] int16, zstd, chunks [144 h, 128, 256] with a
// scale_factor; latitude 20..55 N, longitude -130..-60 at 1/120 degree. The transform
// container (ops/remote.mjs) reads only the chunks a request touches — a point-day is
// one ~130 KB chunk — so nothing here downloads a year store. HydroLang declared these
// datatypes with `endpoint: null` and no client.
//
// Timestamps are the end of each hour: APCP_surface at 01:00 is the precipitation that
// fell 00:00-01:00. Units are the store's (kg/m^2 of water = mm).

import type { RetrievedSeries } from "../usgs.ts";
import {
  type DatasetSpec, type VarMeta,
  assertCoverage, bboxOf, binOf, costNote, iso, listOf, locationsOf, num, rangeOf, rasterOf, remoteInfo,
  remotePoints, remoteWindow, remoteZonal, rowsOf, seriesOf, tableOf,
} from "../../gridded/remote-zarr.ts";

export const AORC_BUCKET = "https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com";
export const AORC_FIRST = Date.UTC(1979, 1, 1, 0);
export const AORC_LAST_YEAR = 2025;
export const AORC_LAST = Date.UTC(AORC_LAST_YEAR, 11, 31, 23);

export const AORC_VARS: Record<string, VarMeta & { reduce: "sum" | "mean" }> = {
  APCP_surface: { units: "mm", name: "total precipitation (kg m-2 = mm, over the step ending at the timestamp: an hour, or the bulk time step)", standard_name: "precipitation", reduce: "sum" },
  DLWRF_surface: { units: "W m-2", name: "downward long-wave radiation flux at the surface", reduce: "mean" },
  DSWRF_surface: { units: "W m-2", name: "downward short-wave radiation flux at the surface", standard_name: "solar_radiation", reduce: "mean" },
  PRES_surface: { units: "Pa", name: "surface pressure", reduce: "mean" },
  SPFH_2maboveground: { units: "kg/kg", name: "specific humidity at 2 m", reduce: "mean" },
  TMP_2maboveground: { units: "K", name: "air temperature at 2 m", standard_name: "air_temperature", reduce: "mean" },
  UGRD_10maboveground: { units: "m/s", name: "eastward (u) wind at 10 m", reduce: "mean" },
  VGRD_10maboveground: { units: "m/s", name: "northward (v) wind at 10 m", reduce: "mean" },
};
const VAR_NAMES = Object.keys(AORC_VARS);
const HOUR = 3_600_000;

/** Per-call caps (chunks are ~130 KB-3 MB compressed, 9.4 MB decoded). The mean over an area
 *  reads the chunks the area lies in, 62 a variable and year for each block of 128 x 256 cells
 *  it touches: its cap is the service's own (HYDRO_REMOTE_MAX_CHUNKS, 256). */
export const AORC_CAPS = { pointChunks: 64, gridChunks: 160, gridBands: 48, bulkDays: 31, bulkArea: 4, bulkChunks: 128, averageChunks: 256 };

/** The year stores a time range spans. */
export function aorcStores([a, b]: [number, number]): DatasetSpec {
  const y0 = Math.max(1979, new Date(a).getUTCFullYear());
  const y1 = Math.min(AORC_LAST_YEAR, new Date(b).getUTCFullYear());
  const stores = [];
  for (let y = y0; y <= y1; y++) stores.push({ url: `${AORC_BUCKET}/${y}.zarr` });
  return { stores };
}

/** Variables param → validated names ("all" = every variable). */
export function aorcVariables(v: unknown, name = "variables"): string[] {
  const list = listOf(v);
  if (!list.length) throw new Error(`${name} is required (${VAR_NAMES.join(", ")} or all)`);
  const names = list.some((x) => x.toLowerCase() === "all") ? VAR_NAMES : list;
  const bad = names.filter((x) => !AORC_VARS[x]);
  if (bad.length) throw new Error(`AORC has no variable ${bad.join(", ")}; it has ${VAR_NAMES.join(", ")} (or all)`);
  return names;
}

function checkDataset(params: Record<string, unknown>): void {
  if (params.dataset !== undefined && params.dataset !== "aorc-v1.1") throw new Error(`dataset must be aorc-v1.1 (got '${params.dataset}')`);
}

const range = (params: Record<string, unknown>): [number, number] => {
  const r = rangeOf(params);
  assertCoverage("AORC v1.1", r, AORC_FIRST, AORC_LAST);
  return [Math.max(r[0], AORC_FIRST), Math.min(r[1], AORC_LAST)];
};

const formatNote = (format: unknown, stored: string): string =>
  format && format !== "json" ? ` format '${format}': ${stored}.` : "";

async function points(params: Record<string, unknown>, variables: string[], locs: { lat: number; lon: number }[]): Promise<RetrievedSeries> {
  const r = range(params);
  const ds = aorcStores(r);
  const format = params.format;
  // NetCDF of one location and variable: that grid cell as a 1x1 window over time.
  if (format === "netcdf" && locs.length === 1 && variables.length === 1) {
    const { lat, lon } = locs[0];
    const w = await remoteWindow(ds, { variables, bbox: [lon, lat, lon, lat], start: iso(r[0]), end: iso(r[1]), output: "netcdf", maxChunks: AORC_CAPS.pointChunks });
    return rasterOf(w, AORC_VARS[variables[0]], `AORC v1.1 ${variables[0]} at the 1 km cell nearest (${lat}, ${lon}), ${w.summary.steps} hourly steps, as NetCDF. ${costNote(w.summary)}`);
  }
  const res = await remotePoints(ds, { variables, points: locs, start: iso(r[0]), end: iso(r[1]), maxChunks: AORC_CAPS.pointChunks });
  const cellNote = res.points.map((p, i) => `(${locs[i].lat}, ${locs[i].lon}) → cell (${p.lat}, ${p.lon})`).join("; ");
  const note = `AORC v1.1 hourly, hour-ending timestamps (UTC); nearest 1 km cell: ${cellNote}. ${costNote(res)}`;
  if (locs.length === 1 && variables.length === 1 && format !== "csv") {
    const v = variables[0];
    return seriesOf(res, v, AORC_VARS[v], { siteName: `AORC 1 km cell at ${res.points[0].lat}, ${res.points[0].lon}`, step: "PT1H", note: note + formatNote(format, "one location's series is stored as a timeseries") });
  }
  const units = Object.fromEntries(variables.map((v) => [v, AORC_VARS[v].units]));
  return tableOf(rowsOf(res, variables), format, `${note} Columns ${variables.map((v) => `${v} (${units[v]})`).join(", ")}.${formatNote(format === "csv" ? undefined : format, `${locs.length} location(s) x ${variables.length} variable(s) are stored as a table`)}`, {
    variableName: variables.join(", "),
    units: variables.length === 1 ? units[variables[0]] : undefined,
  });
}

/** The mean over a basin or other polygon, or a box, hour by hour: one series a variable. The
 *  polygon arrives as the GeoJSON its handle holds (tools/retrieve.ts reads the handle). */
async function average(params: Record<string, unknown>): Promise<RetrievedSeries> {
  const r = range(params);
  const variables = aorcVariables(params.variables);
  const format = params.format;
  const polygon = params.polygon !== undefined && params.polygon !== "" ? params.polygon : undefined;
  if (typeof polygon === "string") throw new Error(`polygon must be the handle of a stored polygon layer (got '${polygon.slice(0, 60)}')`);
  const res = await remoteZonal(aorcStores(r), {
    variables, ...(polygon !== undefined ? { polygon } : { bbox: bboxOf(params.bbox) }), start: iso(r[0]), end: iso(r[1]), maxChunks: AORC_CAPS.averageChunks,
  });
  const over = polygon !== undefined ? "polygon" : "box";
  const short = variables.filter((v) => res.fewestCells[v] < res.cells);
  const note =
    `AORC v1.1 hourly, hour-ending timestamps (UTC): at each hour the mean over the ${res.cells} 1 km cell(s) whose center is inside the ${over} ` +
    `(${res.areaKm2} km2 of cells), each weighted ${res.weighted}.` +
    (res.nearest ? ` The ${over} holds no cell center: the cell nearest its middle was taken.` : "") +
    (res.beyond ? ` Part of the ${over} lies off AORC's grid (${res.beyond.join(", ")}): it has no cells there, and the mean is of the cells inside.` : "") +
    (short.length ? ` Some cells have no value (they are off the data, over the sea): at the least, ${short.map((v) => `${res.fewestCells[v]} of the ${res.cells} had ${v}`).join(", ")}, and the mean is of those.` : "") +
    ` ${costNote(res)}`;
  const [west, south, east, north] = res.bbox;
  const geometry = { type: "Polygon", coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]] };
  if (variables.length === 1 && format !== "csv") {
    const v = variables[0];
    const values = res.values[v] ?? [];
    const points = res.times.map((t, i) => [t, values[i] ?? null] as const);
    const missing = values.filter((x) => x === null).length;
    return {
      points,
      units: AORC_VARS[v].units,
      variableName: `${AORC_VARS[v].name}, the mean over an area`,
      standard_name: AORC_VARS[v].standard_name,
      siteName: `AORC mean over ${res.cells} cell(s), ${res.areaKm2} km2`,
      geometry,
      temporal: points.length ? { start: points[0][0], end: points[points.length - 1][0], step: "PT1H" } : undefined,
      ...(missing ? { nodata: { sentinel: null, count: missing } } : {}),
      note: note + formatNote(format, "one variable's mean is stored as a timeseries"),
    };
  }
  const units = Object.fromEntries(variables.map((v) => [v, AORC_VARS[v].units]));
  const rows = res.times.map((t, i) => ({ time: t, ...Object.fromEntries(variables.map((v) => [v, res.values[v]?.[i] ?? null])) }));
  return tableOf(rows, format, `${note} Columns ${variables.map((v) => `${v} (${units[v]})`).join(", ")}.`, {
    variableName: variables.join(", "),
    units: variables.length === 1 ? units[variables[0]] : undefined,
  });
}

async function grid(params: Record<string, unknown>, bulk: boolean): Promise<RetrievedSeries> {
  const r = range(params);
  const variables = aorcVariables(params.variables);
  const bbox = bboxOf(params.bbox);
  const hours = Math.round((r[1] - r[0]) / HOUR) + 1;
  const bin = bulk ? binOf(params.timeStep) : undefined;
  const stride = params.spatialStep === undefined || params.spatialStep === "" ? 1 : Math.max(1, Math.floor(num(params.spatialStep, "spatialStep")));
  const area = (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]);
  if (bulk) {
    if (hours > AORC_CAPS.bulkDays * 24) throw new Error(`bulk-extraction is capped at ${AORC_CAPS.bulkDays} days per call (asked ${Math.ceil(hours / 24)}); split the range`);
    if (area > AORC_CAPS.bulkArea) throw new Error(`bulk-extraction is capped at ${AORC_CAPS.bulkArea} square degrees per call (asked ${area.toFixed(2)}); use a smaller bbox or split it`);
  } else if (hours * variables.length > AORC_CAPS.gridBands) {
    throw new Error(`grid-data returns one band per hour and variable; ${hours} h x ${variables.length} variable(s) is over ${AORC_CAPS.gridBands}. Ask for fewer hours, or use bulk-extraction with timeStep to aggregate`);
  }
  const output = params.format === "netcdf" && variables.length === 1 ? "netcdf" : "geotiff";
  const reduce = bin ? Object.fromEntries(variables.map((v) => [v, AORC_VARS[v].reduce])) : undefined;
  const w = await remoteWindow(aorcStores(r), {
    variables, bbox, start: iso(r[0]), end: iso(r[1]), bin, reduce, stride, output,
    maxChunks: bulk ? AORC_CAPS.bulkChunks : AORC_CAPS.gridChunks,
  });
  const s = w.summary;
  const how = bin ? `${bin} ${variables.map((v) => `${v} ${AORC_VARS[v].reduce}`).join(", ")}` : "hourly";
  const layout = variables.length > 1 ? ` Bands: every step of ${variables[0]}, then of ${variables.slice(1).join(", ")} (band metadata names each).` : "";
  const note =
    `AORC v1.1 ${variables.join(", ")} over [${bbox.join(", ")}], ${s.width}x${s.height} cells at ${(stride / 120).toFixed(4)} deg, ${s.bands} band(s) ` +
    `(${how}, ${s.times[0]} .. ${s.times[s.times.length - 1]}), ${output === "netcdf" ? "NetCDF" : "GeoTIFF"} EPSG:4326.${layout} ` +
    `Units: ${variables.map((v) => `${v} ${AORC_VARS[v].units}`).join(", ")}. ${costNote(s)}` +
    (params.format && params.format !== "netcdf" && params.format !== "geotiff" ? ` format '${params.format}': a grid is stored as a GeoTIFF raster.` : "") +
    (params.format === "netcdf" && variables.length > 1 ? " format 'netcdf' holds one variable; several are stored as a multi-band GeoTIFF." : "");
  return rasterOf(w, variables.length === 1 ? AORC_VARS[variables[0]] : { name: variables.join(", "), units: undefined }, note);
}

async function info(params: Record<string, unknown>): Promise<RetrievedSeries> {
  const years = [];
  for (let y = 1979; y <= AORC_LAST_YEAR; y++) years.push({ url: `${AORC_BUCKET}/${y}.zarr` });
  const i = await remoteInfo({ stores: years });
  const variables = i.variables.map((v) => ({
    name: v.name, long_name: v.long_name, units: v.units, dtype: v.dtype, scale_factor: v.scale_factor ?? 1,
    shape_per_year: v.shape, chunks: v.chunks, codec: v.codec, description: AORC_VARS[v.name]?.name ?? null,
  }));
  const spatial = { crs: "EPSG:4326", bbox: i.grid?.bbox, resolution_deg: 1 / 120, latitude: i.grid?.lat, longitude: i.grid?.lon, cells: "4201 x 8401 (lat x lon)" };
  const temporal = { ...i.time, stores: `one Zarr store per year, ${AORC_BUCKET}/{1979..${AORC_LAST_YEAR}}.zarr`, convention: "hour-ending UTC timestamps" };
  const metadata = { dataset: "aorc-v1.1", format: "Zarr v2 (consolidated), zstd", url: `${AORC_BUCKET}/{year}.zarr`, attrs: i.attrs, docs: ["https://registry.opendata.aws/noaa-nws-aorc/", "https://hydrology.nws.noaa.gov/aorc-historic/"] };
  const which = params.info === undefined || params.info === "" ? undefined : String(params.info);
  const raw = which === "variables" ? variables : which === "spatial" ? spatial : which === "temporal" ? temporal : which === "metadata" ? metadata : { variables, spatial, temporal, metadata };
  return { points: [], raw, note: `AORC v1.1 dataset facts from the stores' consolidated .zmetadata (${which ?? "all sections"}).` };
}

export async function retrieveAorc(datatype: string, params: Record<string, unknown>): Promise<RetrievedSeries> {
  checkDataset(params);
  switch (datatype) {
    case "point-data":
      return points(params, aorcVariables(params.variables), [{ lat: num(params.latitude, "latitude"), lon: num(params.longitude, "longitude") }]);
    case "timeseries-data":
      return points(params, aorcVariables(params.variable, "variable"), locationsOf(params.locations));
    case "grid-data":
      return grid(params, false);
    case "bulk-extraction":
      return grid(params, true);
    case "basin-average":
      return average(params);
    case "dataset-info":
      return info(params);
    default:
      throw new Error(`aorc has no datatype '${datatype}'`);
  }
}
