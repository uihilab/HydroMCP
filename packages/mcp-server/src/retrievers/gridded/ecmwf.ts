// Native ECMWF retrieval: open data (no key) and the Copernicus Climate Data Store (CDS).
//
// Open data (grib2-data): https://data.ecmwf.int/forecasts/{YYYYMMDD}/{HH}z/{model}/0p25/
// {stream}/{YYYYMMDDHH}0000-{step}h-{stream}-{type}.grib2 (~100-150 MB), with a JSON-lines
// .index giving each field's byte offset/length. One field (param [+ levelist]) is fetched
// with an HTTP Range (~0.5-1 MB, global 0.25°) through the gridded cache and decoded by the
// transform container into a GeoTIFF of the whole field. Only the latest ~2-3 days of runs
// are kept by ECMWF.
//   Decoding goes through GDAL (raster.decode to EPSG:4326), not SciWrid: every ECMWF
//   open-data field is CCSDS/AEC-packed (GRIB2 data representation template 5.42), which
//   SciWrid reads the metadata of but cannot decode ("Failed to decode variable").
//
// CDS (era5*, grid-data, seasonal-forecast, climate-projections, point-data,
// timeseries-data): the asynchronous OGC API Processes flow, with the personal access
// token (HYDRO_KEY_ECMWF) as PRIVATE-TOKEN, sent only to cds.climate.copernicus.eu:
//   1. POST {CDS}/processes/{dataset}/execution {"inputs": {...}} → 201 {jobID, status}
//   2. poll GET {CDS}/jobs/{jobID} every POLL_MS until "successful" (in progress:
//      accepted | running; failed | rejected | dismissed | deleted end it)
//   3. GET {CDS}/jobs/{jobID}/results → {asset: {value: {href, type, file:size}}}
//   4. GET the href WITHOUT the token (object store) into the gridded cache.
// The wait is bounded (MAX_WAIT_MS). A job still queued after that fails with its id; the
// same request later picks the job up again instead of submitting a duplicate — job ids
// (and, once downloaded, the result file) are kept per dataset+inputs under
// _gridded_cache/cds_jobs/. The file (NetCDF / GRIB / zip / CSV) is then reduced to what
// was asked: a point series (CSV rows, or raster.extractPoint on NetCDF) or a GeoTIFF window
// over `area` (raster.extractGrid, or GDAL warp for GRIB editions SciWrid can't read).
// Each CDS dataset's licence must be accepted on the CDS website first, else every POST
// answers 403 "required licences not accepted".
//
// Before a new job is submitted, the request is checked against the dataset's constraints
// (which values exist given the others), so an impossible combination (a CMIP6 model
// without that experiment, a level on a surface variable) fails at once, naming the valid
// values, instead of queueing a job that fails with a bare "RoocsValueError".

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import type { RetrievedSeries } from "../usgs.ts";
import type { RetrievalAuth } from "../registry.ts";
import { PlanOnly, isPlan } from "../../lib/plan.ts";
import { fetchCached, type CachedFile } from "../../gridded/cache.ts";
import { findMessages, parseEcmwfIndex, type GribMessage } from "../../gridded/grib-index.ts";
import { gridInfo, gridWindow, pointSeries, windowSize } from "../../gridded/decode.ts";
import { callContainer, containerUrl } from "../../geo/remote.ts";
import { sharedBlobRoot } from "../../context.ts";

export const OPEN_DATA = "https://data.ecmwf.int/forecasts";
export const CDS = "https://cds.climate.copernicus.eu/api/retrieve/v1";
const CDS_HOST = "cds.climate.copernicus.eu";

/** Poll cadence and bound for CDS jobs (mutable so tests can shorten them). */
export const CDS_TIMING = { pollMs: 5_000, maxWaitMs: 240_000 };
/** Largest CDS result this server downloads. */
const MAX_RESULT_BYTES = 2 * 1024 ** 3;
const JOBS_DIR = "_gridded_cache/cds_jobs";

// ------------------------------------------------------------------ units

/** ECMWF open-data param short names (ECMWF parameter database units). */
const OPEN_PARAMS: Record<string, [string, string]> = {
  "2t": ["K", "2 m temperature"],
  "2d": ["K", "2 m dewpoint temperature"],
  skt: ["K", "skin temperature"],
  tp: ["m", "total precipitation, accumulated from the run start (m of water)"],
  tprate: ["kg m-2 s-1", "total precipitation rate"],
  sf: ["m", "snowfall (m of water equivalent)"],
  ro: ["m", "runoff, accumulated (m)"],
  msl: ["Pa", "mean sea level pressure"],
  sp: ["Pa", "surface pressure"],
  "10u": ["m/s", "10 m u wind"],
  "10v": ["m/s", "10 m v wind"],
  "100u": ["m/s", "100 m u wind"],
  "100v": ["m/s", "100 m v wind"],
  "10fg": ["m/s", "10 m wind gust"],
  tcc: ["1", "total cloud cover (0-1)"],
  tcwv: ["kg m-2", "total column water vapor"],
  tcw: ["kg m-2", "total column water"],
  ssrd: ["J m-2", "surface solar radiation downwards, accumulated"],
  strd: ["J m-2", "surface thermal radiation downwards, accumulated"],
  sd: ["m", "snow depth (m of water equivalent)"],
  swh: ["m", "significant height of combined waves and swell"],
  mwp: ["s", "mean wave period"],
  mwd: ["degree", "mean wave direction"],
  pp1d: ["s", "peak wave period"],
  t: ["K", "temperature"],
  gh: ["gpm", "geopotential height"],
  z: ["m2 s-2", "geopotential"],
  q: ["kg/kg", "specific humidity"],
  r: ["%", "relative humidity"],
  u: ["m/s", "u wind"],
  v: ["m/s", "v wind"],
  w: ["Pa/s", "vertical velocity"],
  vo: ["1/s", "vorticity"],
  d: ["1/s", "divergence"],
  vsw: ["m3/m3", "volumetric soil moisture"],
  sot: ["K", "soil temperature"],
  mucape: ["J/kg", "most-unstable CAPE"],
};

/** CDS (ERA5 / C3S) variable names and the netCDF/CSV short names they come back as. */
const CDS_VARS: Record<string, { units: string; standard?: string }> = {
  "2m_temperature": { units: "K", standard: "air_temperature" },
  t2m: { units: "K", standard: "air_temperature" },
  "2m_dewpoint_temperature": { units: "K" },
  d2m: { units: "K" },
  skin_temperature: { units: "K" },
  skt: { units: "K" },
  total_precipitation: { units: "m", standard: "precipitation" },
  tp: { units: "m", standard: "precipitation" },
  runoff: { units: "m", standard: "runoff" },
  ro: { units: "m", standard: "runoff" },
  surface_runoff: { units: "m", standard: "runoff" },
  sro: { units: "m", standard: "runoff" },
  sub_surface_runoff: { units: "m" },
  ssro: { units: "m" },
  surface_pressure: { units: "Pa" },
  sp: { units: "Pa" },
  mean_sea_level_pressure: { units: "Pa" },
  msl: { units: "Pa" },
  "10m_u_component_of_wind": { units: "m/s" },
  u10: { units: "m/s" },
  "10m_v_component_of_wind": { units: "m/s" },
  v10: { units: "m/s" },
  snow_depth: { units: "m" },
  sd: { units: "m" },
  total_evaporation: { units: "m" },
  e: { units: "m" },
  potential_evaporation: { units: "m" },
  pev: { units: "m" },
  surface_solar_radiation_downwards: { units: "J m-2" },
  ssrd: { units: "J m-2" },
  volumetric_soil_water_layer_1: { units: "m3/m3" },
  swvl1: { units: "m3/m3" },
  // CMIP6 (CF names, CMIP units)
  near_surface_air_temperature: { units: "K", standard: "air_temperature" },
  tas: { units: "K", standard: "air_temperature" },
  precipitation: { units: "kg m-2 s-1", standard: "precipitation_rate" },
  pr: { units: "kg m-2 s-1", standard: "precipitation_rate" },
  total_runoff: { units: "kg m-2 s-1" },
  mrro: { units: "kg m-2 s-1" },
};

// ------------------------------------------------------------------ container helpers

async function op(name: string, params: Record<string, unknown>, ref: string) {
  let resp;
  try {
    resp = await callContainer(name, params, { data: ref });
  } catch (e) {
    const why = (e as Error).name === "AbortError" ? "timed out" : (e as Error).message;
    throw new Error(`gridded data needs the transform container, which is unavailable at ${containerUrl()} (${why}).`);
  }
  if (resp.error) throw new Error(`${name}: ${resp.error.message}`);
  return resp;
}

/** GDAL warp to EPSG:4326 (optionally onto a bbox grid) → GeoTIFF bytes. GDAL reads the
 *  CCSDS-packed GRIB2 and GRIB1 that SciWrid can't. raster.decode is raster.reproject without
 *  the GeoTIFF-only check that refuses a GRIB to callers. */
async function warpToGeoTiff(ref: string, target?: { bbox: number[]; width: number; height: number }): Promise<Buffer> {
  const resp = await op("raster.decode", { "output-crs": "EPSG:4326", ...(target ? { bbox: target.bbox, size: [target.width, target.height] } : {}) }, ref);
  if (!resp.outputRef) throw new Error("raster.decode returned no output");
  const out = join(sharedBlobRoot(), resp.outputRef);
  try {
    return await readFile(out);
  } finally {
    await rm(out, { force: true });
  }
}

const tiff = (bytes: Buffer) => ({ __binary__: true, contentType: "image/tiff", bytes });
const polygon = ([w, s, e, n]: number[]) => ({ type: "Polygon", coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] });

// ------------------------------------------------------------------ open data

const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());

export function openDataUrl(p: Record<string, unknown>): string {
  const date = str(p.date).replace(/-/g, "");
  if (!/^\d{8}$/.test(date)) throw new Error(`ecmwf grib2-data date must be YYYYMMDD; got '${p.date ?? ""}'.`);
  const time = str(p.time).replace(/z$/i, "").padStart(2, "0");
  if (!["00", "06", "12", "18"].includes(time)) throw new Error(`ecmwf grib2-data time must be 00, 06, 12 or 18; got '${p.time ?? ""}'.`);
  const step = str(p.step);
  if (!/^\d+$/.test(step)) throw new Error(`ecmwf grib2-data step must be a forecast hour (0, 3, ..., 360); got '${p.step ?? ""}'.`);
  const stream = str(p.stream);
  const type = str(p.type);
  if (!stream || !type) throw new Error("ecmwf grib2-data needs stream (oper|enfo|wave|waef|scda|scwv) and type (fc|ef|ep).");
  const model = str(p.model) || "ifs";
  return `${OPEN_DATA}/${date}/${time}z/${model}/0p25/${stream}/${date}${time}0000-${step}h-${stream}-${type}.grib2`;
}

/** The one field to fetch: param (+ levelist); for an ensemble file the control forecast
 *  when present, else its lowest-numbered member. */
export function pickField(msgs: GribMessage[], param: string, levelist?: string): { msg: GribMessage; note?: string } {
  if (!param) {
    const params = [...new Set(msgs.map((m) => m.fields.param))].sort();
    throw new Error(`ecmwf grib2-data needs param (the whole file is ~150 MB). This file has: ${params.join(", ")}.`);
  }
  const hits = findMessages(msgs, { param, ...(levelist ? { levelist } : {}) });
  if (!hits.length) {
    const same = findMessages(msgs, { param });
    if (same.length && levelist) {
      const levels = [...new Set(same.map((m) => m.fields.levelist).filter(Boolean))];
      throw new Error(`ecmwf: '${param}' is ${levels.length ? `on levels ${levels.join(", ")}` : "a single-level field (drop levelist)"}, not levelist ${levelist}.`);
    }
    const params = [...new Set(msgs.map((m) => m.fields.param))].sort();
    throw new Error(`ecmwf: this file has no param '${param}'. It has: ${params.join(", ")}.`);
  }
  const levels = [...new Set(hits.map((m) => m.fields.levelist).filter(Boolean))];
  if (levels.length > 1) {
    throw new Error(`ecmwf: '${param}' is on several pressure levels; add levelist, one of ${levels.sort((a, b) => Number(a) - Number(b)).join(", ")}.`);
  }
  if (hits.length === 1) return { msg: hits[0] };
  const cf = hits.find((m) => m.fields.type === "cf");
  if (cf) return { msg: cf, note: `control forecast of ${hits.length} ensemble fields` };
  const byNumber = [...hits].sort((a, b) => Number(a.fields.number ?? 0) - Number(b.fields.number ?? 0));
  return { msg: byNumber[0], note: `ensemble member ${byNumber[0].fields.number} of ${hits.length} (no control forecast in this file)` };
}

async function openData(params: Record<string, unknown>): Promise<RetrievedSeries> {
  const url = openDataUrl(params);
  const base = url.replace(/\.grib2$/, "");
  let index: CachedFile;
  try {
    // A published run's files never change; runs older than ~3 days are deleted upstream.
    index = await fetchCached(`${base}.index`, { ext: ".index" });
  } catch (e) {
    if (/HTTP 404|not found/.test((e as Error).message)) {
      throw new Error(
        `ecmwf open data has no ${base.split("/").pop()} (HTTP 404): ECMWF keeps only the latest ~2-3 days of runs, a run appears ` +
          `~7-9 h after its time, 00/12Z runs reach 360 h and 06/18Z runs 144 h, and steps depend on the stream.`
      );
    }
    throw e;
  }
  const { msg, note } = pickField(parseEcmwfIndex(index.bytes.toString("utf8")), str(params.param), str(params.levelist) || undefined);
  const field = await fetchCached(url, { range: [msg.offset, msg.end], ext: ".grib2" });
  const bytes = await warpToGeoTiff(field.ref);
  const unit = OPEN_PARAMS[msg.fields.param];
  return {
    points: [],
    raw: tiff(bytes),
    ...(unit ? { units: unit[0] } : {}),
    variableName: `${msg.fields.param}${msg.fields.levelist ? ` ${msg.fields.levelist} hPa` : ""}`,
    geometry: polygon([-180, -90, 180, 90]),
    note:
      `ECMWF ${str(params.model) || "ifs"} ${msg.fields.stream} ${msg.fields.param}${unit ? ` (${unit[1]}, ${unit[0]})` : ""}, ` +
      `run ${msg.fields.date} ${msg.fields.time}Z step ${msg.fields.step} h${note ? `, ${note}` : ""}; global 0.25° GeoTIFF (EPSG:4326).`,
  };
}

// ------------------------------------------------------------------ CDS job flow

interface JobRecord {
  jobID: string;
  dataset: string;
  submitted: string;
  result?: { ref: string; type: string; bytes: number };
}

interface JobStatus {
  jobID: string;
  status: string;
}

const IN_PROGRESS = new Set(["accepted", "running"]);
const FAILED = new Set(["failed", "rejected", "dismissed", "deleted"]);

/** Canonical JSON (sorted keys), so the same request always maps to the same job. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

export const jobKey = (dataset: string, inputs: Record<string, unknown>): string =>
  createHash("sha256").update(`${dataset}|${canonical(inputs)}`).digest("hex").slice(0, 32);

const jobPath = (key: string) => join(sharedBlobRoot(), JOBS_DIR, `${key}.json`);

async function readRecord(key: string): Promise<JobRecord | null> {
  try {
    return JSON.parse(await readFile(jobPath(key), "utf8")) as JobRecord;
  } catch {
    return null;
  }
}

async function writeRecord(key: string, rec: JobRecord): Promise<void> {
  await mkdir(join(sharedBlobRoot(), JOBS_DIR), { recursive: true });
  const tmp = `${jobPath(key)}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(rec, null, 2));
  await rename(tmp, jobPath(key));
}

/** The vendor's own words from an error body (OGC problem document or plain text). */
async function problem(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const j = JSON.parse(text) as { title?: string; detail?: string; message?: string; traceback?: string };
    // A failed job's reason is only in `traceback`; its last line names the error.
    const trace = typeof j.traceback === "string" ? j.traceback.trim().split(/\r?\n/).filter((l) => l.trim()).at(-1) : undefined;
    const parts = [j.title, j.detail, j.message, trace].filter((x) => typeof x === "string" && x.trim());
    if (parts.length) return parts.join(": ").replace(/\s+/g, " ").slice(0, 400);
  } catch {
    /* not JSON */
  }
  return text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
}

function tokenHeaders(auth: RetrievalAuth): Record<string, string> {
  return { "PRIVATE-TOKEN": auth.key, Accept: "application/json" };
}

async function cdsFetch(url: string, auth: RetrievalAuth, init: RequestInit = {}): Promise<Response> {
  // The token goes to the CDS API host over https only (never to the download href).
  const u = new URL(url);
  if (u.protocol !== "https:" || u.hostname !== CDS_HOST) throw new Error(`refusing to send the CDS token to ${u.host}`);
  return fetch(url, { ...init, headers: { ...tokenHeaders(auth), ...((init.headers as Record<string, string>) ?? {}) }, signal: AbortSignal.timeout(60_000) });
}

async function submit(dataset: string, inputs: Record<string, unknown>, auth: RetrievalAuth): Promise<JobStatus> {
  const res = await cdsFetch(`${CDS}/processes/${dataset}/execution`, auth, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ inputs }),
  });
  if (!res.ok) {
    const why = await problem(res);
    const hint =
      res.status === 403 && /licen[cs]e/i.test(why)
        ? ` Accept the license of '${dataset}' on https://cds.climate.copernicus.eu/datasets/${dataset} (Download tab, 'Terms of use'), signed in as the token's owner.`
        : res.status === 401
          ? " The CDS token (HYDRO_KEY_ECMWF) was not accepted; copy it again from your CDS profile page."
          : "";
    throw new Error(`CDS ${dataset} -> HTTP ${res.status}: ${why.replace(/[.\s]+$/, "")}.${hint}`);
  }
  const job = (await res.json()) as JobStatus;
  if (!job.jobID) throw new Error(`CDS ${dataset} accepted the request but returned no job id.`);
  return job;
}

/** Params the constraints can't judge: free-form (area, location), ranges (date), or
 *  output options. */
const UNCONSTRAINED = new Set(["area", "location", "date", "data_format", "download_format"]);

/** "01" and "1", "00:00" and "0:00" are the same value to CDS. */
const sameValue = (v: string) => v.trim().toLowerCase().replace(/\b0+(\d)/g, "$1");

/**
 * What's wrong with `inputs` according to the dataset's constraints (the values that exist
 * given the other selections), or [] when it's fine or the constraints can't be had.
 * A value missing from a non-empty list is the actionable problem; a param whose list is
 * empty isn't offered at all with the other selections.
 */
export function constraintProblems(inputs: Record<string, unknown>, allowed: Record<string, unknown>): string[] {
  const wrong: string[] = [];
  const unoffered: string[] = [];
  for (const [k, v] of Object.entries(inputs)) {
    const ok = allowed[k];
    if (UNCONSTRAINED.has(k) || !Array.isArray(ok)) continue;
    const values = (Array.isArray(v) ? v : [v]).map(String);
    if (!ok.length) {
      unoffered.push(k);
      continue;
    }
    const have = new Set(ok.map((x) => sameValue(String(x))));
    const bad = values.filter((x) => !have.has(sameValue(x)));
    if (bad.length) {
      const list = ok.length > 15 ? `${ok.slice(0, 15).join(", ")}, ... (${ok.length} in all)` : ok.join(", ");
      wrong.push(`${k} '${bad.join(", ")}' isn't available with the other selections; available: ${list}`);
    }
  }
  if (wrong.length) return wrong;
  const judged = Object.keys(inputs).filter((k) => !UNCONSTRAINED.has(k) && Array.isArray(allowed[k]));
  // Nothing is offered for any of them: the combination as a whole doesn't exist.
  if (unoffered.length && unoffered.length === judged.length) {
    return [`no data for ${judged.map((k) => `${k}=${inputs[k]}`).join(", ")}`];
  }
  return unoffered.map((k) => `${k} isn't offered with the other selections; leave it out`);
}

/** Refuse inputs the dataset's constraints rule out, before a job is spent on them. */
async function checkConstraints(dataset: string, inputs: Record<string, unknown>, auth: RetrievalAuth): Promise<void> {
  let allowed: Record<string, unknown>;
  try {
    const res = await cdsFetch(`${CDS}/processes/${dataset}/constraints`, auth, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inputs }),
    });
    if (!res.ok) return; // no constraints to go on: let CDS judge the job
    allowed = (await res.json()) as Record<string, unknown>;
  } catch {
    return;
  }
  const problems = constraintProblems(inputs, allowed);
  if (problems.length) throw new Error(`CDS ${dataset} has no data for this request: ${problems.join("; ")}.`);
}

/** A job's status, or null when CDS no longer knows it (expired / deleted). */
async function jobStatus(jobID: string, auth: RetrievalAuth): Promise<JobStatus | null> {
  const res = await cdsFetch(`${CDS}/jobs/${jobID}`, auth);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`CDS job ${jobID} status -> HTTP ${res.status}: ${await problem(res)}`);
  return (await res.json()) as JobStatus;
}

async function failureDetail(jobID: string, auth: RetrievalAuth): Promise<string> {
  try {
    const res = await cdsFetch(`${CDS}/jobs/${jobID}/results`, auth);
    return await problem(res);
  } catch (e) {
    return (e as Error).message;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait (bounded) for a job to finish; throws when it failed or is still queued. */
async function waitFor(job: JobStatus, dataset: string, auth: RetrievalAuth, key: string): Promise<void> {
  const t0 = Date.now();
  let status = job.status;
  for (;;) {
    if (status === "successful") return;
    if (FAILED.has(status)) {
      const detail = await failureDetail(job.jobID, auth);
      await rm(jobPath(key), { force: true }); // the next identical request resubmits
      // The constraints passed, so a CMIP6 subsetting error is usually an area smaller
      // than one model grid cell (MIROC6 fails on a 1° box, works on 3°).
      const hint = dataset === "projections-cmip6" && /Roocs/i.test(detail)
        ? " The CMIP6 subsetter found nothing to cut: if the area is smaller than one model grid cell (about 1-2.5°, by model), widen it."
        : "";
      throw new Error(`CDS ${dataset} job ${job.jobID} ${status}: ${detail}.${hint}`);
    }
    if (!IN_PROGRESS.has(status)) throw new Error(`CDS ${dataset} job ${job.jobID} has an unknown status '${status}'.`);
    if (Date.now() - t0 >= CDS_TIMING.maxWaitMs) {
      throw new Error(
        `CDS ${dataset} job ${job.jobID} is still ${status} after ${Math.round(CDS_TIMING.maxWaitMs / 1000)} s (the CDS queue can take minutes to ` +
          `hours). Ask again with exactly the same params later: this job is picked up again, not resubmitted.`
      );
    }
    await sleep(CDS_TIMING.pollMs);
    const now = await jobStatus(job.jobID, auth);
    if (!now) throw new Error(`CDS ${dataset} job ${job.jobID} disappeared while waiting (deleted or expired); ask again to resubmit.`);
    status = now.status;
  }
}

const EXT_BY_TYPE: [RegExp, string][] = [
  [/netcdf|x-netcdf|\.nc$/i, ".nc"],
  [/grib|\.grib2?$|\.grb2?$/i, ".grib"],
  [/zip|\.zip$/i, ".zip"],
  [/csv|\.csv$/i, ".csv"],
];
const extFor = (type: string, href: string) => EXT_BY_TYPE.find(([re]) => re.test(type) || re.test(href))?.[1] ?? ".bin";

/**
 * Run (or resume) the CDS job for dataset+inputs and return its result file in the
 * gridded cache. A finished job's file is reused; a queued one is re-polled, not resubmitted.
 */
export async function cdsResult(dataset: string, inputs: Record<string, unknown>, auth: RetrievalAuth | undefined): Promise<CachedFile & { type: string }> {
  if (!auth?.key) throw new Error("ecmwf CDS datasets need a CDS personal access token in HYDRO_KEY_ECMWF (https://cds.climate.copernicus.eu/how-to-api).");
  const key = jobKey(dataset, inputs);
  const rec = await readRecord(key);
  if (rec?.result) {
    try {
      await stat(join(sharedBlobRoot(), rec.result.ref));
      const path = join(sharedBlobRoot(), rec.result.ref);
      return { ref: rec.result.ref, path, bytes: await readFile(path), hit: true, type: rec.result.type };
    } catch {
      /* evicted: fetch the job's result again (or resubmit if the job expired) */
    }
  }

  let job = rec?.jobID ? await jobStatus(rec.jobID, auth) : null;
  if (isPlan()) {
    if (rec?.result) throw new PlanOnly(`The CDS result for this request is cached; the call returns at once. Nothing was submitted.`);
    if (job) throw new PlanOnly(`A CDS job for this request (${job.jobID}) is already ${job.status ?? "queued"}; the call waits for it. Nothing new was submitted.`);
    await checkConstraints(dataset, inputs, auth);
    throw new PlanOnly(cdsEstimate(dataset, inputs));
  }
  if (!job) {
    await checkConstraints(dataset, inputs, auth);
    job = await submit(dataset, inputs, auth);
    await writeRecord(key, { jobID: job.jobID, dataset, submitted: new Date().toISOString() });
  }
  await waitFor(job, dataset, auth, key);

  const res = await cdsFetch(`${CDS}/jobs/${job.jobID}/results`, auth);
  if (!res.ok) throw new Error(`CDS ${dataset} job ${job.jobID} results -> HTTP ${res.status}: ${await problem(res)}`);
  const asset = ((await res.json()) as { asset?: { value?: { href?: string; type?: string; "file:size"?: number } } }).asset?.value;
  if (!asset?.href) throw new Error(`CDS ${dataset} job ${job.jobID} finished but lists no result file.`);
  const size = Number(asset["file:size"] ?? 0);
  if (size > MAX_RESULT_BYTES) {
    throw new Error(`CDS ${dataset} job ${job.jobID} produced ${(size / 1024 ** 3).toFixed(1)} GB; ask for a smaller area, fewer variables or fewer times.`);
  }
  const type = asset.type ?? "";
  // The object-store link is pre-authorised: no token.
  const file = await fetchCached(asset.href, { ext: extFor(type, asset.href), timeoutMs: 600_000 });
  await writeRecord(key, {
    jobID: job.jobID,
    dataset,
    submitted: rec?.submitted ?? new Date().toISOString(),
    result: { ref: file.ref, type, bytes: file.bytes.length },
  });
  return { ...file, type };
}

// ------------------------------------------------------------------ result files

/** Entries of a zip archive (stored or deflated; no zip64). */
export function unzip(buf: Buffer): { name: string; data: Buffer }[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip archive (no end-of-central-directory record)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (p === 0xffffffff) throw new Error("zip64 archives are not supported");
  const out: { name: string; data: Buffer }[] = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("corrupt zip central directory");
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    if (!name.endsWith("/")) {
      if (method === 0) out.push({ name, data: Buffer.from(raw) });
      else if (method === 8) out.push({ name, data: inflateRawSync(raw) });
      else throw new Error(`zip entry ${name} uses unsupported compression method ${method}`);
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const isZip = (b: Buffer) => b.length > 4 && b.readUInt32LE(0) === 0x04034b50;
const DATA_EXT = /\.(nc|nc4|netcdf|grib2?|grb2?|csv)$/i;

/** A zip's data file, written next to it in the cache so the container can read it. */
async function unpacked(file: CachedFile): Promise<{ ref: string; bytes: Buffer; name: string }> {
  if (!isZip(file.bytes)) return { ref: file.ref, bytes: file.bytes, name: file.ref };
  const entries = unzip(file.bytes);
  const entry = entries.find((e) => DATA_EXT.test(e.name)) ?? entries[0];
  if (!entry) throw new Error("the CDS result zip is empty");
  const ext = /\.[a-z0-9]+$/i.exec(entry.name)?.[0] ?? ".bin";
  const ref = `${file.ref.replace(/\.[^./]+$/, "")}_${createHash("sha256").update(entry.name).digest("hex").slice(0, 8)}${ext}`;
  const path = join(sharedBlobRoot(), ref);
  try {
    await stat(path);
  } catch {
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, entry.data);
    await rename(tmp, path);
  }
  return { ref, bytes: entry.data, name: entry.name };
}

/** Coordinate and cell-bounds variables a CF NetCDF lists beside the data (CMIP6 files put
 *  time_bnds, lat_bnds, lon_bnds first). */
const NOT_DATA = /(_bnds|_bounds)$|^(time|valid_time|lat|lon|latitude|longitude|height|plev|bnds|crs|number|expver|step|forecast_reference_time|forecast_period)$/i;

/** The data variable to read: `wanted` when the file has it, else the one data variable
 *  (CDS names a CMIP6 variable by its request name, the file by its short name: tas). */
export function dataVariable(names: string[], wanted: string): string | undefined {
  if (names.includes(wanted)) return wanted;
  const data = names.filter((n) => !NOT_DATA.test(n));
  return data[0] ?? names[0];
}

const COORD_COLS = new Set(["latitude", "longitude", "lat", "lon", "number", "expver", "step", "surface", "heightaboveground", "depthbelowlandlayer", "entireatmosphere"]);

/** A CDS point CSV → one value column as a series (the first variable column). */
export function parseCdsCsv(text: string): { variable: string; points: [string, number | null][]; others: string[] } {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("#"));
  if (lines.length < 2) throw new Error("the CDS CSV has no data rows");
  const header = lines[0].split(",").map((h) => h.trim().replace(/^"|"$/g, ""));
  const timeCol = header.findIndex((h) => /^(valid_time|time|date|datetime)$/i.test(h));
  if (timeCol < 0) throw new Error(`the CDS CSV has no time column (columns: ${header.join(", ")})`);
  const valueCols = header.map((h, i) => [h, i] as const).filter(([h, i]) => i !== timeCol && !COORD_COLS.has(h.toLowerCase()));
  if (!valueCols.length) throw new Error(`the CDS CSV has no value column (columns: ${header.join(", ")})`);
  const [variable, col] = valueCols[0];
  const points = lines.slice(1).map((l) => {
    const cells = l.split(",");
    const t = cells[timeCol].trim().replace(/^"|"$/g, "");
    const time = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(t) ? `${t.replace(" ", "T")}${t.length === 16 ? ":00" : ""}Z` : t;
    const v = Number(cells[col]);
    return [time, cells[col]?.trim() === "" || !Number.isFinite(v) ? null : v] as [string, number | null];
  });
  return { variable, points, others: valueCols.slice(1).map(([h]) => h) };
}

/** A dry run's answer for a CDS request: the fields it asks for, about how big the result is,
 *  and that it queues. The CDS accepted the request's values (the constraints check). */
function cdsEstimate(dataset: string, inputs: Record<string, unknown>): string {
  const count = (k: string) => Math.max(1, listOf(inputs[k]).length);
  const point = dataset.endsWith("-timeseries");
  let values: number;
  let what: string;
  if (point) {
    const [a, b] = String(inputs.date ?? "").split("/");
    const days = a && b ? Math.max(1, Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000) + 1) : 1;
    values = days * 24 * count("variable");
    what = `${days} day(s) of hourly values x ${count("variable")} variable(s) at one point`;
  } else {
    const fields = ["variable", "year", "month", "day", "time", "leadtime_month", "product_type"].reduce((n, k) => n * count(k), 1);
    const deg = Object.values(CDS_DATATYPES).find((d) => d.dataset === dataset)?.deg ?? 0.25;
    const area = Array.isArray(inputs.area) ? (inputs.area as number[]) : null;
    const cells = area ? (Math.abs(area[0] - area[2]) / deg + 1) * (Math.abs(area[3] - area[1]) / deg + 1) : (180 / deg + 1) * (360 / deg);
    values = fields * cells;
    what = `${fields} field(s) of about ${Math.round(cells).toLocaleString("en-US")} cells${area ? "" : " (global)"}`;
  }
  const size = values * 4;
  return (
    `One CDS job for ${dataset}: ${what}, about ${size >= 1e6 ? `${(size / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1e3))} KB`} of values. ` +
    `The CDS accepted these values. Jobs queue there: usually 1-10 minutes, longer when the CDS is busy; the result is cached, so asking again is instant. Nothing was submitted.`
  );
}

// ------------------------------------------------------------------ CDS datatypes

/** Datatype → CDS dataset, how its result is reduced, and its native grid spacing (°). */
const CDS_DATATYPES: Record<string, { dataset: string; kind: "window" | "point"; deg: number }> = {
  era5: { dataset: "reanalysis-era5-single-levels", kind: "window", deg: 0.25 },
  "seasonal-forecast": { dataset: "seasonal-monthly-single-levels", kind: "window", deg: 1 },
  "climate-projections": { dataset: "projections-cmip6", kind: "window", deg: 1 },
  "point-data": { dataset: "reanalysis-era5-single-levels-timeseries", kind: "point", deg: 0.25 },
};

/** Values of a param as a list (arrays, or comma-separated text). */
const listOf = (v: unknown): string[] =>
  v === undefined || v === null || v === "" ? [] : (Array.isArray(v) ? v : String(v).split(",")).map((x) => String(x).trim()).filter(Boolean);

/** [N, W, S, E] from an array, JSON text or "N,W,S,E". */
export function parseArea(v: unknown): number[] | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  let a: unknown = v;
  if (typeof v === "string") {
    try {
      a = JSON.parse(v.trim().startsWith("[") ? v : `[${v}]`);
    } catch {
      a = null;
    }
  }
  const n = Array.isArray(a) ? a.map(Number) : [];
  if (n.length !== 4 || n.some((x) => !Number.isFinite(x))) throw new Error("ecmwf area must be [North, West, South, East] in degrees, e.g. [41,-5,40,-4].");
  const [north, west, south, east] = n;
  if (north <= south) throw new Error(`ecmwf area is [North, West, South, East]: North (${north}) must be above South (${south}).`);
  return [north, west, south, east];
}

function parseLocation(v: unknown): { longitude: number; latitude: number } {
  let o: unknown = v;
  if (typeof v === "string") {
    try {
      o = JSON.parse(v);
    } catch {
      o = null;
    }
  }
  const loc = o as { longitude?: unknown; latitude?: unknown } | null;
  const longitude = Number(loc?.longitude);
  const latitude = Number(loc?.latitude);
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude) || Math.abs(latitude) > 90) {
    throw new Error('ecmwf location must be a JSON object {"longitude": x, "latitude": y}.');
  }
  return { longitude, latitude };
}

/** The CDS `inputs` for a request: the caller's params, with lists and objects decoded. */
export function cdsInputs(datatype: string, params: Record<string, unknown>): Record<string, unknown> {
  const inputs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    if (k === "area") inputs.area = parseArea(v);
    else if (k === "location") inputs.location = parseLocation(v);
    else if (Array.isArray(v)) inputs[k] = v.map(String);
    else if (typeof v === "string" && v.includes(",") && k !== "date") inputs[k] = listOf(v);
    else inputs[k] = String(v);
  }
  // A window is one field at one time: refuse several before a CDS job is spent on them.
  if (CDS_DATATYPES[datatype]?.kind === "window") {
    const multi = ["variable", "year", "month", "day", "time", "leadtime_month", "product_type"].filter((k) => listOf(params[k]).length > 1);
    if (multi.length) {
      throw new Error(
        `ecmwf ${datatype} returns one window (one variable at one time); ${multi.join(", ")} has several values. ` +
          `Make one call per value (each is its own CDS job and cached result).`
      );
    }
  }
  return inputs;
}

async function windowFrom(file: { ref: string; name: string }, area: number[] | undefined, deg: number, wanted: string): Promise<{ bytes: Buffer; bbox: number[]; via: string }> {
  const bbox = area ? [area[1], area[2], area[3], area[0]] : undefined;
  try {
    const info = await gridInfo(file.ref);
    const names = info.variable_names ?? [];
    const variable = dataVariable(names, wanted);
    if (!variable) throw new Error("no variables");
    const box = bbox ?? (info.bbox as number[] | undefined) ?? [-180, -90, 180, 90];
    return { bytes: await gridWindow(file.ref, { variable, bbox: box, ...windowSize(box, deg) }), bbox: box, via: `variable ${variable}` };
  } catch (sciwrid) {
    // GRIB1 (much of ERA5 on CDS) and CCSDS-packed GRIB2 are GDAL's to read.
    try {
      const bytes = await warpToGeoTiff(file.ref, bbox ? { bbox, ...windowSize(bbox, deg) } : undefined);
      return { bytes, bbox: bbox ?? [-180, -90, 180, 90], via: "GDAL warp (all bands)" };
    } catch (gdal) {
      throw new Error(`could not decode the CDS result (${(sciwrid as Error).message}; GDAL: ${(gdal as Error).message})`);
    }
  }
}

async function cds(datatype: string, params: Record<string, unknown>, auth?: RetrievalAuth): Promise<RetrievedSeries> {
  const spec = CDS_DATATYPES[datatype];
  const inputs = cdsInputs(datatype, params);
  // A point series is stored as a timeseries whatever the vendor format, and the CDS
  // point NetCDF is a bare 1-D series the grid reader can't open: always fetch the CSV.
  if (spec.kind === "point") inputs.data_format = "csv";
  const result = await cdsResult(spec.dataset, inputs, auth);
  const file = await unpacked(result);
  const variable = listOf(params.variable)[0] ?? "";
  const meta = CDS_VARS[variable];
  const units = meta ? { units: meta.units, ...(meta.standard ? { standard_name: meta.standard } : {}) } : {};

  if (spec.kind === "point") {
    const loc = parseLocation(params.location);
    let points: [string, number | null][];
    let name = variable;
    let extra = "";
    if (/\.csv$/i.test(file.name) || /csv/i.test(result.type)) {
      const csv = parseCdsCsv(file.bytes.toString("utf8"));
      points = csv.points;
      name = csv.variable;
      if (csv.others.length) extra = ` The file also has ${csv.others.join(", ")} (not stored).`;
    } else {
      const info = await gridInfo(file.ref);
      const v = dataVariable(info.variable_names ?? [], variable);
      if (!v) throw new Error("the CDS point file has no variables");
      name = v;
      points = (await pointSeries(file.ref, { variable: v, lat: loc.latitude, lon: loc.longitude })).map((p) => [p.time, p.value]);
    }
    if (!points.length) throw new Error(`CDS ${spec.dataset} returned no rows for this request.`);
    const short = CDS_VARS[name] ?? meta;
    return {
      points,
      ...(short ? { units: short.units, ...(short.standard ? { standard_name: short.standard } : {}) } : units),
      variableName: variable || name,
      siteName: `ERA5 grid cell at ${loc.latitude}, ${loc.longitude}`,
      geometry: { type: "Point", coordinates: [loc.longitude, loc.latitude] },
      temporal: { start: points[0][0], end: points.at(-1)![0], step: "PT1H" },
      note: `ERA5 hourly ${variable || name} from ${spec.dataset}.${extra}`,
    };
  }

  const area = parseArea(params.area);
  const w = await windowFrom(file, area, spec.deg, variable);
  return {
    points: [],
    raw: tiff(w.bytes),
    ...units,
    variableName: variable || undefined,
    geometry: polygon(w.bbox),
    note: `${spec.dataset} ${variable}${meta ? ` (${meta.units})` : ""} as a GeoTIFF window (EPSG:4326, ${w.via}).`,
  };
}

// ------------------------------------------------------------------ entry points

export async function retrieveEcmwfOpenData(_datatype: string, params: Record<string, unknown>): Promise<RetrievedSeries> {
  return openData(params);
}

export async function retrieveEcmwfCds(datatype: string, params: Record<string, unknown>, auth?: RetrievalAuth): Promise<RetrievedSeries> {
  if (!CDS_DATATYPES[datatype]) throw new Error(`ecmwf has no CDS datatype '${datatype}'.`);
  return cds(datatype, params, auth);
}
