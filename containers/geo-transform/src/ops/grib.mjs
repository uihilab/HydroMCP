// GRIB editions 1 and 2, read with GDAL. SciWrid placed the cells of a Lambert
// conformal GRIB2 (every HRRR file) as if the grid were regular in longitude and latitude, and
// could not read PNG or CCSDS packing (MRMS, ECMWF open data) or GRIB1 (ERA5 from CDS). GDAL reads
// all of them and agrees with ecCodes cell for cell, so the gridded-file ops read GRIB here and
// read NetCDF and Zarr with GDAL too (gdalgrid.mjs). gridded.mjs holds the ops; this file answers
// what a GRIB file holds. The values at a point and a window warped onto a lon/lat grid are read
// as from any GDAL dataset (gdalgrid.mjs).

import { randomUUID } from "node:crypto";
import { gdal } from "./rasterio.mjs";
import { gridOf, cellValues, bandWindows } from "./gdalgrid.mjs";

/** 1 or 2 when the bytes are a GRIB file, else null. */
export function gribEdition(bytes) {
  if (!bytes || bytes.length < 8 || bytes.toString("latin1", 0, 4) !== "GRIB") return null;
  return bytes[7] === 1 || bytes[7] === 2 ? bytes[7] : null;
}

/** Each message's byte range, and how many fields (GDAL bands) it holds: one in GRIB1; in GRIB2
 *  one per data section, as a message may repeat sections 2 to 7. */
export function gribMessages(bytes) {
  const out = [];
  let o = 0;
  while (o + 16 <= bytes.length) {
    if (bytes.toString("latin1", o, o + 4) !== "GRIB") { o++; continue; }
    const edition = bytes[o + 7];
    const length = edition === 2 ? Number(bytes.readBigUInt64BE(o + 8)) : bytes.readUIntBE(o + 4, 3);
    if (!length || o + length > bytes.length) break;
    let fields = 1;
    if (edition === 2) {
      fields = 0;
      for (let s = o + 16; s + 5 <= o + length - 4;) {
        const len = bytes.readUInt32BE(s);
        if (!len) break;
        if (bytes[s + 4] === 7) fields++;
        s += len;
      }
    }
    out.push({ start: o, end: o + length, fields: Math.max(1, fields) });
    o += length;
  }
  return out;
}

/** GRIB2 product definition templates for a value over a time interval (an accumulation, a mean,
 *  a maximum): WMO code table 4.0. */
const STATISTICAL = new Set([8, 9, 10, 11, 12, 13, 14, 34, 42, 43, 46, 47, 61, 62, 63, 67, 68, 72, 73, 78, 79, 82, 83, 84, 85, 91]);

const iso = (seconds) => (Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString().replace(".000Z", "Z") : null);

/** The parameter a band holds and its name. GDAL names an accumulation by its hours (APCP01,
 *  APCP06, with "01 hr" in front of the comment). Bands are grouped by parameter, level and
 *  that period, not by GDAL's name: an hourly and a 6-hour total are different quantities (a file
 *  holding both listed them as one variable's steps, and `reduce: sum` added them), while the
 *  hourly totals of several forecast hours are one variable's steps. */
function bandParameter(band) {
  const md = band.getMetadata();
  const hours = /^(\d+) hr /.exec(md.GRIB_COMMENT ?? "");
  let element = md.GRIB_ELEMENT ?? "";
  const gdalName = element;
  if (hours && element.endsWith(hours[1])) element = element.slice(0, -hours[1].length);
  const pds = (md.GRIB_PDS_TEMPLATE_NUMBERS ?? "").split(" ").map(Number);
  const discipline = parseInt(md.GRIB_DISCIPLINE ?? "", 10);
  const unknown = !element || element === "unknown";
  if (unknown && Number.isFinite(discipline)) element = `${discipline}.${pds[0]}.${pds[1]}`;
  const longName = (md.GRIB_COMMENT ?? "").replace(/^\d+ hr /, "").replace(/\s*\[[^\]]*\]\s*$/, "").trim();
  const level = md.GRIB_SHORT_NAME ?? "";
  // GDAL's hours are the interval's length only in a statistically processed field (template
  // 4.8 and its relatives); on an instantaneous field (4.0) they are the forecast hour.
  const period = hours && STATISTICAL.has(Number(md.GRIB_PDS_PDTN)) ? Number(hours[1]) : null;
  return {
    key: `${Number.isFinite(discipline) ? `${discipline}|${pds[0]}|${pds[1]}` : element}|${level}|${period ?? ""}`,
    element: element || "unnamed",
    gdalName: unknown ? element : gdalName,
    period,
    longName: unknown ? "" : longName,
    level,
    units: (md.GRIB_UNIT ?? "").replace(/^\[(.*)\]$/, "$1"),
    validTime: Number(md.GRIB_VALID_TIME),
  };
}

/**
 * Open GRIB bytes. The result lists the variables (one per parameter and level, with a step per
 * band in valid-time order) and reads points and windows. Close it when done.
 */
export function openGrib(bytes) {
  const path = `/vsimem/${randomUUID()}.grib`;
  gdal.vsimem.set(bytes, path);
  let ds;
  try {
    ds = gdal.open(path);
  } catch (e) {
    gdal.vsimem.release(path);
    throw new Error(`GDAL could not read this GRIB file (${e.message})`);
  }
  const groups = new Map();
  ds.bands.forEach((band) => {
    const p = bandParameter(band);
    const g = groups.get(p.key) ?? { ...p, bands: [] };
    g.bands.push({ id: band.id, time: p.validTime });
    groups.set(p.key, g);
  });
  // A parameter at one level over one period is named by its element (TMP, APCP); at several
  // levels, by element and level (TMP:2-HTGL); over several periods, by GDAL's name, which holds
  // the period's hours (APCP01, APCP06).
  const levels = {}, periods = {};
  for (const g of groups.values()) {
    (levels[g.element] ??= new Set()).add(g.level);
    (periods[`${g.element}|${g.level}`] ??= new Set()).add(g.period);
  }
  const variables = [...groups.values()].map((g) => {
    const bands = g.bands.slice().sort((a, b) => (a.time - b.time) || (a.id - b.id));
    const element = periods[`${g.element}|${g.level}`].size > 1 ? g.gdalName : g.element;
    return {
      name: levels[g.element].size > 1 ? `${element}:${g.level}` : element,
      element: g.element,
      long_name: g.longName,
      level: g.level,
      ...(g.period !== null ? { accumulationHours: g.period } : {}),
      units: g.units,
      bands: bands.map((b) => b.id),
      times: bands.map((b) => iso(b.time)),
    };
  });
  const grid = gridOf(ds);
  const edition = gribEdition(bytes);

  return {
    format: edition === 1 ? "grib1" : "grib2",
    variables,
    grid,

    /** The cell holding (lat, lon) and its values over steps t1..t2; null off the grid. */
    async point(v, t1, t2, lat, lon) {
      return cellValues(ds, grid, v.bands.slice(t1, t2 + 1), lat, lon);
    },

    /** One lon/lat grid per step over `bbox`, nearest cell; NaN where the file has no cell. */
    windows(v, steps, bbox, width, height) {
      return bandWindows(ds, grid, steps.map((step) => v.bands[step]), bbox, width, height);
    },

    /** The messages holding `bands`, cut from the file unchanged. A message holding several
     *  fields is kept whole; `extra` counts the fields that came along. */
    cut(bands) {
      const keep = new Set(bands);
      const parts = [];
      let id = 1, extra = 0;
      for (const m of gribMessages(bytes)) {
        const ids = Array.from({ length: m.fields }, (_, i) => id + i);
        id += m.fields;
        if (ids.some((i) => keep.has(i))) {
          parts.push(bytes.subarray(m.start, m.end));
          extra += ids.filter((i) => !keep.has(i)).length;
        }
      }
      if (id - 1 !== ds.bands.count()) throw new Error(`could not match this GRIB file's ${ds.bands.count()} fields to its messages`);
      return { bytes: Buffer.concat(parts), extra };
    },

    close() {
      ds.close();
      gdal.vsimem.release(path);
    },
  };
}

