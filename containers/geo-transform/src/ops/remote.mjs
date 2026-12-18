// Remote cloud-native reads (Zarr reading lives in the container). Unlike every
// other op, these take no input blob: they read a remote store in place — a Zarr store,
// kerchunk references into HDF5 files, or a series of HDF5/NetCDF4 files — fetching only
// the chunks a selection touches, and return the selection:
//
//   raster.remoteZarrInfo      variables, dims, units, time and spatial extent (metadata only)
//   raster.remoteZarrPoint     value series at lat/lon points (nearest cell / nearest
//                              feature) or at feature ids / indices          → inline
//   raster.remoteZarrWindow    a bbox window of a gridded variable            → GeoTIFF/NetCDF blob
//   raster.remoteZarrZonal     the mean of gridded variables over a polygon or a
//                              box, step by step                              → inline
//   raster.remoteZarrFeatures  a table of feature (reach/station) values for
//                              ids, a bbox, or nearest-to-points              → JSON table blob
//
// They are retrieval plumbing for retrieve_data's gridded adapters, so /ops leaves
// them out of list_geo_ops (meta.mjs marks them internal): run_geo_op needs an input
// handle these don't use. Every call is bounded — a chunk cap (params.maxChunks, never
// above HYDRO_REMOTE_MAX_CHUNKS) and a decoded-bytes budget checked BEFORE any chunk is
// fetched — and fails with the smaller request to make instead. Both bound the work, and so
// the time, of one call: a read that may run as a job (params.unbounded, set by the host for
// retrieve_data's gridded reads) has neither. What one read holds at once (the
// cells of a window, HYDRO_REMOTE_MAX_CELLS) is bounded either way.

import * as zarr from "zarrita";
import proj4 from "proj4";
import { readFile, rm } from "node:fs/promises";
import { withStats, httpHead } from "../remote/http.mjs";
import {
  openDataset, openArray, assertVariable, axesOf, attrsOf, zarrayOf, dataVariables, decodeValues, tidy,
  coordinate, coordinateAt, timeAxis, timeIndex, iso, projectionOf, parseDuration,
} from "../remote/dataset.mjs";
import { gdal, tmp, descriptorOf } from "./rasterio.mjs";
import { histogram, axisProfiles, thumbnail } from "./picture.mjs";

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
const chunkCap = (p, def) => Math.min(Number(p?.maxChunks) > 0 ? Number(p.maxChunks) : def, envInt("HYDRO_REMOTE_MAX_CHUNKS", 256));
const decodedBudget = () => envInt("HYDRO_REMOTE_MAX_DECODED_MB", 4096) * 1024 * 1024;
/** The chunk budget of a read: capped, or, for a read that may run as a job, not. */
const budgetOf = (params, def, what) =>
  params?.unbounded === true ? new ChunkBudget(Infinity, what, !!params.plan, Infinity) : new ChunkBudget(chunkCap(params, def), what, !!params?.plan);
// Cells times bands of one window: a box of 4 square degrees of a 1 km grid for 31 days of
// hours is 43 million (45 million since 2026-10-12; 25 million before).
const cellCap = () => envInt("HYDRO_REMOTE_MAX_CELLS", 45_000_000);
const PARALLEL = () => envInt("HYDRO_REMOTE_PARALLEL", 4);

const WGS84_WKT =
  'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563,AUTHORITY["EPSG","7030"]],' +
  'AUTHORITY["EPSG","6326"]],PRIMEM["Greenwich",0,AUTHORITY["EPSG","8901"]],UNIT["degree",0.0174532925199433,' +
  'AUTHORITY["EPSG","9122"]],AUTHORITY["EPSG","4326"]]';

const ITEMSIZE = (dtype) => Number(/(\d+)$/.exec(dtype)?.[1] ?? 8);

/** Run async jobs with bounded parallelism, preserving order. */
async function pool(jobs, n = PARALLEL()) {
  const out = new Array(jobs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, jobs.length) }, async () => {
      while (next < jobs.length) {
        const i = next++;
        out[i] = await jobs[i]();
      }
    })
  );
  return out;
}

function parseTime(v, what) {
  if (v === undefined || v === null || v === "") return undefined;
  const ms = Date.parse(String(v).length === 10 ? `${v}T00:00:00Z` : /(Z|[+-]\d\d:?\d\d)$/.test(String(v)) ? String(v) : `${v}Z`);
  if (!Number.isFinite(ms)) throw new Error(`${what} '${v}' is not an ISO date/time`);
  return ms;
}

function stepLabel(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  if (ms >= 28 * 86_400_000 && ms <= 31 * 86_400_000) return "P1M";
  if (ms % 86_400_000 === 0) return `P${ms / 86_400_000}D`;
  if (ms % 3_600_000 === 0) return `PT${ms / 3_600_000}H`;
  if (ms % 60_000 === 0) return `PT${ms / 60_000}M`;
  return `PT${ms / 1000}S`;
}

// ── time selection over the dataset's stores ─────────────────────────────────────

/**
 * [{ src, i0, i1 }] covering the requested time: `time` (nearest step) or `start`/`end`
 * (inclusive). Throws naming the store's coverage when nothing matches.
 */
async function selectTime(sources, variable, params) {
  for (const s of sources) assertVariable(s, variable);
  const ax = axesOf(sources[0], variable);
  if (!ax.time) return sources.map((src) => ({ src, i0: 0, i1: 0, noTime: true }));
  const axes = sources.map((src) => timeAxis(src, ax.time.name));
  const first = await axes[0].at(0);
  const last = await axes.at(-1).at(axes.at(-1).n - 1);
  const coverage = `${iso(first)} .. ${iso(last)}`;
  const one = parseTime(params.time, "time");
  if (one !== undefined) {
    // The store whose span holds it (or the nearest end of the coverage, within one step).
    for (let s = 0; s < sources.length; s++) {
      const a = axes[s];
      const t0 = await a.at(0);
      const tn = await a.at(a.n - 1);
      const step = a.n > 1 ? (await a.at(1)) - t0 : 0;
      if (one >= t0 - step / 2 && one <= tn + step / 2) {
        const i = await timeIndex(a, one, "nearest");
        return [{ src: sources[s], i0: i, i1: i }];
      }
    }
    throw new Error(`time ${iso(one)} is outside the store's coverage (${coverage})`);
  }
  const start = parseTime(params.start, "start");
  const end = parseTime(params.end, "end") ?? start;
  if (start === undefined) throw new Error("give params.time, or params.start (and params.end)");
  if (end < start) throw new Error("end is before start");
  if (end < first || start > last) throw new Error(`${iso(start)} .. ${iso(end)} is outside the store's coverage (${coverage})`);
  const out = [];
  for (let s = 0; s < sources.length; s++) {
    const a = axes[s];
    const i0 = await timeIndex(a, start, "ge");
    const i1 = await timeIndex(a, end, "le");
    if (i0 <= i1 && i0 < a.n && i1 >= 0) out.push({ src: sources[s], i0, i1 });
  }
  if (!out.length) {
    const step = axes[0].n > 1 ? stepLabel((await axes[0].at(1)) - first) : null;
    throw new Error(`no timestep between ${iso(start)} and ${iso(end)}; the store has steps ${step ? `every ${step} ` : ""}over ${coverage}`);
  }
  return out;
}

/** Epoch-ms times of the selected steps. */
async function timesOf(sel, variable) {
  const out = [];
  for (const { src, i0, i1, noTime } of sel) {
    if (noTime) continue;
    const a = timeAxis(src, axesOf(src, variable).time.name);
    for (let i = i0; i <= i1; i++) out.push(await a.at(i));
  }
  return out;
}

/** Time-chunk-aligned pieces of [i0, i1]. */
function pieces(i0, i1, chunk) {
  const out = [];
  for (let a = i0; a <= i1; ) {
    const b = Math.min(i1, (Math.floor(a / chunk) + 1) * chunk - 1);
    out.push([a, b]);
    a = b + 1;
  }
  return out;
}

// ── spatial resolution ───────────────────────────────────────────────────────────

/** Nearest index in a monotonic 1-D coordinate, or -1 when v is off the grid. */
function nearestIndex(c, v) {
  const n = c.length;
  const asc = c[n - 1] >= c[0];
  const step = n > 1 ? Math.abs(c[1] - c[0]) : 0;
  const lo = asc ? c[0] : c[n - 1];
  const hi = asc ? c[n - 1] : c[0];
  if (v < lo - step / 2 || v > hi + step / 2) return -1;
  let a = 0;
  let b = n - 1;
  while (b - a > 1) {
    const m = (a + b) >> 1;
    if ((c[m] <= v) === asc) a = m;
    else b = m;
  }
  return Math.abs(c[a] - v) <= Math.abs(c[b] - v) ? a : b;
}

/** Contiguous index range of coordinate values within [lo, hi] (nearest cell if none). */
function indexRange(c, lo, hi, what) {
  let a = -1;
  let b = -1;
  for (let i = 0; i < c.length; i++) {
    if (c[i] >= lo && c[i] <= hi) {
      if (a < 0) a = i;
      b = i;
    }
  }
  if (a >= 0) return [a, b];
  const i = nearestIndex(c, (lo + hi) / 2);
  if (i < 0) throw new Error(`the bbox is outside the grid's ${what} range (${tidy(Math.min(c[0], c.at(-1)))} .. ${tidy(Math.max(c[0], c.at(-1)))})`);
  return [i, i];
}

const lonFor = (c, lon) => (Math.max(c[0], c[c.length - 1]) > 180 && lon < 0 ? lon + 360 : lon);

function kmBetween(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const x = (lon2 - lon1) * r * Math.cos(((lat1 + lat2) / 2) * r);
  const y = (lat2 - lat1) * r;
  return Math.sqrt(x * x + y * y) * 6371;
}

/** Index of a feature id in a store's id array (sorted → binary search). */
function findId(ids, id) {
  const want = Number(id);
  const n = ids.length;
  if (n > 1 && ids[0] <= ids[n - 1]) {
    let a = 0;
    let b = n - 1;
    while (a <= b) {
      const m = (a + b) >> 1;
      if (ids[m] === want) return m;
      if (ids[m] < want) a = m + 1;
      else b = m - 1;
    }
  }
  for (let i = 0; i < n; i++) if (ids[i] === want) return i;
  return -1;
}

/** The nearest feature to (lat, lon) in a store with feature latitude/longitude arrays. */
async function nearestFeature(src, fax, lat, lon) {
  if (!fax.latVar || !fax.lonVar) return null;
  const [la, lo] = await Promise.all([coordinate(src, fax.latVar), coordinate(src, fax.lonVar)]);
  const cos = Math.cos((lat * Math.PI) / 180);
  let best = -1;
  let bd = Infinity;
  for (let i = 0; i < la.length; i++) {
    const dy = la[i] - lat;
    const dx = (lo[i] - lon) * cos;
    const d = dx * dx + dy * dy;
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best < 0 ? null : { index: best, lat: la[best], lon: lo[best], distanceKm: kmBetween(lat, lon, la[best], lo[best]) };
}

/**
 * Where one requested point falls in `src` for `variable`: { fixed: {dimIndex: i}, where }.
 * Points: { lat, lon } | { featureId } | { index }.
 */
async function resolvePoint(src, variable, pt, params, coordsSrc) {
  const ax = axesOf(src, variable);
  const fixed = {};
  const where = { requested: pt };
  if (ax.feature) {
    const f = ax.feature;
    let idx;
    if (pt.index !== undefined) idx = Number(pt.index);
    else if (pt.featureId !== undefined) {
      if (!f.idVar) throw new Error(`the store has no '${f.name}' id array to look ids up in`);
      idx = findId(await coordinate(src, f.idVar), pt.featureId);
      if (idx < 0) throw new Error(`${f.idVar} ${pt.featureId} is not in this store`);
    } else if (pt.lat !== undefined && pt.lon !== undefined) {
      let near = await nearestFeature(src, f, Number(pt.lat), Number(pt.lon));
      if (!near && coordsSrc) {
        // The store has ids but no positions: find the nearest feature in coordsSrc, then
        // its id here.
        const cax = axesOf(coordsSrc.src, coordsSrc.variable).feature;
        const c = await nearestFeature(coordsSrc.src, cax, Number(pt.lat), Number(pt.lon));
        if (c && cax.idVar && f.idVar) {
          const id = (await coordinate(coordsSrc.src, cax.idVar))[c.index];
          const here = findId(await coordinate(src, f.idVar), id);
          if (here >= 0) near = { ...c, index: here };
        }
      }
      if (!near) throw new Error(`the store's ${f.name} axis has no latitude/longitude arrays; give feature ids instead`);
      if (params.maxDistanceKm && near.distanceKm > Number(params.maxDistanceKm)) {
        throw new Error(`the nearest ${f.name} is ${near.distanceKm.toFixed(1)} km away, beyond maxDistanceKm ${params.maxDistanceKm}`);
      }
      idx = near.index;
      Object.assign(where, { lat: tidy(near.lat), lon: tidy(near.lon), distanceKm: Number(near.distanceKm.toFixed(3)) });
    } else throw new Error("each point needs lat+lon, featureId or index");
    if (!(idx >= 0 && idx < f.size)) throw new Error(`feature index ${idx} is outside 0..${f.size - 1}`);
    fixed[f.index] = idx;
    where.index = idx;
    if (f.idVar) where.featureId = (await coordinate(src, f.idVar))[idx];
    if (f.latVar && where.lat === undefined) where.lat = tidy((await coordinate(src, f.latVar))[idx]);
    if (f.lonVar && where.lon === undefined) where.lon = tidy((await coordinate(src, f.lonVar))[idx]);
  } else if (ax.lat && ax.lon) {
    if (pt.lat === undefined || pt.lon === undefined) throw new Error("points on a lat/lon grid need lat and lon");
    const [la, lo] = await Promise.all([coordinate(src, ax.lat.name), coordinate(src, ax.lon.name)]);
    const iy = nearestIndex(la, Number(pt.lat));
    const ix = nearestIndex(lo, lonFor(lo, Number(pt.lon)));
    if (iy < 0 || ix < 0) {
      throw new Error(`(${pt.lat}, ${pt.lon}) is outside the grid (lat ${tidy(Math.min(la[0], la.at(-1)))}..${tidy(Math.max(la[0], la.at(-1)))}, lon ${tidy(Math.min(lo[0], lo.at(-1)))}..${tidy(Math.max(lo[0], lo.at(-1)))})`);
    }
    fixed[ax.lat.index] = iy;
    fixed[ax.lon.index] = ix;
    Object.assign(where, { lat: tidy(la[iy]), lon: tidy(lo[ix]), cell: [iy, ix] });
  } else if (ax.y && ax.x) {
    if (pt.lat === undefined || pt.lon === undefined) throw new Error("points on a projected grid need lat and lon");
    const def = projectionOf(src, variable);
    const [x, y] = proj4("EPSG:4326", def, [Number(pt.lon), Number(pt.lat)]);
    const [yc, xc] = await Promise.all([coordinate(src, ax.y.name), coordinate(src, ax.x.name)]);
    const iy = nearestIndex(yc, y);
    const ix = nearestIndex(xc, x);
    if (iy < 0 || ix < 0) throw new Error(`(${pt.lat}, ${pt.lon}) is outside the projected grid`);
    fixed[ax.y.index] = iy;
    fixed[ax.x.index] = ix;
    const [lon, lat] = proj4(def, "EPSG:4326", [xc[ix], yc[iy]]);
    Object.assign(where, { lat: tidy(lat), lon: tidy(lon), cell: [iy, ix] });
  } else {
    throw new Error(`can't locate points on '${variable}': no lat/lon, x/y or feature dimension (dims: ${ax.dims.map((d) => d.name).join(", ")})`);
  }
  applyOther(ax, fixed, params, where);
  return { fixed, where };
}

/** Fix every remaining non-time dimension from params.select (default index 0). */
function applyOther(ax, fixed, params, where) {
  for (const d of ax.other) {
    const v = params.select?.[d.name];
    const i = v === undefined ? 0 : Number(v);
    if (!(i >= 0 && i < d.size)) throw new Error(`select.${d.name} must be 0..${d.size - 1}`);
    fixed[d.index] = i;
    if (where) (where.select ??= {})[d.name] = i;
  }
}

// ── reading ──────────────────────────────────────────────────────────────────────

/** Selection tuple for zarr.get: time slice + fixed indices/slices for the rest. */
function selection(ax, t, fixed) {
  return ax.dims.map((d) => (d.role === "time" ? zarr.slice(t[0], t[1] + 1) : fixed[d.index]));
}

/** Count chunks touched by per-dim inclusive ranges (a Set of chunk keys, so shared
 *  chunks count once), and the bytes they decode to. */
class ChunkBudget {
  /** `plan`: count only, never refuse (params.plan, a dry run: the caller wants the numbers
   *  even when they're over the caps). */
  constructor(max, what, plan = false, budget = decodedBudget()) {
    this.max = max;
    this.budget = budget;
    this.what = what;
    this.plan = plan;
    this.keys = new Set();
    this.bytes = 0;
    // Chunks counted without enumerating them (a plan far over the cap).
    this.extra = 0;
  }
  add(src, variable, ranges) {
    const za = zarrayOf(src, variable);
    const per = za.chunks.reduce((a, b) => a * b, 1) * ITEMSIZE(za.dtype);
    const spans = ranges.map(([lo, hi], i) => [Math.floor(lo / za.chunks[i]), Math.floor(hi / za.chunks[i])]);
    const total = spans.reduce((a, [l, h]) => a * (h - l + 1), 1);
    if (this.plan && this.keys.size + total > this.max * 4) {
      this.extra += total;
      this.bytes += per * total;
      return;
    }
    if (this.keys.size + total > this.max * 4) throw this.error(this.keys.size + total);
    const walk = (d, acc) => {
      if (d === spans.length) {
        const k = `${src.id}|${variable}|${acc.join(".")}`;
        if (!this.keys.has(k)) {
          this.keys.add(k);
          this.bytes += per;
        }
        return;
      }
      for (let c = spans[d][0]; c <= spans[d][1]; c++) walk(d + 1, [...acc, c]);
    };
    walk(0, []);
    if (this.plan) return;
    if (this.keys.size > this.max) throw this.error(this.keys.size);
    if (this.bytes > this.budget) {
      throw new Error(`${this.what} would decode ${(this.bytes / 1e6).toFixed(0)} MB of chunks, over the ${(this.budget / 1e6).toFixed(0)} MB budget; ask for a shorter time range or a smaller area`);
    }
  }
  error(n) {
    return new Error(`${this.what} needs ${n} chunks, over the cap of ${this.max} for one call; ask for a shorter time range, fewer points/features or a smaller area`);
  }
  /** What a dry run reports: the chunks the call would read, what they decode to, and
   *  whether the call would be refused. */
  report(extra = {}) {
    const chunks = this.keys.size + this.extra;
    return {
      chunks,
      // null: no cap (a read that may run as a job).
      maxChunks: Number.isFinite(this.max) ? this.max : null,
      decodedBytes: this.bytes,
      maxDecodedBytes: Number.isFinite(this.budget) ? this.budget : null,
      over: chunks > this.max || this.bytes > this.budget,
      ...extra,
    };
  }
}

// ── ops ──────────────────────────────────────────────────────────────────────────

/** raster.remoteZarrInfo — what a remote store holds. No chunk data read (coordinate
 *  ends only), no output blob. */
async function remoteZarrInfo({ params }) {
  // HEAD-only: size and date of files, without opening them (a whole-file reference).
  if (Array.isArray(params.headUrls)) {
    if (params.headUrls.length > 50) throw new Error("at most 50 headUrls");
    const [files, remote] = await withStats(() => Promise.all(params.headUrls.map(async (url) => ({ url, ...((await httpHead(url)) ?? { missing: true }) }))));
    return { descriptor: null, summary: { files, remote } };
  }
  const [summary, remote] = await withStats(async () => {
    const sources = await openDataset(params);
    const src = sources[0];
    const vars = dataVariables(src).filter((v) => !params.variables?.length || params.variables.includes(v.name));
    const variables = vars.map((v) => {
      const a = attrsOf(src, v.name);
      const za = zarrayOf(src, v.name);
      const codec = [...(za.filters ?? []).map((f) => f.id), za.compressor?.cname ?? za.compressor?.id].filter(Boolean).join("+") || null;
      return {
        name: v.name, dims: v.dims, shape: v.shape, chunks: za.chunks, dtype: za.dtype, codec,
        units: a.units ?? null, long_name: a.long_name ?? null, standard_name: a.standard_name ?? null,
        ...(a.scale_factor !== undefined && a.scale_factor !== 1 ? { scale_factor: a.scale_factor } : {}),
        ...(a.add_offset ? { add_offset: a.add_offset } : {}),
        ...(a.cell_methods ? { cell_methods: a.cell_methods } : {}),
      };
    });
    const attrs = {};
    for (const [k, v] of Object.entries(src.meta[".zattrs"] ?? {})) attrs[k] = typeof v === "string" && v.length > 300 ? `${v.slice(0, 300)}…` : v;
    const out = { format: src.kind, stores: sources.length, attrs, variables };

    const probe = vars[0]?.name;
    if (probe && params.extent !== false) {
      const ax = axesOf(src, probe);
      if (ax.time) {
        const a0 = timeAxis(src, ax.time.name);
        const last = sources.at(-1);
        const an = timeAxis(last, axesOf(last, probe).time.name);
        const count = sources.reduce((n, s) => n + zarrayOf(s, ax.time.name).shape[0], 0);
        const t0 = await a0.at(0);
        const step = src.timesMs ? stepLabel(src.timesMs[1] - src.timesMs[0]) : a0.n > 1 ? stepLabel((await a0.at(1)) - t0) : null;
        out.time = { start: iso(t0), end: iso(await an.at(an.n - 1)), count, step };
      }
      const ends = async (name) => {
        const n = zarrayOf(src, name).shape[0];
        const [a, b, z] = await Promise.all([coordinateAt(src, name, 0), coordinateAt(src, name, Math.min(1, n - 1)), coordinateAt(src, name, n - 1)]);
        return { first: tidy(a), last: tidy(z), step: tidy(Math.abs(b - a)), n };
      };
      if (ax.lat && ax.lon) {
        const [la, lo] = await Promise.all([ends(ax.lat.name), ends(ax.lon.name)]);
        const hy = la.step / 2;
        const hx = lo.step / 2;
        out.grid = {
          crs: "EPSG:4326", lat: la, lon: lo,
          bbox: [tidy(Math.min(lo.first, lo.last) - hx), tidy(Math.min(la.first, la.last) - hy), tidy(Math.max(lo.first, lo.last) + hx), tidy(Math.max(la.first, la.last) + hy)],
        };
      } else if (ax.y && ax.x) {
        const def = projectionOf(src, probe);
        const [y, x] = await Promise.all([ends(ax.y.name), ends(ax.x.name)]);
        const corners = [[x.first, y.first], [x.first, y.last], [x.last, y.first], [x.last, y.last]].map((p) => proj4(def, "EPSG:4326", p));
        out.grid = {
          crs: def, x, y,
          bbox: [tidy(Math.min(...corners.map((c) => c[0]))), tidy(Math.min(...corners.map((c) => c[1]))), tidy(Math.max(...corners.map((c) => c[0]))), tidy(Math.max(...corners.map((c) => c[1])))],
        };
      } else if (ax.feature) {
        const f = ax.feature;
        out.features = { dim: f.name, count: f.size, idVar: f.idVar ?? null, latVar: f.latVar ?? null, lonVar: f.lonVar ?? null };
        if (params.extent === "full" && f.latVar && f.lonVar) {
          const [la, lo] = await Promise.all([coordinate(src, f.latVar), coordinate(src, f.lonVar)]);
          let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
          for (let i = 0; i < la.length; i++) {
            if (!Number.isFinite(la[i]) || !Number.isFinite(lo[i])) continue;
            w = Math.min(w, lo[i]); e = Math.max(e, lo[i]); s = Math.min(s, la[i]); n = Math.max(n, la[i]);
          }
          out.features.bbox = [tidy(w), tidy(s), tidy(e), tidy(n)];
        }
      }
      if (ax.other.length) out.otherDims = ax.other.map((d) => ({ name: d.name, size: d.size }));
    }
    if (src.kind === "hdf5-series") {
      const n = src.timesMs.length;
      out.files = { count: n, first: src.fileFor(0), last: src.fileFor(n - 1) };
      if (params.head) out.files.probe = await httpHead(src.fileFor(0));
    }
    return out;
  });
  return { descriptor: null, summary: { ...summary, remote } };
}

/** Normalize the point list: params.points, or one point from top-level lat/lon, featureId, index. */
function pointsOf(params) {
  if (Array.isArray(params.points) && params.points.length) return params.points;
  if (params.featureId !== undefined) return [{ featureId: params.featureId }];
  if (params.index !== undefined) return [{ index: params.index }];
  if (params.lat !== undefined && params.lon !== undefined) return [{ lat: params.lat, lon: params.lon }];
  throw new Error("give params.points ([{lat,lon}|{featureId}|{index}]) or lat/lon, featureId or index");
}

const variablesOf = (params) => {
  const v = params.variables ?? (params.variable !== undefined ? [params.variable] : []);
  const list = (Array.isArray(v) ? v : String(v).split(",")).map((s) => String(s).trim()).filter(Boolean);
  if (!list.length) throw new Error("give params.variable (or params.variables)");
  return list;
};

async function coordsSource(params) {
  if (!params.coordsFrom) return null;
  const [src] = await openDataset(params.coordsFrom);
  return { src, variable: params.coordsFrom.variable };
}

/** raster.remoteZarrPoint — value series at points. Inline (no blob): one shared
 *  `times` axis and, per point, the values of each variable. */
async function remoteZarrPoint({ params }) {
  const pts = pointsOf(params);
  const vars = variablesOf(params);
  const maxPoints = envInt("HYDRO_REMOTE_MAX_POINTS", 100);
  if (pts.length > maxPoints) throw new Error(`${pts.length} points requested, over the cap of ${maxPoints}`);
  const [summary, remote] = await withStats(async () => {
    const sources = await openDataset(params);
    for (const s of sources) for (const v of vars) assertVariable(s, v);
    const coordsSrc = await coordsSource(params);
    const sel = await selectTime(sources, vars[0], params);
    const times = await timesOf(sel, vars[0]);
    const maxValues = envInt("HYDRO_REMOTE_MAX_POINT_VALUES", 200_000);
    if (times.length * pts.length * vars.length > maxValues) {
      throw new Error(`${times.length} steps x ${pts.length} points x ${vars.length} variables is over the ${maxValues}-value cap for inline series; shorten the range`);
    }
    const budget = budgetOf(params, 64, "this point series");
    // Resolve every point once per store (grids can differ between stores in principle) and
    // per layout of dimensions: a field on months has its rows and columns one place along
    // from a field without them.
    const resolved = new Map();
    const keyOf = (src, v, p) => `${src.id}|${p}|${axesOf(src, v).dims.map((d) => d.name).join(",")}`;
    for (const { src } of sel) {
      for (const v of vars) {
        for (let p = 0; p < pts.length; p++) {
          const key = keyOf(src, v, p);
          if (!resolved.has(key)) resolved.set(key, await resolvePoint(src, v, pts[p], params, coordsSrc));
        }
      }
    }
    for (const { src, i0, i1 } of sel) {
      for (const v of vars) {
        const ax = axesOf(src, v);
        for (let p = 0; p < pts.length; p++) {
          const { fixed } = resolved.get(keyOf(src, v, p));
          budget.add(src, v, ax.dims.map((d) => (d.role === "time" ? [i0, i1] : [fixed[d.index], fixed[d.index]])));
        }
      }
    }
    // A dry run (params.plan): what the call would read, and nothing read.
    if (params.plan) return { plan: budget.report({ steps: times.length, points: pts.length, variables: vars.length }) };
    const values = pts.map(() => Object.fromEntries(vars.map((v) => [v, []])));
    for (const v of vars) {
      for (let p = 0; p < pts.length; p++) {
        for (const { src, i0, i1, noTime } of sel) {
          const ax = axesOf(src, v);
          const arr = await openArray(src, v);
          const { fixed } = resolved.get(keyOf(src, v, p));
          const parts = noTime ? [[0, 0]] : pieces(i0, i1, ax.time.chunk);
          const got = await pool(parts.map((t) => async () => {
            const r = await zarr.get(arr, noTime ? ax.dims.map((d) => fixed[d.index]) : selection(ax, t, fixed));
            // All-integer selections come back as a bare scalar.
            return decodeValues(r !== null && typeof r === "object" && r.data ? r.data : [r], src, v);
          }));
          for (const g of got) for (const x of g) values[p][v].push(tidy(x));
        }
      }
    }
    const src0 = sel[0].src;
    return {
      variables: vars.map((v) => ({ name: v, units: attrsOf(src0, v).units ?? null, long_name: attrsOf(src0, v).long_name ?? null, cell_methods: attrsOf(src0, v).cell_methods ?? null })),
      times: times.map(iso),
      step: times.length > 1 ? stepLabel(times[1] - times[0]) : null,
      points: pts.map((_, p) => {
        // What was picked on the other dimensions, of every variable's.
        const select = Object.assign({}, ...vars.map((v) => resolved.get(keyOf(src0, v, p)).where.select));
        return { ...resolved.get(keyOf(src0, vars[0], p)).where, ...(Object.keys(select).length ? { select } : {}), values: values[p] };
      }),
      chunks: budget.keys.size,
    };
  });
  return { descriptor: null, summary: { ...summary, remote } };
}

// ── windows ──────────────────────────────────────────────────────────────────────

/** Native index lists [ys, xs] of a bbox window, plus georeferencing of the output. */
async function windowGeometry(src, variable, bbox, stride) {
  const [w, s, e, n] = bbox.map(Number);
  if (![w, s, e, n].every(Number.isFinite) || e < w || n < s) throw new Error("bbox must be [minLon, minLat, maxLon, maxLat]");
  const ax = axesOf(src, variable);
  let yAx, xAx, yc, xc, ya, yb, xa, xb, srs, def;
  if (ax.lat && ax.lon) {
    [yAx, xAx] = [ax.lat, ax.lon];
    [yc, xc] = await Promise.all([coordinate(src, ax.lat.name), coordinate(src, ax.lon.name)]);
    [ya, yb] = indexRange(yc, s, n, "latitude");
    [xa, xb] = indexRange(xc, lonFor(xc, w), lonFor(xc, e), "longitude");
    srs = { wkt: WGS84_WKT, label: "EPSG:4326" };
  } else if (ax.y && ax.x) {
    [yAx, xAx] = [ax.y, ax.x];
    def = projectionOf(src, variable);
    [yc, xc] = await Promise.all([coordinate(src, ax.y.name), coordinate(src, ax.x.name)]);
    const pts = [];
    for (let k = 0; k <= 10; k++) {
      const f = k / 10;
      pts.push([w + (e - w) * f, s], [w + (e - w) * f, n], [w, s + (n - s) * f], [e, s + (n - s) * f]);
    }
    const xy = pts.map((p) => proj4("EPSG:4326", def, p));
    [ya, yb] = indexRange(yc, Math.min(...xy.map((p) => p[1])), Math.max(...xy.map((p) => p[1])), "y");
    [xa, xb] = indexRange(xc, Math.min(...xy.map((p) => p[0])), Math.max(...xy.map((p) => p[0])), "x");
    srs = { proj4: def, label: def };
  } else {
    throw new Error(`'${variable}' is not on a grid (dims: ${ax.dims.map((d) => d.name).join(", ")}); use raster.remoteZarrFeatures for reach/station data`);
  }
  const ys = [];
  for (let i = ya; i <= yb; i += stride) ys.push(i);
  const xs = [];
  for (let i = xa; i <= xb; i += stride) xs.push(i);
  const dy = yc.length > 1 ? Math.abs(yc[1] - yc[0]) : 1;
  const dx = xc.length > 1 ? Math.abs(xc[1] - xc[0]) : 1;
  const yAsc = yc[yc.length - 1] >= yc[0];
  const xAsc = xc[xc.length - 1] >= xc[0];
  const top = Math.max(yc[ys[0]], yc[ys.at(-1)]) + (dy * stride) / 2;
  const left = Math.min(xc[xs[0]], xc[xs.at(-1)]) - (dx * stride) / 2;
  const geoTransform = [left, dx * stride, 0, top, 0, -dy * stride];
  return { ax, yAx, xAx, ys, xs, yAsc, xAsc, geoTransform, srs, range: { y: [ya, yb], x: [xa, xb] } };
}

/** Time bins of the selected steps: [{ label, idx: [positions in times] }]. */
function binTimes(times, params) {
  const reduce = params.reduce ?? "none";
  if (!["none", "mean", "sum", "min", "max"].includes(reduce)) throw new Error(`reduce must be none|mean|sum|min|max, not '${reduce}'`);
  if (params.bin) {
    const dur = parseDuration(params.bin);
    const keyOf = (t) => {
      if (dur.months) {
        const d = new Date(t);
        return Math.floor((d.getUTCFullYear() * 12 + d.getUTCMonth()) / dur.months);
      }
      return Math.floor(t / dur.ms);
    };
    const bins = new Map();
    times.forEach((t, i) => {
      const k = keyOf(t);
      if (!bins.has(k)) bins.set(k, { label: t, idx: [] });
      bins.get(k).idx.push(i);
    });
    return { reduce: reduce === "none" ? "mean" : reduce, bins: [...bins.values()] };
  }
  if (reduce === "none") return { reduce, bins: times.map((t, i) => ({ label: t, idx: [i] })) };
  return { reduce, bins: [{ label: times[0], idx: times.map((_, i) => i) }] };
}

/** Write bands to a GeoTIFF (or NetCDF) and return { bytes, descriptor }. */
async function writeGrid({ bands, width, height, geoTransform, srs, labels, bandVars, meta, format }) {
  const variable = bandVars[0];
  const { units, long_name: longName } = meta[variable];
  const srsObj = srs.wkt ? gdal.SpatialReference.fromWKT(srs.wkt) : gdal.SpatialReference.fromProj4(srs.proj4);
  const fill = (ds) => {
    ds.geoTransform = geoTransform;
    ds.srs = srsObj;
    bands.forEach((data, i) => {
      const b = ds.bands.get(i + 1);
      b.noDataValue = NaN;
      b.pixels.write(0, 0, width, height, data);
      const m = meta[bandVars[i]];
      b.setMetadata({ variable: bandVars[i], ...(labels[i] !== undefined ? { time: iso(labels[i]) } : {}), ...(m.units ? { units: m.units } : {}) });
    });
  };
  if (format === "netcdf") {
    const mem = gdal.open("mem", "w", "MEM", width, height, bands.length, gdal.GDT_Float32);
    fill(mem);
    const vals = labels.map((t) => (t === undefined ? 0 : t / 3_600_000));
    mem.setMetadata({
      NETCDF_DIM_EXTRA: "{time}",
      NETCDF_DIM_time_DEF: `{${bands.length},6}`,
      NETCDF_DIM_time_VALUES: `{${vals.join(",")}}`,
      "time#units": "hours since 1970-01-01 00:00:00",
      "time#standard_name": "time",
      "time#calendar": "standard",
    });
    bands.forEach((_, i) => {
      mem.bands.get(i + 1).setMetadata({ NETCDF_VARNAME: variable, NETCDF_DIM_time: String(vals[i]), ...(units ? { units } : {}), ...(longName ? { long_name: longName } : {}) });
    });
    const out = tmp(".nc");
    try {
      const ds = gdal.drivers.get("netCDF").createCopy(out, mem, ["FORMAT=NC4", "COMPRESS=DEFLATE", "WRITE_GDAL_HISTORY=NO"]);
      const descriptor = { ...descriptorOf(mem), dtype: "application/x-netcdf", kind: "raster" };
      ds.close();
      mem.close();
      return { bytes: await readFile(out), descriptor };
    } finally {
      await rm(out, { force: true });
    }
  }
  const out = tmp(".tif");
  try {
    const ds = gdal.open(out, "w", "GTiff", width, height, bands.length, gdal.GDT_Float32, ["COMPRESS=DEFLATE", "PREDICTOR=3"]);
    fill(ds);
    ds.setMetadata({ variables: [...new Set(bandVars)].join(","), ...(units ? { units } : {}), ...(longName ? { long_name: longName } : {}) });
    ds.flush();
    const descriptor = { ...descriptorOf(ds), dtype: "image/tiff", kind: "raster" };
    ds.close();
    return { bytes: await readFile(out), descriptor };
  } finally {
    await rm(out, { force: true });
  }
}

/** Read one variable's window into bins: Float32 bands, north-up. */
async function windowBands({ sel, variable, geo, bins, reduce, times, params, width, height }) {
  const cells = width * height;
  // Accumulate bins as steps arrive, so memory is the output, not the whole range.
  const acc = bins.map(() => (reduce === "min" ? new Float64Array(cells).fill(Infinity) : reduce === "max" ? new Float64Array(cells).fill(-Infinity) : new Float64Array(cells)));
  const cnt = bins.map(() => new Uint32Array(cells));
  const binOfStep = new Int32Array(Math.max(1, times.length));
  bins.forEach((b, bi) => b.idx.forEach((i) => (binOfStep[i] = bi)));
  // Output (row r, col c) ← native (ys index, xs index), north-up, west-left.
  const rowOf = (k) => (geo.yAsc ? height - 1 - k : k);
  const colOf = (k) => (geo.xAsc ? k : width - 1 - k);
  let step = 0;
  for (const { src, i0, i1, noTime } of sel) {
    const ax = axesOf(src, variable);
    const fixed = {};
    applyOther(ax, fixed, params);
    const yd = ax.dims.find((d) => d.name === geo.yAx.name);
    const xd = ax.dims.find((d) => d.name === geo.xAx.name);
    if (!yd || !xd || yd.size !== geo.yAx.size || xd.size !== geo.xAx.size) throw new Error(`'${variable}' is not on the same grid as '${geo.variable}'`);
    fixed[yd.index] = zarr.slice(geo.range.y[0], geo.range.y[1] + 1, geo.stride);
    fixed[xd.index] = zarr.slice(geo.range.x[0], geo.range.x[1] + 1, geo.stride);
    const arr = await openArray(src, variable);
    const parts = noTime ? [[0, 0]] : pieces(i0, i1, ax.time.chunk);
    const base = step;
    await pool(parts.map((t, pi) => async () => {
      const { data, shape, stride: st } = await zarr.get(arr, noTime ? ax.dims.map((d) => fixed[d.index]) : selection(ax, t, fixed));
      const vals = decodeValues(data, src, variable);
      // Result dims are the sliced ones in order: [time?, y, x] (others were fixed).
      const sliced = ax.dims.filter((d) => d.role === "time" || d === yd || d === xd);
      const ti = noTime ? -1 : sliced.indexOf(ax.time);
      const yi = sliced.indexOf(yd);
      const xi = sliced.indexOf(xd);
      const nt = noTime ? 1 : shape[ti];
      const offset = base + parts.slice(0, pi).reduce((a, [x, y]) => a + (y - x + 1), 0);
      for (let tt = 0; tt < nt; tt++) {
        const bi = binOfStep[offset + tt];
        const A = acc[bi];
        const C = cnt[bi];
        for (let yy = 0; yy < shape[yi]; yy++) {
          for (let xx = 0; xx < shape[xi]; xx++) {
            const v = vals[(ti >= 0 ? tt * st[ti] : 0) + yy * st[yi] + xx * st[xi]];
            if (!Number.isFinite(v)) continue;
            const o = rowOf(yy) * width + colOf(xx);
            C[o]++;
            if (reduce === "min") A[o] = Math.min(A[o], v);
            else if (reduce === "max") A[o] = Math.max(A[o], v);
            else A[o] += v; // none (one step per bin), mean, sum
          }
        }
      }
    }), noTime ? 1 : Math.min(PARALLEL(), 2));
    step += noTime ? 1 : i1 - i0 + 1;
  }
  return acc.map((A, bi) => {
    const C = cnt[bi];
    const out = new Float32Array(cells);
    for (let i = 0; i < cells; i++) out[i] = C[i] === 0 ? NaN : reduce === "mean" ? A[i] / C[i] : A[i];
    return out;
  });
}

/** raster.remoteZarrWindow — a bbox window of gridded variables at native resolution
 *  (every `stride`-th cell), one band per variable and timestep (or time bin when
 *  `bin`/`reduce` aggregate), as GeoTIFF (default) or NetCDF (one variable).
 *  `reduce` may be one method or {variable: method, default?} (sum precipitation, mean
 *  the rest). */
async function remoteZarrWindow({ params }) {
  const vars = variablesOf(params);
  if (!Array.isArray(params.bbox) || params.bbox.length !== 4) throw new Error("remoteZarrWindow requires params.bbox [minLon,minLat,maxLon,maxLat]");
  const stride = Math.max(1, Math.floor(Number(params.stride ?? 1)));
  if (params.output !== undefined && !["geotiff", "netcdf"].includes(params.output)) throw new Error("output must be geotiff or netcdf");
  const format = params.output === "netcdf" ? "netcdf" : "geotiff";
  if (format === "netcdf" && vars.length > 1) throw new Error("NetCDF output holds one variable; ask for one, or use GeoTIFF (one band per variable and step)");
  const reduceFor = (v) => (params.reduce && typeof params.reduce === "object" ? params.reduce[v] ?? params.reduce.default : params.reduce);
  const [result, remote] = await withStats(async () => {
    const sources = await openDataset(params);
    for (const s of sources) for (const v of vars) assertVariable(s, v);
    const sel = await selectTime(sources, vars[0], params);
    const times = await timesOf(sel, vars[0]);
    const plans = vars.map((v) => ({ variable: v, ...binTimes(times.length ? times : [undefined], { ...params, reduce: reduceFor(v) }) }));
    const nBands = plans.reduce((n, p) => n + p.bins.length, 0);
    // 31 days of hourly steps: what one bulk extraction may ask for (744 since 2026-10-12; 366 before).
    const maxBands = envInt("HYDRO_REMOTE_MAX_BANDS", 744);
    if (nBands > maxBands) throw new Error(`${nBands} output bands, over the cap of ${maxBands}; aggregate with bin/reduce, shorten the range or ask for fewer variables`);
    const geo = { ...(await windowGeometry(sel[0].src, vars[0], params.bbox, stride)), stride, variable: vars[0] };
    const width = geo.xs.length;
    const height = geo.ys.length;
    if (width * height * nBands > cellCap()) {
      throw new Error(`${width}x${height} cells x ${nBands} bands is over the ${cellCap()}-cell cap; use a smaller bbox, a stride, or fewer bands`);
    }
    const budget = budgetOf(params, 64, "this window");
    for (const v of vars) {
      for (const { src, i0, i1 } of sel) {
        const ax = axesOf(src, v);
        const fixed = {};
        applyOther(ax, fixed, params);
        budget.add(src, v, ax.dims.map((d) =>
          d.role === "time" ? [i0, i1] : d.name === geo.yAx.name ? geo.range.y : d.name === geo.xAx.name ? geo.range.x : [fixed[d.index], fixed[d.index]]));
      }
    }

    if (params.plan) return { plan: budget.report({ steps: times.length, width, height, bands: nBands, variables: vars.length }) };
    const bands = [];
    const labels = [];
    const bandVars = [];
    for (const p of plans) {
      const got = await windowBands({ sel, variable: p.variable, geo, bins: p.bins, reduce: p.reduce, times, params, width, height });
      got.forEach((b, i) => {
        bands.push(b);
        labels.push(p.bins[i].label);
        bandVars.push(p.variable);
      });
    }
    const meta = Object.fromEntries(vars.map((v) => {
      const a = attrsOf(sel[0].src, v);
      return [v, { units: a.units ?? null, long_name: a.long_name ?? null, cell_methods: a.cell_methods ?? null }];
    }));
    const { bytes, descriptor } = await writeGrid({ bands, width, height, geoTransform: geo.geoTransform, srs: geo.srs, labels, bandVars, meta, format });
    const statsOf = (list) => {
      let min = Infinity, max = -Infinity, sum = 0, n = 0, all = 0;
      for (const b of list) for (const v of b) { all++; if (Number.isFinite(v)) { min = Math.min(min, v); max = Math.max(max, v); sum += v; n++; } }
      return n ? { min: tidy(min), max: tidy(max), mean: tidy(sum / n), valid: n, missing: all - n } : { valid: 0, missing: all };
    };
    const summary = {
      variable: vars[0],
      variables: vars.map((v) => ({ name: v, ...meta[v], reduce: plans.find((p) => p.variable === v).reduce, stats: statsOf(bands.filter((_, i) => bandVars[i] === v)) })),
      units: meta[vars[0]].units, long_name: meta[vars[0]].long_name, cell_methods: meta[vars[0]].cell_methods,
      width, height, bands: bands.length, crs: geo.srs.label, bbox: descriptor.bbox,
      times: plans[0].bins.map((b) => (b.label === undefined ? null : iso(b.label))),
      bandLayout: vars.length > 1 ? "variable-major: every step of the first variable, then the next" : "one band per step",
      steps: times.length, reduce: plans[0].reduce, bin: params.bin ?? null, stride,
      stats: statsOf(bands),
      histogram: histogram(bands[0], 12),
      ...axisProfiles(bands[0], width, height, 16),
      thumbnail: await thumbnail(bands[0], width, height, 12),
      chunks: budget.keys.size,
    };
    return { bytes, descriptor, summary };
  });
  if (result.plan) return { descriptor: null, summary: { plan: result.plan, remote } };
  return { bytes: result.bytes, encoding: "binary", descriptor: result.descriptor, summary: { ...result.summary, remote } };
}

// ── the mean over an area, step by step ──────────────────────────────────────────

/** The polygons of a GeoJSON layer, each a list of rings (the outer one, then its holes). */
function polygonsOf(geojson) {
  const out = [];
  const take = (g) => {
    if (!g || typeof g !== "object") return;
    if (g.type === "FeatureCollection") (g.features ?? []).forEach(take);
    else if (g.type === "Feature") take(g.geometry);
    else if (g.type === "GeometryCollection") (g.geometries ?? []).forEach(take);
    else if (g.type === "Polygon") out.push(g.coordinates);
    else if (g.type === "MultiPolygon") out.push(...g.coordinates);
  };
  take(geojson);
  if (!out.length) throw new Error("the polygon layer holds no polygon: it must be GeoJSON with a Polygon or MultiPolygon in lon/lat, such as a basin from nldi getBasin");
  return out;
}

/**
 * Which cells of a window have their centre inside the polygons: a 1 for each, row by row
 * (`ys` the rows' coordinate, `xs` the columns'). A centre is inside a polygon when a line
 * from it to the left crosses the polygon's rings an odd number of times, so a hole is out.
 */
function cellsInside(polygons, xs, ys) {
  const mask = new Uint8Array(xs.length * ys.length);
  for (const rings of polygons) {
    for (let r = 0; r < ys.length; r++) {
      const y = ys[r];
      const crossings = [];
      for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [x1, y1] = ring[i];
          const [x2, y2] = ring[j];
          if (y1 > y !== y2 > y) crossings.push(x1 + ((y - y1) / (y2 - y1)) * (x2 - x1));
        }
      }
      if (!crossings.length) continue;
      for (let c = 0; c < xs.length; c++) {
        let left = 0;
        for (const x of crossings) if (x < xs[c]) left++;
        if (left % 2 === 1) mask[r * xs.length + c] = 1;
      }
    }
  }
  return mask;
}

/** raster.remoteZarrZonal — the mean of gridded variables over an area, at every time step:
 *  the series a basin-average forcing is. The area is `polygon` (GeoJSON in lon/lat) or
 *  `bbox`; the cells averaged are those whose centre is inside it, each weighted by its
 *  ground area on a lon/lat grid, and a cell with no value at a step is left out of that
 *  step's mean. Inline (no blob), as raster.remoteZarrPoint's series are. */
async function remoteZarrZonal({ params }) {
  const vars = variablesOf(params);
  let polygons;
  if (params.polygon !== undefined && params.polygon !== null) polygons = polygonsOf(params.polygon);
  else if (Array.isArray(params.bbox) && params.bbox.length === 4) {
    const [w, s, e, n] = params.bbox.map(Number);
    if (![w, s, e, n].every(Number.isFinite) || e < w || n < s) throw new Error("bbox must be [minLon, minLat, maxLon, maxLat]");
    polygons = [[[[w, s], [e, s], [e, n], [w, n], [w, s]]]];
  } else throw new Error("remoteZarrZonal requires params.polygon (GeoJSON in lon/lat) or params.bbox [minLon,minLat,maxLon,maxLat]");
  const vertices = polygons.flat(2);
  if (vertices.some((p) => !Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || Math.abs(p[1]) > 90 || Math.abs(p[0]) > 360)) {
    throw new Error("the polygon's coordinates are not longitudes and latitudes: reproject the layer to EPSG:4326 first (gdal.vector.reproject)");
  }
  const boxOf = () => [Math.min(...vertices.map((p) => p[0])), Math.min(...vertices.map((p) => p[1])), Math.max(...vertices.map((p) => p[0])), Math.max(...vertices.map((p) => p[1]))];
  let lonLatBox = boxOf();

  const [summary, remote] = await withStats(async () => {
    const sources = await openDataset(params);
    for (const s of sources) for (const v of vars) assertVariable(s, v);
    const sel = await selectTime(sources, vars[0], params);
    const times = await timesOf(sel, vars[0]);
    const maxValues = envInt("HYDRO_REMOTE_MAX_POINT_VALUES", 200_000);
    if (times.length * vars.length > maxValues) throw new Error(`${times.length} steps x ${vars.length} variables is over the ${maxValues}-value cap for inline series; shorten the range`);

    // The window that holds the area, and which of its cells are in it.
    const src0 = sel[0].src;
    // A polygon written in longitudes from 0 to 360, on a grid that counts them from -180 to 180:
    // the same places, in the grid's count.
    const axes0 = axesOf(src0, vars[0]);
    let gridBox = null;
    if (axes0.lat && axes0.lon) {
      const [la, lo] = await Promise.all([coordinate(src0, axes0.lat.name), coordinate(src0, axes0.lon.name)]);
      const lonMax = Math.max(lo[0], lo[lo.length - 1]);
      if (lonMax <= 180 && vertices.some((p) => p[0] > 180)) {
        for (const p of vertices) if (p[0] > 180) p[0] -= 360;
        lonLatBox = boxOf();
      }
      // The grid's extent, to its cells' edges.
      const half = (c) => (c.length > 1 ? Math.abs(c[1] - c[0]) / 2 : 0);
      gridBox = [Math.min(lo[0], lo[lo.length - 1]) - half(lo), Math.min(la[0], la[la.length - 1]) - half(la), lonMax + half(lo), Math.max(la[0], la[la.length - 1]) + half(la)];
    }
    // An area reaching off the grid: its part off it has no cells, and the mean is of the rest.
    const beyond = gridBox && (lonLatBox[0] < gridBox[0] || lonLatBox[1] < gridBox[1] || lonLatBox[2] > gridBox[2] || lonLatBox[3] > gridBox[3]) ? gridBox.map(tidy) : null;
    const geo = { ...(await windowGeometry(src0, vars[0], lonLatBox, 1)), stride: 1, variable: vars[0] };
    const [yc, xc] = await Promise.all([coordinate(src0, geo.yAx.name), coordinate(src0, geo.xAx.name)]);
    const ys = geo.ys.map((i) => yc[i]);
    const xs = geo.xs.map((i) => xc[i]);
    const lonLat = !!(geo.ax.lat && geo.ax.lon);
    const def = lonLat ? null : projectionOf(src0, vars[0]);
    // The polygons in the grid's own coordinates: longitudes as the grid counts them, or projected.
    const onGrid = polygons.map((rings) => rings.map((ring) => ring.map((p) => (lonLat ? [lonFor(xc, p[0]), p[1]] : proj4("EPSG:4326", def, [p[0], p[1]])))));
    const mask = cellsInside(onGrid, xs, ys);
    let cells = mask.reduce((a, b) => a + b, 0);
    // An area smaller than a cell holds no centre: the cell nearest its middle stands for it.
    let nearest = false;
    if (!cells) {
      const [mx, my] = lonLat ? [lonFor(xc, (lonLatBox[0] + lonLatBox[2]) / 2), (lonLatBox[1] + lonLatBox[3]) / 2] : proj4("EPSG:4326", def, [(lonLatBox[0] + lonLatBox[2]) / 2, (lonLatBox[1] + lonLatBox[3]) / 2]);
      let best = 0;
      let bd = Infinity;
      for (let r = 0; r < ys.length; r++) {
        for (let c = 0; c < xs.length; c++) {
          const d = (xs[c] - mx) ** 2 + (ys[r] - my) ** 2;
          if (d < bd) [bd, best] = [d, r * xs.length + c];
        }
      }
      mask[best] = 1;
      cells = 1;
      nearest = true;
    }
    // A cell of a lon/lat grid covers less ground toward the pole: its share of the mean is
    // its area's. On a projected grid the cells are alike.
    const dy = yc.length > 1 ? Math.abs(yc[1] - yc[0]) : 0;
    const dx = xc.length > 1 ? Math.abs(xc[1] - xc[0]) : 0;
    const weight = new Float64Array(mask.length);
    let areaKm2 = 0;
    for (let r = 0; r < ys.length; r++) {
      const w = lonLat ? Math.cos((ys[r] * Math.PI) / 180) : 1;
      for (let c = 0; c < xs.length; c++) {
        if (!mask[r * xs.length + c]) continue;
        weight[r * xs.length + c] = w;
        areaKm2 += lonLat ? dy * 111.195 * dx * 111.195 * w : (dx * dy) / 1e6;
      }
    }

    const budget = budgetOf(params, 64, "this average over an area");
    for (const v of vars) {
      for (const { src, i0, i1 } of sel) {
        const ax = axesOf(src, v);
        const fixed = {};
        applyOther(ax, fixed, params);
        budget.add(src, v, ax.dims.map((d) =>
          d.role === "time" ? [i0, i1] : d.name === geo.yAx.name ? geo.range.y : d.name === geo.xAx.name ? geo.range.x : [fixed[d.index], fixed[d.index]]));
      }
    }
    if (params.plan) return { plan: budget.report({ steps: times.length, cells, variables: vars.length }) };

    const values = {};
    const fewest = {};
    for (const v of vars) {
      const out = new Array(Math.max(1, times.length)).fill(null);
      let least = cells;
      let step = 0;
      for (const { src, i0, i1, noTime } of sel) {
        const ax = axesOf(src, v);
        const fixed = {};
        applyOther(ax, fixed, params);
        const yd = ax.dims.find((d) => d.name === geo.yAx.name);
        const xd = ax.dims.find((d) => d.name === geo.xAx.name);
        if (!yd || !xd || yd.size !== geo.yAx.size || xd.size !== geo.xAx.size) throw new Error(`'${v}' is not on the same grid as '${geo.variable}'`);
        fixed[yd.index] = zarr.slice(geo.range.y[0], geo.range.y[1] + 1);
        fixed[xd.index] = zarr.slice(geo.range.x[0], geo.range.x[1] + 1);
        const arr = await openArray(src, v);
        const parts = noTime ? [[0, 0]] : pieces(i0, i1, ax.time.chunk);
        const base = step;
        await pool(parts.map((t, pi) => async () => {
          const { data, shape, stride: st } = await zarr.get(arr, noTime ? ax.dims.map((d) => fixed[d.index]) : selection(ax, t, fixed));
          const vals = decodeValues(data, src, v);
          const sliced = ax.dims.filter((d) => d.role === "time" || d === yd || d === xd);
          const ti = noTime ? -1 : sliced.indexOf(ax.time);
          const yi = sliced.indexOf(yd);
          const xi = sliced.indexOf(xd);
          const nt = noTime ? 1 : shape[ti];
          const offset = base + parts.slice(0, pi).reduce((a, [x, y]) => a + (y - x + 1), 0);
          for (let tt = 0; tt < nt; tt++) {
            let sum = 0;
            let share = 0;
            let n = 0;
            for (let yy = 0; yy < shape[yi]; yy++) {
              for (let xx = 0; xx < shape[xi]; xx++) {
                const w = weight[yy * xs.length + xx];
                if (w === 0) continue;
                const x = vals[(ti >= 0 ? tt * st[ti] : 0) + yy * st[yi] + xx * st[xi]];
                if (!Number.isFinite(x)) continue;
                sum += w * x;
                share += w;
                n++;
              }
            }
            out[offset + tt] = n ? tidy(sum / share) : null;
            if (n < least) least = n;
          }
        }), noTime ? 1 : Math.min(PARALLEL(), 2));
        step += noTime ? 1 : i1 - i0 + 1;
      }
      values[v] = out;
      fewest[v] = least;
    }
    const corner = (x, y) => (lonLat ? [x, y] : proj4(def, "EPSG:4326", [x, y]));
    const used = [];
    for (let r = 0; r < ys.length; r++) for (let c = 0; c < xs.length; c++) if (mask[r * xs.length + c]) used.push(corner(xs[c], ys[r]));
    return {
      variables: vars.map((v) => ({ name: v, units: attrsOf(src0, v).units ?? null, long_name: attrsOf(src0, v).long_name ?? null, cell_methods: attrsOf(src0, v).cell_methods ?? null })),
      times: times.map(iso),
      step: times.length > 1 ? stepLabel(times[1] - times[0]) : null,
      values,
      // The cells the mean is of, the ground they cover, and where their centres lie.
      cells,
      window: { width: xs.length, height: ys.length },
      areaKm2: tidy(areaKm2),
      bbox: [Math.min(...used.map((p) => p[0])), Math.min(...used.map((p) => p[1])), Math.max(...used.map((p) => p[0])), Math.max(...used.map((p) => p[1]))].map(tidy),
      weighted: lonLat ? "by the ground it covers (the cosine of its latitude)" : "equally",
      ...(beyond ? { beyond } : {}),
      ...(nearest ? { nearest: true } : {}),
      // The fewest cells with a value at any one step: under `cells` where the area reaches off the data.
      fewestCells: fewest,
      chunks: budget.keys.size,
    };
  });
  return { descriptor: null, summary: { ...summary, remote } };
}

// ── features ─────────────────────────────────────────────────────────────────────

/** raster.remoteZarrFeatures — values of feature (reach/station) variables as a long
 *  table: one row per (feature, time step or bin), a column per variable. Features by
 *  id list, by bbox, or nearest to points. JSON blob out. */
async function remoteZarrFeatures({ params }) {
  const vars = variablesOf(params);
  const [result, remote] = await withStats(async () => {
    const sources = await openDataset(params);
    const coordsSrc = await coordsSource(params);
    const src0 = sources[0];
    for (const v of vars) assertVariable(src0, v);
    const ax0 = axesOf(src0, vars[0]);
    const f = ax0.feature;
    if (!f) throw new Error(`'${vars[0]}' has no feature (reach/station) dimension; use raster.remoteZarrWindow for gridded data`);
    if (!ax0.time) throw new Error(`'${vars[0]}' has no time dimension`);

    // Which features.
    let idx = [];
    const notes = [];
    if (Array.isArray(params.featureIds) && params.featureIds.length) {
      const ids = await coordinate(src0, f.idVar);
      for (const id of params.featureIds) {
        const i = findId(ids, id);
        if (i < 0) notes.push(`${f.idVar} ${id} not in the store`);
        else idx.push(i);
      }
    } else if (Array.isArray(params.bbox) && params.bbox.length === 4) {
      const [w, s, e, n] = params.bbox.map(Number);
      const inside = (la, lo, i) => lo[i] >= w && lo[i] <= e && la[i] >= s && la[i] <= n;
      if (f.latVar && f.lonVar) {
        const [la, lo] = await Promise.all([coordinate(src0, f.latVar), coordinate(src0, f.lonVar)]);
        for (let i = 0; i < la.length; i++) if (inside(la, lo, i)) idx.push(i);
      } else if (coordsSrc) {
        // Ids only here: select in the coordinates store, then look each id up in this one.
        const cf = axesOf(coordsSrc.src, coordsSrc.variable).feature;
        const [la, lo, cids, ids] = await Promise.all([
          coordinate(coordsSrc.src, cf.latVar), coordinate(coordsSrc.src, cf.lonVar), coordinate(coordsSrc.src, cf.idVar), coordinate(src0, f.idVar),
        ]);
        for (let i = 0; i < la.length; i++) {
          if (!inside(la, lo, i)) continue;
          const here = findId(ids, cids[i]);
          if (here >= 0) idx.push(here);
        }
      } else throw new Error(`the store's ${f.name} axis has no latitude/longitude arrays; select by featureIds`);
    } else if (Array.isArray(params.points) && params.points.length) {
      for (const p of params.points) {
        const { where } = await resolvePoint(src0, vars[0], p, params, coordsSrc);
        idx.push(where.index);
      }
    } else throw new Error("select features with params.featureIds, params.bbox or params.points");
    idx = [...new Set(idx)].sort((a, b) => a - b);
    const stride = Math.max(1, Math.floor(Number(params.stride ?? 1)));
    if (stride > 1) idx = idx.filter((_, k) => k % stride === 0);
    if (!idx.length) throw new Error(`no ${f.name} matched the selection${notes.length ? ` (${notes.join("; ")})` : ""}`);
    const maxFeatures = Math.min(Number(params.maxFeatures) || 1000, envInt("HYDRO_REMOTE_MAX_FEATURES", 5000));
    if (idx.length > maxFeatures) throw new Error(`${idx.length} ${f.name}s selected, over the cap of ${maxFeatures}; use a smaller bbox or a stride`);

    const sel = await selectTime(sources, vars[0], params);
    const times = await timesOf(sel, vars[0]);
    const reduceFor = (v) => (params.reduce && typeof params.reduce === "object" ? params.reduce[v] ?? params.reduce.default : params.reduce);
    const { reduce, bins } = binTimes(times, { ...params, reduce: reduceFor(vars[0]) });
    const methodOf = Object.fromEntries(vars.map((v) => [v, binTimes(times, { ...params, reduce: reduceFor(v) }).reduce]));
    const maxRows = envInt("HYDRO_REMOTE_MAX_ROWS", 250_000);
    if (idx.length * bins.length > maxRows) throw new Error(`${idx.length} features x ${bins.length} steps is over the ${maxRows}-row cap; shorten the range, aggregate with bin, or select fewer features`);

    // Group selected features by feature chunk: one read per (chunk, time piece).
    const groups = new Map();
    for (const i of idx) {
      const c = Math.floor(i / f.chunk);
      if (!groups.has(c)) groups.set(c, []);
      groups.get(c).push(i);
    }
    const budget = budgetOf(params, 16, "this feature table");
    for (const { src, i0, i1 } of sel) {
      for (const v of vars) {
        const ax = axesOf(src, v);
        const fixedOther = {};
        applyOther(ax, fixedOther, params);
        for (const members of groups.values()) {
          budget.add(src, v, ax.dims.map((d) => (d.role === "time" ? [i0, i1] : d.role === "feature" ? [members[0], members.at(-1)] : [fixedOther[d.index], fixedOther[d.index]])));
        }
      }
    }

    if (params.plan) return { plan: budget.report({ steps: times.length, features: idx.length, variables: vars.length }) };
    // values[v][featurePos][step]
    const pos = new Map(idx.map((i, k) => [i, k]));
    const values = Object.fromEntries(vars.map((v) => [v, idx.map(() => new Float64Array(times.length).fill(NaN))]));
    for (const v of vars) {
      let step = 0;
      for (const { src, i0, i1 } of sel) {
        const ax = axesOf(src, v);
        const fx = ax.feature;
        const arr = await openArray(src, v);
        const fixedOther = {};
        applyOther(ax, fixedOther, params);
        const jobs = [];
        for (const members of groups.values()) {
          for (const t of pieces(i0, i1, ax.time.chunk)) {
            jobs.push(async () => {
              const fixed = { ...fixedOther, [fx.index]: zarr.slice(members[0], members.at(-1) + 1) };
              const { data, shape, stride: st } = await zarr.get(arr, selection(ax, t, fixed));
              const vals = decodeValues(data, src, v);
              const sliced = ax.dims.filter((d) => d.role === "time" || d.role === "feature");
              const ti = sliced.findIndex((d) => d.role === "time");
              const fi = sliced.findIndex((d) => d.role === "feature");
              for (let tt = 0; tt < shape[ti]; tt++) {
                for (const m of members) {
                  values[v][pos.get(m)][step + (t[0] - i0) + tt] = vals[tt * st[ti] + (m - members[0]) * st[fi]];
                }
              }
            });
          }
        }
        await pool(jobs, Math.min(PARALLEL(), 2));
        step += i1 - i0 + 1;
      }
    }

    const [ids, lats, lons] = await Promise.all([
      f.idVar ? coordinate(src0, f.idVar) : null,
      f.latVar ? coordinate(src0, f.latVar) : null,
      f.lonVar ? coordinate(src0, f.lonVar) : null,
    ]);
    const reduceBin = (series, b, reduce) => {
      let acc = reduce === "min" ? Infinity : reduce === "max" ? -Infinity : 0;
      let n = 0;
      for (const i of b.idx) {
        const x = series[i];
        if (!Number.isFinite(x)) continue;
        n++;
        if (reduce === "min") acc = Math.min(acc, x);
        else if (reduce === "max") acc = Math.max(acc, x);
        else acc += x;
      }
      return n === 0 ? null : tidy(reduce === "mean" ? acc / n : acc);
    };
    const rows = [];
    let valid = 0;
    idx.forEach((i, k) => {
      for (const b of bins) {
        const row = { [f.idVar ?? f.name]: ids ? ids[i] : i };
        if (lats) row.latitude = tidy(lats[i]);
        if (lons) row.longitude = tidy(lons[i]);
        row.time = b.label === undefined ? null : iso(b.label);
        for (const v of vars) {
          row[v] = reduceBin(values[v][k], b, methodOf[v]);
          if (row[v] !== null) valid++;
        }
        rows.push(row);
      }
    });
    const summary = {
      variables: vars.map((v) => ({ name: v, units: attrsOf(src0, v).units ?? null, long_name: attrsOf(src0, v).long_name ?? null })),
      features: idx.length, steps: times.length, rows: rows.length, valid,
      start: times.length ? iso(times[0]) : null, end: times.length ? iso(times.at(-1)) : null,
      reduce: methodOf, bin: params.bin ?? null, columns: Object.keys(rows[0] ?? {}),
      chunks: budget.keys.size, ...(notes.length ? { notes } : {}),
    };
    return { bytes: Buffer.from(JSON.stringify(rows)), summary };
  });
  if (result.plan) return { descriptor: null, summary: { plan: result.plan, remote } };
  return {
    bytes: result.bytes,
    encoding: "json",
    descriptor: { kind: "table", dtype: "application/json", rows: result.summary.rows, columns: result.summary.columns },
    summary: { ...result.summary, remote },
  };
}

export const remote = { remoteZarrInfo, remoteZarrPoint, remoteZarrWindow, remoteZarrZonal, remoteZarrFeatures };
