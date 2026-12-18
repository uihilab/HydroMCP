// NASA NLDAS-3 forcing (beta), 0.01 degree over North America, 2001-2023, read in place from
// the public nasa-waterinsight bucket. The files themselves can't be the unit of access —
// one hourly file is a whole day at ~13 GB, a daily file ~680 MB, a monthly one ~584 MB —
// so the transform container (ops/remote.mjs) reads only the HDF5 chunks a request needs:
//
//   hourly, daily  kerchunk references (virtual/nldas3_{hourly,daily}.parq): parquet rows
//                  map each Zarr chunk key to a byte range inside the daily .nc files; the
//                  chunk is fetched by HTTP Range and decoded by its HDF5 filter pipeline
//                  (shuffle + zlib). Hourly chunks are [6 h, 500, 900] (~3 MB), daily
//                  [1 day, 500, 900] (~1 MB).
//   monthly        no references are published, so GDAL's HDF5 driver opens each monthly
//                  file over /vsicurl and reads the one [500, 900] chunk it needs.
//
// HydroLang's URLs all 404 (hour in the file name, no .030, monthly dir YYYYMM) and its grid
// size is wrong; see sweep/specs/us-models.ts. Timestamps are period-beginning: the 00Z
// hourly step is the 00-01Z mean/accumulation, a daily step the 00Z-00Z day.

import type { RetrievedSeries } from "../usgs.ts";
import {
  type DatasetSpec, type StoreSpec, type VarMeta,
  assertCoverage, bboxOf, costNote, iso, listOf, locationsOf, num, rangeOf, rasterOf, remoteHead, remoteInfo,
  remotePoints, remoteWindow, rowsOf, seriesOf, tableOf,
} from "../../gridded/remote-zarr.ts";

const BUCKET = "https://nasa-waterinsight.s3.amazonaws.com";
export const NLDAS_BASE = `${BUCKET}/NLDAS3/forcing`;

export const NLDAS_VARS: Record<string, VarMeta & { dailyOnly?: boolean }> = {
  Tair: { units: "K", name: "2 m air temperature", standard_name: "air_temperature" },
  Qair: { units: "kg/kg", name: "2 m specific humidity" },
  PSurf: { units: "Pa", name: "surface pressure" },
  Wind_E: { units: "m/s", name: "10 m eastward wind" },
  Wind_N: { units: "m/s", name: "10 m northward wind" },
  LWdown: { units: "W m-2", name: "downward long-wave radiation at the surface" },
  SWdown: { units: "W m-2", name: "downward short-wave radiation at the surface", standard_name: "solar_radiation" },
  Rainf: { units: "mm", name: "total precipitation (kg m-2 over the step)", standard_name: "precipitation" },
  Tair_max: { units: "K", name: "daily maximum 2 m air temperature", standard_name: "air_temperature", dailyOnly: true },
  Tair_min: { units: "K", name: "daily minimum 2 m air temperature", standard_name: "air_temperature", dailyOnly: true },
};
export const NLDAS_VAR_NAMES = Object.keys(NLDAS_VARS);
const MONTHLY_VARS = NLDAS_VAR_NAMES.filter((v) => !NLDAS_VARS[v].dailyOnly);

const FIRST = Date.UTC(2001, 0, 1);
const LAST_DAY = Date.UTC(2023, 11, 31);

interface Product {
  label: string;
  step: string;
  last: number;
  store: StoreSpec;
  /** Chunks one call may read (hourly chunks ~3 MB, daily ~1 MB, monthly = one file each). */
  maxChunks: number;
  fileUrl: (ms: number) => string;
}

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (ms: number) => {
  const d = new Date(ms);
  return { y: d.getUTCFullYear(), m: pad(d.getUTCMonth() + 1), d: pad(d.getUTCDate()) };
};

export const NLDAS_PRODUCTS: Record<string, Product> = {
  "nldas-3-hourly": {
    label: "NLDAS-3 hourly",
    step: "PT1H",
    last: LAST_DAY + 23 * 3_600_000,
    store: { url: `${BUCKET}/virtual/nldas3_hourly.parq`, format: "kerchunk", ttlHours: 24 * 30 },
    maxChunks: 64,
    fileUrl: (ms) => { const t = ymd(ms); return `${NLDAS_BASE}/hourly/${t.y}${t.m}/NLDAS_FOR0010_H.A${t.y}${t.m}${t.d}.030.beta.nc`; },
  },
  "nldas-3-daily": {
    label: "NLDAS-3 daily",
    step: "P1D",
    last: LAST_DAY,
    store: { url: `${BUCKET}/virtual/nldas3_daily.parq`, format: "kerchunk", ttlHours: 24 * 30 },
    maxChunks: 64,
    fileUrl: (ms) => { const t = ymd(ms); return `${NLDAS_BASE}/daily/${t.y}${t.m}/NLDAS_FOR0010_D.A${t.y}${t.m}${t.d}.030.beta.nc`; },
  },
  "nldas-3-monthly": {
    label: "NLDAS-3 monthly",
    step: "P1M",
    last: Date.UTC(2023, 11, 1),
    store: {
      url: `${NLDAS_BASE}/monthly/{YYYY}/NLDAS_FOR0010_M.A{YYYY}{MM}.030.beta.nc`,
      format: "hdf5-series",
      ttlHours: 24 * 30,
      series: { start: "2001-01-01", end: "2023-12-01", step: "P1M", probe: "2015-01-01", variables: MONTHLY_VARS, coords: { lat: "lat", lon: "lon" } },
    },
    maxChunks: 24,
    fileUrl: (ms) => { const t = ymd(ms); return `${NLDAS_BASE}/monthly/${t.y}/NLDAS_FOR0010_M.A${t.y}${t.m}.030.beta.nc`; },
  },
};

function productOf(params: Record<string, unknown>): Product {
  const p = NLDAS_PRODUCTS[String(params.dataset ?? "")];
  if (!p) throw new Error(`dataset must be one of ${Object.keys(NLDAS_PRODUCTS).join(", ")} (got '${params.dataset}')`);
  return p;
}

export function nldasVariables(v: unknown, dataset: string, name = "variables"): string[] {
  const list = listOf(v);
  if (!list.length) throw new Error(`${name} is required (${NLDAS_VAR_NAMES.join(", ")})`);
  const bad = list.filter((x) => !NLDAS_VARS[x]);
  if (bad.length) throw new Error(`NLDAS-3 has no variable ${bad.join(", ")}; it has ${NLDAS_VAR_NAMES.join(", ")}`);
  const daily = list.filter((x) => NLDAS_VARS[x].dailyOnly);
  if (daily.length && dataset !== "nldas-3-daily") throw new Error(`${daily.join(", ")} exist only in nldas-3-daily (daily extremes)`);
  return list;
}

const monthStart = (ms: number) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };

function range(params: Record<string, unknown>, p: Product): [number, number] {
  let r = rangeOf(params);
  if (p.step === "P1M") r = [monthStart(r[0]), monthStart(r[1])];
  if (p.step === "P1D") r = [Date.UTC(new Date(r[0]).getUTCFullYear(), new Date(r[0]).getUTCMonth(), new Date(r[0]).getUTCDate()), r[1]];
  assertCoverage(p.label, r, FIRST, p.last);
  return [Math.max(r[0], FIRST), Math.min(r[1], p.last)];
}

const stepWords: Record<string, string> = { PT1H: "hourly (hour-beginning: 00Z = 00-01Z)", P1D: "daily (00Z-00Z)", P1M: "monthly" };

async function points(params: Record<string, unknown>, variables: string[], locs: { lat: number; lon: number }[]): Promise<RetrievedSeries> {
  const p = productOf(params);
  const r = range(params, p);
  const ds: DatasetSpec = p.store;
  const format = params.format;
  // NetCDF of one location and variable: that cell as a 1x1 window over time.
  if (format === "netcdf" && locs.length === 1 && variables.length === 1) {
    const { lat, lon } = locs[0];
    const w = await remoteWindow(ds, { variables, bbox: [lon, lat, lon, lat], start: iso(r[0]), end: iso(r[1]), output: "netcdf", maxChunks: p.maxChunks });
    return rasterOf(w, NLDAS_VARS[variables[0]], `${p.label} ${variables[0]} at the 0.01-degree cell nearest (${lat}, ${lon}), ${w.summary.steps} ${stepWords[p.step]} step(s), as NetCDF. ${costNote(w.summary)}`);
  }
  const res = await remotePoints(ds, { variables, points: locs, start: iso(r[0]), end: iso(r[1]), maxChunks: p.maxChunks });
  const cells = res.points.map((pt, i) => `(${locs[i].lat}, ${locs[i].lon}) → cell (${pt.lat}, ${pt.lon})`).join("; ");
  const note = `${p.label} ${stepWords[p.step]}, UTC; nearest 0.01-degree cell: ${cells}. ${costNote(res)}` +
    (variables.includes("Rainf") ? " Rainf is the precipitation total over each step (kg m-2 = mm)." : "");
  if (locs.length === 1 && variables.length === 1 && format !== "csv") {
    const v = variables[0];
    return seriesOf(res, v, NLDAS_VARS[v], {
      siteName: `NLDAS-3 cell at ${res.points[0].lat}, ${res.points[0].lon}`,
      step: p.step,
      note: note + (format && format !== "json" ? ` format '${format}': one location's series is stored as a timeseries.` : ""),
    });
  }
  return tableOf(rowsOf(res, variables), format, `${note} Columns ${variables.map((v) => `${v} (${NLDAS_VARS[v].units})`).join(", ")}.` +
    (format && format !== "json" && format !== "csv" ? ` format '${format}': several locations/variables are stored as a table.` : ""), {
    variableName: variables.join(", "),
    units: variables.length === 1 ? NLDAS_VARS[variables[0]].units : undefined,
  });
}

/** Steps in [a, b] for a product (months counted by calendar). */
function stepsIn(p: Product, [a, b]: [number, number]): number {
  if (p.step === "P1M") {
    const da = new Date(a);
    const db = new Date(b);
    return (db.getUTCFullYear() - da.getUTCFullYear()) * 12 + db.getUTCMonth() - da.getUTCMonth() + 1;
  }
  return Math.floor((b - a) / (p.step === "PT1H" ? 3_600_000 : 86_400_000)) + 1;
}

const GRID_BANDS = 48;

async function grid(params: Record<string, unknown>): Promise<RetrievedSeries> {
  const p = productOf(params);
  const r = range(params, p);
  const variables = nldasVariables(params.variables, String(params.dataset));
  const bbox = bboxOf(params.bbox);
  const steps = stepsIn(p, r);
  if (steps * variables.length > GRID_BANDS) {
    throw new Error(`grid-data returns one band per step and variable; ${steps} step(s) x ${variables.length} variable(s) is over ${GRID_BANDS}. Shorten the range or use a coarser dataset (daily/monthly)`);
  }
  if ((bbox[2] - bbox[0]) * (bbox[3] - bbox[1]) > 25) throw new Error("grid-data is capped at 25 square degrees per call (a 0.01-degree grid); use a smaller bbox");
  const output = params.format === "netcdf" && variables.length === 1 ? "netcdf" : "geotiff";
  const w = await remoteWindow(p.store, { variables, bbox, start: iso(r[0]), end: iso(r[1]), output, maxChunks: p.maxChunks });
  const s = w.summary;
  const note =
    `${p.label} ${variables.join(", ")} over [${bbox.join(", ")}], ${s.width}x${s.height} cells at 0.01 deg, ${s.bands} band(s) ` +
    `(${stepWords[p.step]}, ${s.times[0]} .. ${s.times[s.times.length - 1]}), ${output === "netcdf" ? "NetCDF" : "GeoTIFF"} EPSG:4326.` +
    (variables.length > 1 ? ` Bands: every step of ${variables[0]}, then of ${variables.slice(1).join(", ")}.` : "") +
    ` Units: ${variables.map((v) => `${v} ${NLDAS_VARS[v].units}`).join(", ")}. ${costNote(s)}` +
    (params.format === "json" ? " format 'json': a grid is stored as a GeoTIFF raster." : "") +
    (params.format === "netcdf" && variables.length > 1 ? " format 'netcdf' holds one variable; several are stored as a multi-band GeoTIFF." : "");
  return rasterOf(w, variables.length === 1 ? NLDAS_VARS[variables[0]] : { name: variables.join(", "), units: undefined }, note);
}

async function info(params: Record<string, unknown>): Promise<RetrievedSeries> {
  const p = productOf(params);
  const i = await remoteInfo(p.store);
  const variables = i.variables.map((v) => ({
    name: v.name, long_name: v.long_name, units: v.units, cell_methods: v.cell_methods ?? null, dtype: v.dtype, chunks: v.chunks, codec: v.codec,
  }));
  const spatial = { crs: "EPSG:4326", bbox: i.grid?.bbox, resolution_deg: 0.01, latitude: i.grid?.lat, longitude: i.grid?.lon, cells: "6500 x 11700 (lat x lon)" };
  const temporal = { ...i.time, convention: stepWords[p.step] };
  const metadata = {
    dataset: params.dataset, access: p.store.format === "kerchunk" ? `kerchunk parquet references ${p.store.url}` : `one NetCDF4 file per month, ${p.store.url}`,
    files: p.fileUrl(Date.UTC(2015, 0, 1)).replace(/2015(01)?(01)?/g, (m) => (m.length === 4 ? "{YYYY}" : m.length === 6 ? "{YYYY}{MM}" : "{YYYY}{MM}{DD}")),
    attrs: i.attrs, docs: ["https://ldas.gsfc.nasa.gov/nldas/v3", `${NLDAS_BASE}/hourly/NLDAS_FOR0010.README.txt`],
  };
  const which = params.info === undefined || params.info === "" ? undefined : String(params.info);
  const raw = which === "variables" ? variables : which === "spatial" ? spatial : which === "temporal" ? temporal : which === "metadata" ? metadata : { variables, spatial, temporal, metadata };
  return { points: [], raw, note: `${p.label} dataset facts from ${p.store.format === "kerchunk" ? "the kerchunk reference metadata" : "the files' HDF5 metadata"} (${which ?? "all sections"}).` };
}

/** The whole-file reference: where the file is and how big, without downloading it. */
async function rawFile(params: Record<string, unknown>): Promise<RetrievedSeries> {
  const p = productOf(params);
  const y = Math.floor(num(params.year, "year"));
  const m = Math.floor(num(params.month, "month"));
  const d = p.step === "P1M" ? 1 : Math.floor(num(params.day ?? 1, "day"));
  const ms = Date.UTC(y, m - 1, d);
  if (!(m >= 1 && m <= 12) || new Date(ms).getUTCDate() !== d) throw new Error(`${y}-${m}-${d} is not a date`);
  assertCoverage(p.label, [ms, ms], FIRST, p.last);
  const url = p.fileUrl(ms);
  const [head] = await remoteHead([url]);
  if (head.missing) throw new Error(`no data: ${url} does not exist`);
  const hour = params.hour === undefined || params.hour === "" ? undefined : Math.floor(num(params.hour, "hour"));
  const row = {
    dataset: params.dataset,
    date: p.step === "P1M" ? `${y}-${pad(m)}` : `${y}-${pad(m)}-${pad(d)}`,
    url,
    bytes: head.bytes ?? null,
    last_modified: head.lastModified ?? null,
    format: "NetCDF4 (HDF5), CF-1.6",
    variables: (p.step === "P1D" ? NLDAS_VAR_NAMES : MONTHLY_VARS).join(","),
    ...(hour !== undefined && p.step === "PT1H" ? { hour_index: hour, hour_note: `hour ${pad(hour)}Z is step ${hour} of the day's 24 in this file` } : {}),
    note: "Not downloaded: the file is the whole grid (hourly ~13 GB/day, daily ~680 MB, monthly ~584 MB). Use point-data, timeseries-data or grid-data to read only the chunks you need.",
  };
  return { points: [], raw: [row], note: `${p.label} file reference (${head.bytes ? `${(head.bytes / 1e9).toFixed(2)} GB` : "size unknown"}); not downloaded.` };
}

export async function retrieveNldas(datatype: string, params: Record<string, unknown>): Promise<RetrievedSeries> {
  switch (datatype) {
    case "point-data":
      return points(params, nldasVariables(params.variables, String(params.dataset)), [{ lat: num(params.latitude, "latitude"), lon: num(params.longitude, "longitude") }]);
    case "timeseries-data":
      return points(params, nldasVariables(params.variables, String(params.dataset)), locationsOf(params.locations));
    case "grid-data":
      return grid(params);
    case "dataset-info":
      return info(params);
    case "raw-netcdf":
      return rawFile(params);
    default:
      throw new Error(`nldas has no datatype '${datatype}'`);
  }
}
