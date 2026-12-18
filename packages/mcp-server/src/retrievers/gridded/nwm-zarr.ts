// NOAA National Water Model retrospective simulations, read in place from the public AWS
// archives (https://registry.opendata.aws/nwm-archive/) — the datatypes HydroLang declared
// with `endpoint: null` (point-data, grid-data, timeseries-data, dataset-info,
// bulk-extraction). The transform container (ops/remote.mjs) reads only the chunks a
// request needs. HydroLang's dataset names map to the real stores:
//
//   nwm-retrospective-3-0-pds       v3.0, 1979-02 .. 2023-01, Zarr: CONUS/zarr/{chrtout,lakeout,gwout,ldasout,rtout}.zarr
//                                   and forcing/{precip,t2d,q2d,psfc,u2d,v2d,swdown,lwdown}.zarr (zstd)
//   nwm-retrospective-2-1-zarr-pds  v2.1, 1979-02 .. 2020-12, Zarr: {chrtout,lakeout,gwout,ldasout,rtout,precip}.zarr (blosc lz4)
//   nwm-retrospective-2-1-pds       v2.1 as hourly NetCDF4 files, model_output/{YYYY}/{YYYYMMDDHH}00.CHRTOUT_DOMAIN1.comp
//                                   (read over /vsicurl by GDAL's HDF5 driver, one file per hour)
//   nwm-retrospective-2-0-pds       v2.0, 1993 .. 2018: the bucket of that name doesn't exist; v2.0's channel
//                                   output is the Zarr store s3://noaa-nwm-retro-v2-zarr-pds
//   nwm-retrospective-1-2-pds       v1.2, 1993 .. 2017: the bucket of that name doesn't exist; v1.2 is s3://nwm-archive,
//                                   hourly {YYYY}/{YYYYMMDDHH}00.CHRTOUT_DOMAIN1.comp (feature ids only: positions
//                                   come from the v2.0 store's reach coordinates)
//
// Reach variables (chrtout: streamflow, velocity, q_lateral, ...) are per NHDPlus reach
// (feature_id = COMID): chunks [672 h, 30000 reaches], so one reach-month is one ~9 MB
// chunk. The feature_id array (2.7 M ids, one chunk) is read once and kept in the container.
// Gridded variables (ldasout SNEQV/SOIL_M/..., rtout, forcing) are 1 km (rtout 250 m)
// Lambert conformal grids; windows come back in that projection.

import type { RetrievedSeries } from "../usgs.ts";
import {
  type DatasetSpec, type StoreInfo, type StoreSpec, type VarMeta,
  assertCoverage, bboxOf, binOf, costNote, iso, listOf, locationsOf, num, rangeOf, rasterOf, remoteFeatures,
  remoteInfo, remotePoints, remoteWindow, rowsOf, seriesOf, tableOf,
} from "../../gridded/remote-zarr.ts";

const V30 = "https://noaa-nwm-retrospective-3-0-pds.s3.amazonaws.com/CONUS/zarr";
const V21Z = "https://noaa-nwm-retrospective-2-1-zarr-pds.s3.amazonaws.com";
const V21 = "https://noaa-nwm-retrospective-2-1-pds.s3.amazonaws.com/model_output";
const V20Z = "https://noaa-nwm-retro-v2-zarr-pds.s3.amazonaws.com";
const V12 = "https://nwm-archive.s3.amazonaws.com";
const HOUR = 3_600_000;

const CHRT_VARS = ["streamflow", "velocity", "q_lateral", "qSfcLatRunoff", "qBucket", "qBtmVertRunoff"];

interface Store {
  name: string;
  spec: StoreSpec;
  /** Chunks per call: decoded chunk sizes run from 3.6 MB (a NetCDF hour) to 330 MB (forcing). */
  maxChunks: number;
}

interface NwmDataset {
  label: string;
  first: number;
  last: number;
  /** The channel (reach) store first; the rest are searched for other variables. */
  stores: Store[];
  coordsFrom?: StoreSpec & { variable: string };
}

const hourlyFiles = (template: string, start: string, end: string, probe: string, featureCoords?: string[]): StoreSpec => ({
  url: template,
  format: "hdf5-series",
  series: { start, end, step: "PT1H", probe, variables: CHRT_VARS, coords: { feature: "feature_id", ...(featureCoords ? { featureCoords } : {}) } },
});

const zarrStores = (base: string, names: string[], big: string[] = []): Store[] =>
  names.map((n) => ({
    name: n.replace(/^forcing\//, ""),
    spec: { url: `${base}/${n}.zarr` },
    // chrtout/gwout chunks are 672 h x 30000 reaches (~9 MB, 80 MB decoded): 16 ≈ a year of one
    // variable at one reach. Forcing chunks are 672 h x 350 x 350 (~100 MB): 2.
    maxChunks: n === "chrtout" || n === "gwout" ? 16 : big.includes(n) ? 2 : 8,
  }));

export const NWM_DATASETS: Record<string, NwmDataset> = {
  "nwm-retrospective-3-0-pds": {
    label: "NWM v3.0 retrospective",
    first: Date.UTC(1979, 1, 1, 1),
    last: Date.UTC(2023, 1, 1, 0),
    stores: zarrStores(V30, [
      "chrtout", "ldasout", "rtout", "lakeout", "gwout",
      "forcing/precip", "forcing/t2d", "forcing/q2d", "forcing/psfc", "forcing/u2d", "forcing/v2d", "forcing/swdown", "forcing/lwdown",
    ], ["forcing/precip", "forcing/t2d", "forcing/q2d", "forcing/psfc", "forcing/u2d", "forcing/v2d", "forcing/swdown", "forcing/lwdown"]),
  },
  "nwm-retrospective-2-1-zarr-pds": {
    label: "NWM v2.1 retrospective (Zarr)",
    first: Date.UTC(1979, 1, 1, 1),
    last: Date.UTC(2020, 11, 31, 23),
    stores: zarrStores(V21Z, ["chrtout", "ldasout", "rtout", "lakeout", "gwout", "precip"], ["precip"]),
  },
  "nwm-retrospective-2-1-pds": {
    label: "NWM v2.1 retrospective (NetCDF)",
    first: Date.UTC(1979, 1, 1, 1),
    last: Date.UTC(2020, 11, 31, 23),
    stores: [{
      name: "chrtout",
      spec: hourlyFiles(`${V21}/{YYYY}/{YYYY}{MM}{DD}{HH}00.CHRTOUT_DOMAIN1.comp`, "1979-02-01T01:00:00Z", "2020-12-31T23:00:00Z", "2020-06-01T00:00:00Z", ["latitude", "longitude"]),
      maxChunks: 48,
    }],
  },
  "nwm-retrospective-2-0-pds": {
    label: "NWM v2.0 retrospective (Zarr)",
    first: Date.UTC(1993, 0, 1, 0),
    last: Date.UTC(2018, 11, 31, 23),
    stores: [{ name: "chrtout", spec: { url: V20Z }, maxChunks: 8 }],
  },
  "nwm-retrospective-1-2-pds": {
    label: "NWM v1.2 retrospective (NetCDF)",
    first: Date.UTC(1993, 0, 1, 0),
    last: Date.UTC(2017, 11, 31, 23),
    stores: [{
      name: "chrtout",
      spec: hourlyFiles(`${V12}/{YYYY}/{YYYY}{MM}{DD}{HH}00.CHRTOUT_DOMAIN1.comp`, "1993-01-01T00:00:00Z", "2017-12-31T23:00:00Z", "2015-06-01T00:00:00Z"),
      maxChunks: 48,
    }],
    coordsFrom: { url: V20Z, variable: "streamflow" },
  },
};

/** Units the model writes, spelled for the store (NWM writes "m3 s-1"). */
const UNITS: Record<string, string> = { "m3 s-1": "m3/s", "m s-1": "m/s", "ms-1": "m/s" };
const REACH_META: Record<string, VarMeta> = {
  streamflow: { name: "streamflow (simulated river discharge)", standard_name: "discharge" },
  velocity: { name: "channel flow velocity" },
  q_lateral: { name: "lateral inflow to the reach" },
  qSfcLatRunoff: { name: "surface runoff into the channel" },
  qBucket: { name: "groundwater bucket flux into the channel" },
  qBtmVertRunoff: { name: "runoff from the bottom of the soil column to the bucket" },
};

function datasetOf(params: Record<string, unknown>): NwmDataset {
  const d = NWM_DATASETS[String(params.dataset ?? "")];
  if (!d) throw new Error(`dataset must be one of ${Object.keys(NWM_DATASETS).join(", ")} (got '${params.dataset}')`);
  return d;
}

const infoCache = new Map<string, Promise<StoreInfo>>();
function storeInfo(s: Store): Promise<StoreInfo> {
  const key = JSON.stringify(s.spec);
  let p = infoCache.get(key);
  if (!p) {
    p = remoteInfo(s.spec, { extent: false });
    infoCache.set(key, p);
    p.catch(() => infoCache.delete(key));
  }
  return p;
}

interface Resolved {
  store: Store;
  info: StoreInfo;
  variables: string[];
  /** reach (feature) data vs a gridded field. */
  kind: "feature" | "grid";
}

/** Which store holds the variables ("store/var" picks a store: gwout/inflow vs lakeout/inflow). */
async function resolveVariables(d: NwmDataset, names: string[]): Promise<Resolved> {
  if (!names.length) throw new Error("variables is required (e.g. streamflow)");
  const found: { store: Store; info: StoreInfo; name: string }[] = [];
  for (const raw of names) {
    const [want, prefix] = raw.includes("/") ? [raw.split("/")[1], raw.split("/")[0]] : [raw, undefined];
    const hits: { store: Store; info: StoreInfo; name: string }[] = [];
    for (const s of d.stores) {
      if (prefix && s.name !== prefix) continue;
      const info = await storeInfo(s);
      if (info.variables.some((v) => v.name === want)) hits.push({ store: s, info, name: want });
    }
    // lakeout and gwout both have inflow/outflow: make the caller say which.
    if (hits.length > 1) throw new Error(`'${raw}' is in several stores; name one: ${hits.map((h) => `${h.store.name}/${want}`).join(", ")}`);
    const hit = hits[0];
    if (!hit) {
      const all = [];
      for (const s of d.stores) all.push(...(await storeInfo(s)).variables.map((v) => (d.stores.length > 1 ? `${s.name}/${v.name}` : v.name)));
      throw new Error(`${d.label} has no variable '${raw}'. It has: ${all.join(", ")}`);
    }
    found.push(hit);
  }
  const store = found[0].store;
  if (found.some((f) => f.store !== store)) throw new Error(`ask for variables from one store at a time (${found.map((f) => `${f.name} is in ${f.store.name}`).join(", ")})`);
  const v0 = found[0].info.variables.find((v) => v.name === found[0].name)!;
  const kind = v0.dims.length === 2 ? "feature" : "grid";
  return { store, info: found[0].info, variables: found.map((f) => f.name), kind };
}

function range(params: Record<string, unknown>, d: NwmDataset): [number, number] {
  const r = rangeOf(params);
  assertCoverage(d.label, r, d.first, d.last);
  return [Math.max(r[0], d.first), Math.min(r[1], d.last)];
}

const unitsOf = (info: StoreInfo, v: string): string | undefined => {
  const u = info.variables.find((x) => x.name === v)?.units ?? undefined;
  return u ? UNITS[u] ?? u : undefined;
};
const metaOf = (r: Resolved, v: string): VarMeta => ({ ...(REACH_META[v] ?? { name: r.info.variables.find((x) => x.name === v)?.long_name ?? v }), units: unitsOf(r.info, v) });

/** What a feature is in each feature store. */
const FEATURE_NOUN: Record<string, string> = { chrtout: "reach", lakeout: "lake", gwout: "groundwater bucket" };
/** Noah-MP soil layers (SOIL_M/SOIL_W's soil_layers_stag); the adapter reads the top one. */
const SOIL_LAYERS = ["0-10 cm", "10-40 cm", "40-100 cm", "100-200 cm"];

const coordsFor = (d: NwmDataset) => (d.coordsFrom ? { coordsFrom: d.coordsFrom } : {});

async function points(params: Record<string, unknown>, variables: string[], locs: ({ lat: number; lon: number } | { featureId: number })[], what: string): Promise<RetrievedSeries> {
  const d = datasetOf(params);
  const r = range(params, d);
  const res0 = await resolveVariables(d, variables);
  if (res0.kind === "grid" && locs.some((l) => "featureId" in l)) throw new Error(`${variables.join(", ")} is a gridded field: give latitude/longitude, not a comid`);
  const res = await remotePoints(res0.store.spec, {
    variables: res0.variables, points: locs, start: iso(r[0]), end: iso(r[1]), maxChunks: res0.store.maxChunks, ...coordsFor(d),
  });
  const noun = FEATURE_NOUN[res0.store.name] ?? "feature";
  const where = res.points.map((p, i) => {
    const req = locs[i];
    const asked = "featureId" in req ? `id ${req.featureId}` : `(${req.lat}, ${req.lon})`;
    return res0.kind === "feature"
      ? `${asked} → ${noun} ${p.featureId}${p.distanceKm !== undefined ? ` (${p.distanceKm} km away)` : ""}`
      : `${asked} → ${res0.store.name === "rtout" ? "250 m" : "1 km"} cell at (${p.lat}, ${p.lon})`;
  }).join("; ");
  const layers = res.points[0]?.select;
  const note = `${d.label} ${res0.store.name} ${res0.variables.join(", ")}, ${res.step === "PT3H" ? "3-hourly" : "hourly"} UTC; ${where}. ${costNote(res)}` +
    (layers ? ` ${Object.entries(layers).map(([k, v]) => (k === "soil_layers_stag" ? `soil layer ${v} (${SOIL_LAYERS[v]})` : `${k}=${v}`)).join(", ")}.` : "") +
    (res0.kind === "feature" && locs.some((l) => "lat" in l) ? ` A ${noun} is matched by its NWM point location (nearest); pass its id for an exact match.` : "");
  const format = params.format;
  if (locs.length === 1 && res0.variables.length === 1 && format !== "csv") {
    const v = res0.variables[0];
    const p = res.points[0];
    const site = res0.kind === "feature" ? `NWM ${noun} ${p.featureId}` : `NWM ${res0.store.name} cell at ${p.lat}, ${p.lon}`;
    return seriesOf(res, v, metaOf(res0, v), { siteName: site, note: note + (format && format !== "json" ? ` format '${format}': one ${what}'s series is stored as a timeseries.` : "") });
  }
  const rows = rowsOf(res, res0.variables, (p) => (res0.kind === "feature" ? { feature_id: p.featureId } : {}));
  return tableOf(rows, format, `${note} Columns ${res0.variables.map((v) => `${v} (${unitsOf(res0.info, v) ?? "?"})`).join(", ")}.` +
    (format && format !== "json" && format !== "csv" ? ` format '${format}': several ${what}s/variables are stored as a table.` : ""), {
    variableName: res0.variables.join(", "),
    units: res0.variables.length === 1 ? unitsOf(res0.info, res0.variables[0]) : undefined,
  });
}

async function area(params: Record<string, unknown>, bulk: boolean): Promise<RetrievedSeries> {
  const d = datasetOf(params);
  const r = range(params, d);
  const bbox = bboxOf(params.bbox);
  const res0 = await resolveVariables(d, listOf(params.variables));
  const bin = bulk ? binOf(params.timeStep) : undefined;
  const stride = params.spatialStep === undefined || params.spatialStep === "" ? 1 : Math.max(1, Math.floor(num(params.spatialStep, "spatialStep")));
  const hours = Math.round((r[1] - r[0]) / HOUR) + 1;
  const sq = (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]);
  if (bulk && hours > 31 * 24) throw new Error(`bulk-extraction is capped at 31 days per call (asked ${Math.ceil(hours / 24)}); split the range`);
  if (sq > 4) throw new Error(`${bulk ? "bulk-extraction" : "grid-data"} is capped at 4 square degrees per call (asked ${sq.toFixed(2)}); use a smaller bbox`);

  if (res0.kind === "feature") {
    const { rows, summary } = await remoteFeatures(res0.store.spec, {
      variables: res0.variables, bbox, start: iso(r[0]), end: iso(r[1]), bin, reduce: bin ? "mean" : undefined, stride,
      maxFeatures: bulk ? 5000 : 2000, maxChunks: Math.max(16, res0.store.maxChunks), ...coordsFor(d),
    });
    const note =
      `${d.label} ${res0.store.name} ${res0.variables.join(", ")} for the ${summary.features} reach(es) whose NWM point lies in [${bbox.join(", ")}]` +
      `${stride > 1 ? ` (every ${stride}th)` : ""}, ${summary.steps} hourly step(s)${bin ? ` averaged to ${bin}` : ""} (${summary.start} .. ${summary.end}): ${summary.rows} rows. ` +
      `Columns ${summary.columns.join(", ")}; units ${res0.variables.map((v) => `${v} ${unitsOf(res0.info, v) ?? "?"}`).join(", ")}. ${costNote(summary)}` +
      (params.format === "netcdf" ? " format 'netcdf': reach data are stored as a table." : "");
    return tableOf(rows, params.format, note, { variableName: res0.variables.join(", "), units: res0.variables.length === 1 ? unitsOf(res0.info, res0.variables[0]) : undefined });
  }

  const steps = res0.info.time?.step === "PT3H" ? Math.floor(hours / 3) + 1 : hours;
  if (!bulk && steps * res0.variables.length > 48) {
    throw new Error(`grid-data returns one band per step and variable; ${steps} x ${res0.variables.length} is over 48. Shorten the range or use bulk-extraction with timeStep`);
  }
  const output = params.format === "netcdf" && res0.variables.length === 1 ? "netcdf" : "geotiff";
  const w = await remoteWindow(res0.store.spec, {
    variables: res0.variables, bbox, start: iso(r[0]), end: iso(r[1]), bin, reduce: bin ? (res0.variables.some((v) => /RAIN|ACC|precip/i.test(v)) ? "sum" : "mean") : undefined,
    stride, output, maxChunks: res0.store.maxChunks,
  });
  const s = w.summary;
  const note =
    `${d.label} ${res0.store.name} ${res0.variables.join(", ")} over [${bbox.join(", ")}] on the model's Lambert conformal grid ` +
    `(${s.width}x${s.height} cells, ${s.bands} band(s), ${s.times[0]} .. ${s.times[s.times.length - 1]}), ${output === "netcdf" ? "NetCDF" : "GeoTIFF"}; CRS ${s.crs}. ` +
    `Units ${res0.variables.map((v) => `${v} ${unitsOf(res0.info, v) ?? "?"}`).join(", ")}. ${costNote(s)}` +
    (params.format === "json" || params.format === "csv" ? ` format '${params.format}': a grid is stored as a GeoTIFF raster.` : "");
  return rasterOf(w, res0.variables.length === 1 ? metaOf(res0, res0.variables[0]) : { name: res0.variables.join(", "), units: undefined }, note);
}

async function info(params: Record<string, unknown>): Promise<RetrievedSeries> {
  const d = datasetOf(params);
  const main = d.stores[0];
  const i = await remoteInfo(main.spec, { extent: true });
  const others = await Promise.all(d.stores.slice(1).map(async (s) => ({ store: s.name, info: await storeInfo(s) })));
  const variables = [
    ...i.variables.map((v) => ({ store: main.name, name: v.name, long_name: v.long_name, units: v.units, dims: v.dims.join(","), chunks: v.chunks.join("x") })),
    ...others.flatMap((o) => o.info.variables.map((v) => ({ store: o.store, name: v.name, long_name: v.long_name, units: v.units, dims: v.dims.join(","), chunks: v.chunks.join("x") }))),
  ];
  const spatial = { reaches: i.features?.count, reach_id: "feature_id = NHDPlus v2 COMID", gridded: others.length ? "ldasout/forcing 1 km, rtout 250 m, Lambert conformal conic (lat_1 30, lat_2 60, lat_0 40, lon_0 -97, sphere R 6370 km)" : "none", domain: "CONUS" };
  const temporal = { ...i.time, first: iso(d.first), last: iso(d.last) };
  const metadata = { dataset: params.dataset, stores: d.stores.map((s) => s.spec.url), attrs: i.attrs, docs: ["https://registry.opendata.aws/nwm-archive/", "https://github.com/NOAA-Big-Data-Program/bdp-data-docs/blob/main/nwm/README.md"] };
  const which = params.info === undefined || params.info === "" ? undefined : String(params.info);
  const raw = which === "variables" ? variables : which === "spatial" ? spatial : which === "temporal" ? temporal : which === "metadata" ? metadata : { variables, spatial, temporal, metadata };
  return { points: [], raw, note: `${d.label} facts from the stores' own metadata (${which ?? "all sections"}).` };
}

// ── static fields: the model's geogrid ───────────────────────────────────────────────
//
// What the land model is told about each 1 km cell: NOAA's geo_em_CONUS.nc, the WPS geogrid
// the operational model runs on, kept in its code tree (9.6 GB, NetCDF 64-bit offset, read
// in place by byte ranges: container src/remote/netcdf3.mjs). The path carries
// the model's version; HYDRO_NWM_GEOGRID_URL points at another release's file.

export const NWM_GEOGRID_URL = "https://www.nco.ncep.noaa.gov/pmb/codes/nwprod/nwm.v3.1.6/parm/domain/geo_em_CONUS.nc";
const geogrid = (): StoreSpec => ({ url: process.env.HYDRO_NWM_GEOGRID_URL || NWM_GEOGRID_URL, format: "netcdf3", ttlHours: 24 * 30 });
// Beside it, the model's own setup on the same grid (wrfinput_CONUS.nc, NetCDF4, 1.9 GB): the
// values its land model starts from, among them the deep soil temperature lowered for each
// cell's elevation. HYDRO_NWM_SETUP_URL points at another release's file.
export const NWM_SETUP_URL = "https://www.nco.ncep.noaa.gov/pmb/codes/nwprod/nwm.v3.1.6/parm/domain/wrfinput_CONUS.nc";
const setup = (): StoreSpec => ({ url: process.env.HYDRO_NWM_SETUP_URL || NWM_SETUP_URL, format: "hdf5", ttlHours: 24 * 30 });

/** The geogrid's fields on the model's own cells. `monthly`: one field a month. The other
 *  variables of the file are on staggered grids, split by category, or undescribed. `setup`:
 *  read from the model's setup file, wrfinput_CONUS.nc, in place of the geogrid. */
export const NWM_STATIC_FIELDS: Record<string, { name: string; units?: string; monthly?: boolean; setup?: boolean }> = {
  LU_INDEX: { name: "land-use category (USGS, 24 categories)" },
  SCT_DOM: { name: "top-layer soil category (16 categories)" },
  SCB_DOM: { name: "bottom-layer soil category (16 categories)" },
  HGT_M: { name: "elevation", units: "m" },
  SOILTEMP: { name: "annual mean deep soil temperature at sea level (TMN is the one the NWM runs with)", units: "K" },
  SLOPECAT: { name: "slope category" },
  LANDMASK: { name: "land mask (1 land, 0 water)" },
  LAKE_DEPTH: { name: "lake depth", units: "m" },
  SNOALB: { name: "maximum snow albedo", units: "%" },
  VAR_SSO: { name: "variance of subgrid orography", units: "m2" },
  GREENFRAC: { name: "green vegetation fraction, 0 to 1", units: "1", monthly: true },
  TMN: { name: "deep soil temperature the NWM runs with, SOILTEMP lowered for the cell's elevation (wrfinput_CONUS.nc)", units: "K", setup: true },
  SHDMAX: { name: "largest green vegetation fraction of the year, in percent, 0 to 100 (wrfinput_CONUS.nc)", units: "%", setup: true },
  LAI12M: { name: "leaf area index", units: "m2/m2", monthly: true },
  ALBEDO12M: { name: "surface albedo", units: "%", monthly: true },
  XLAT_M: { name: "latitude of the cell center", units: "degrees_north" },
  XLONG_M: { name: "longitude of the cell center", units: "degrees_east" },
  COSALPHA: { name: "cosine of the grid's rotation from north" },
  SINALPHA: { name: "sine of the grid's rotation from north" },
};
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MAX_STATIC_FIELDS = 8;
const MAX_STATIC_SQ_DEGREES = 9;

async function staticFields(params: Record<string, unknown>): Promise<RetrievedSeries> {
  const names = listOf(params.variables);
  if (!names.length) throw new Error(`variables is required: one or more of ${Object.keys(NWM_STATIC_FIELDS).join(", ")}`);
  const unknown = names.filter((n) => !NWM_STATIC_FIELDS[n]);
  if (unknown.length) throw new Error(`static-fields has no variable ${unknown.map((n) => `'${n}'`).join(", ")}. It has: ${Object.entries(NWM_STATIC_FIELDS).map(([k, f]) => `${k} (${f.name})`).join(", ")}`);
  if (names.length > MAX_STATIC_FIELDS) throw new Error(`static-fields reads at most ${MAX_STATIC_FIELDS} variables per call (asked ${names.length}); split them`);
  const monthly = names.filter((n) => NWM_STATIC_FIELDS[n].monthly);
  let select: Record<string, number> | undefined;
  let monthNote = "";
  if (monthly.length) {
    if (params.month === undefined || params.month === "") throw new Error(`${monthly.join(", ")} ${monthly.length > 1 ? "are monthly fields" : "is a monthly field"}: give month, 1 (January) to 12`);
    const m = num(params.month, "month");
    if (!Number.isInteger(m) || m < 1 || m > 12) throw new Error(`month must be a whole number from 1 (January) to 12 (got ${JSON.stringify(params.month)})`);
    select = { month: m - 1 };
    monthNote = ` ${monthly.join(", ")} for ${MONTHS[m - 1]}.`;
  }
  const point = params.latitude !== undefined && params.latitude !== "" && params.longitude !== undefined && params.longitude !== "";
  const box = params.bbox !== undefined && params.bbox !== "";
  if (point === box) throw new Error("give latitude and longitude (the cell there), or bbox (a window of cells), not both");
  const fields = names.map((n) => `${n} ${NWM_STATIC_FIELDS[n].name}${NWM_STATIC_FIELDS[n].units ? ` (${NWM_STATIC_FIELDS[n].units})` : ""}`).join("; ");
  const inSetup = names.filter((n) => NWM_STATIC_FIELDS[n].setup);
  const inGeogrid = names.filter((n) => !NWM_STATIC_FIELDS[n].setup);
  const files = [inGeogrid.length ? "the model's geogrid (geo_em_CONUS.nc)" : "", inSetup.length ? `${inGeogrid.length ? "its" : "the model's"} setup (wrfinput_CONUS.nc)` : ""].filter(Boolean).join(" and ");
  const what = `NWM static fields from ${files}, on the 1 km Lambert conformal grid`;
  // A chunk of the file is whole rows, about 1 MB (56 rows of 4,608 cells).
  const maxChunks = 64;

  if (point) {
    const loc = { lat: num(params.latitude, "latitude"), lon: num(params.longitude, "longitude") };
    if (Math.abs(loc.lat) > 90 || Math.abs(loc.lon) > 180) throw new Error(`(${loc.lat}, ${loc.lon}) is not a latitude and longitude`);
    // The two files share the grid: the same cell in each.
    const reads = await Promise.all([
      inGeogrid.length ? remotePoints(geogrid(), { variables: inGeogrid, points: [loc], select, maxChunks }) : null,
      inSetup.length ? remotePoints(setup(), { variables: inSetup, points: [loc], maxChunks }) : null,
    ]);
    const res = reads.find(Boolean)!;
    const p = res.points[0];
    const row: Record<string, unknown> = { latitude: p.lat ?? null, longitude: p.lon ?? null, ...(select ? { month: select.month + 1 } : {}) };
    for (const r of reads) for (const n of names) if (r?.points[0].values[n]) row[n] = r.points[0].values[n][0] ?? null;
    const note = `${what}: the cell whose center is nearest (${loc.lat}, ${loc.lon}), at (${p.lat}, ${p.lon}), row ${p.cell?.[0]} and column ${p.cell?.[1]} of the grid counted from its south-west corner. ` +
      `${fields}.${monthNote} ${costNote(res)}`;
    return tableOf([row], params.format, note, { variableName: names.join(", "), units: names.length === 1 ? NWM_STATIC_FIELDS[names[0]].units : undefined });
  }

  const bbox = bboxOf(params.bbox);
  const sq = (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]);
  if (sq > MAX_STATIC_SQ_DEGREES) throw new Error(`static-fields is capped at ${MAX_STATIC_SQ_DEGREES} square degrees per call (asked ${sq.toFixed(2)}); use a smaller bbox`);
  if (inSetup.length && inGeogrid.length) {
    throw new Error(`${inSetup.join(", ")} ${inSetup.length > 1 ? "come" : "comes"} from the model's setup file and ${inGeogrid.join(", ")} from its geogrid: over a bbox, ask for each file's fields in a call of their own`);
  }
  const output = params.format === "netcdf" && names.length === 1 ? "netcdf" : "geotiff";
  const w = await remoteWindow(inSetup.length ? setup() : geogrid(), { variables: names, bbox, select, output, maxChunks });
  const s = w.summary;
  const note =
    `${what} over [${bbox.join(", ")}]: ${s.width}x${s.height} cells of 1 km, ${s.bands} band(s) in the order ${names.join(", ")}, ${output === "netcdf" ? "NetCDF" : "GeoTIFF"}; CRS ${s.crs}. ` +
    `${fields}.${monthNote} ${costNote(s)}` +
    (params.format === "json" || params.format === "csv" ? ` format '${params.format}': a grid is stored as a GeoTIFF raster.` : "") +
    (params.format === "netcdf" && names.length > 1 ? " format 'netcdf' holds one variable: several are stored as a GeoTIFF, a band each." : "");
  const only = names.length === 1 ? NWM_STATIC_FIELDS[names[0]] : undefined;
  return rasterOf(w, only ? { name: only.name, units: only.units } : { name: names.join(", "), units: undefined }, note);
}

/** Params of the five gridded datatypes, in the adapter's terms. */
function reachLocation(params: Record<string, unknown>): { lat: number; lon: number } | { featureId: number } {
  const comid = params.comid;
  if (comid !== undefined && comid !== "") return { featureId: Math.floor(num(comid, "comid")) };
  if (params.latitude !== undefined && params.longitude !== undefined) return { lat: num(params.latitude, "latitude"), lon: num(params.longitude, "longitude") };
  throw new Error("give comid, or latitude and longitude");
}

export const NWM_GRIDDED_DATATYPES = ["point-data", "grid-data", "timeseries-data", "dataset-info", "bulk-extraction", "static-fields"];

export async function retrieveNwmGridded(datatype: string, params: Record<string, unknown>): Promise<RetrievedSeries> {
  switch (datatype) {
    case "point-data":
      return points(params, listOf(params.variables), [reachLocation(params)], "reach");
    case "timeseries-data":
      return points(params, listOf(params.variable), locationsOf(params.locations), "location");
    case "grid-data":
      return area(params, false);
    case "bulk-extraction":
      return area(params, true);
    case "dataset-info":
      return info(params);
    case "static-fields":
      return staticFields(params);
    default:
      throw new Error(`nwm has no gridded datatype '${datatype}'`);
  }
}
