// Native USGS 3DEP (3D Elevation Program) adapter. 3DEP is served as an ArcGIS ImageServer
// (elevation.nationalmap.gov/.../3DEPElevation/ImageServer), which HydroLang's generic GET
// path can't drive (dynamic endpoint + ArcGIS operations + GeoTIFF response). So — like USGS
// and WaterOneFlow — we build the ArcGIS requests natively:
//   grid-data    → exportImage  (bbox → GeoTIFF raster bytes)
//   point-data   → identify     (lat/lon → elevation value)
//   dataset-info → service metadata (f=json)
// The GeoTIFF is returned as binary; retrieve.ts + formats.ts land it as a `raster` handle.
// The endpoint definition (sources/defs/threedep.ts) declares the params; exportImage passes
// the vendor's format / renderingRule / interpolation / imageSR through as given.

import type { RetrievedSeries } from "./usgs.ts";
import { GEOGRAPHIC, projectBox, projectionFor } from "../lib/project.ts";

const DATASETS: Record<string, string> = {
  "3dep-dem": "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer",
};
const MAX_SIZE = 8000; // the service's maxImageWidth/maxImageHeight (?f=json, 2026-09-25)

const str = (v: unknown): string => (Array.isArray(v) ? v.join(",") : String(v ?? "")).trim();

/** Parse a bbox given as [w,s,e,n], "w,s,e,n", or "[w,s,e,n]" → four numbers. */
function parseBbox(v: unknown): [number, number, number, number] {
  const nums = (Array.isArray(v) ? v : str(v).replace(/[[\]\s]/g, "").split(",")).map(Number);
  const [w, s, e, n] = nums;
  if (nums.length !== 4 || nums.some((x) => !Number.isFinite(x)) || w >= e || s >= n) {
    throw new Error(`bbox must be [west,south,east,north] in degrees (lon/lat); got '${str(v)}'`);
  }
  return nums as [number, number, number, number];
}

/** Pixel dimensions for a bbox at a target ground resolution (m), capped to MAX_SIZE. */
function sizeFor(bbox: [number, number, number, number], resM: number): [number, number] {
  const [w, s, e, n] = bbox;
  const midLat = ((s + n) / 2) * (Math.PI / 180);
  const widthM = Math.abs(e - w) * 111320 * Math.cos(midLat);
  const heightM = Math.abs(n - s) * 111320;
  let width = Math.max(1, Math.round(widthM / resM));
  let height = Math.max(1, Math.round(heightM / resM));
  if (width > MAX_SIZE || height > MAX_SIZE) {
    const scale = MAX_SIZE / Math.max(width, height);
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
  }
  return [width, height];
}

const sig = (v: number, digits = 6): number => Number(v.toPrecision(digits));
const CAPPED = (res: number) =>
  ` 3DEP exports at most ${MAX_SIZE} cells a side, so the cells are larger than the ${res} m asked; for ${res} m, ask for the box in parts and join them with gdal.raster.mosaic.`;

/** What to ask exportImage for: the box and its CRS, the size, and the reply's note on the grid. */
interface ExportGrid { box: number[]; boxSR: number; width: number; height: number; note: string }

/**
 * The export for a lon/lat box at a ground resolution, in the output CRS asked for. In a projected
 * CRS this module can project to (UTM, CONUS Albers, Web Mercator), the box is the one the lon/lat
 * box covers there, widened to whole cells of exactly `res` metres. Sized from the lon/lat box
 * instead, as it used to be, the export's cells came out 10.22 m for 10 in UTM and 10.47 m in
 * Albers, and callers took them for 10 (the model evaluation of 2026-10-08).
 */
export function exportGrid(bbox: [number, number, number, number], res: number, wkid: number): ExportGrid {
  const project = projectionFor(wkid);
  if (project) {
    const [x0, y0, x1, y1] = projectBox(bbox, project);
    let cell = res;
    let width = Math.ceil((x1 - x0) / cell - 1e-9), height = Math.ceil((y1 - y0) / cell - 1e-9);
    const capped = Math.max(width, height) > MAX_SIZE;
    if (capped) {
      cell = Math.ceil((res * Math.max(width, height)) / MAX_SIZE * 100) / 100;
      width = Math.ceil((x1 - x0) / cell - 1e-9);
      height = Math.ceil((y1 - y0) / cell - 1e-9);
    }
    const box = [x0, y1 - height * cell, x0 + width * cell, y1];
    return {
      box, boxSR: wkid, width, height,
      note: `${width}×${height} cells of ${cell} m in EPSG:${wkid}, x ${sig(box[0], 9)} to ${sig(box[2], 9)}, y ${sig(box[1], 9)} to ${sig(box[3], 9)}.${capped ? CAPPED(res) : ""}`,
    };
  }
  const [width, height] = sizeFor(bbox, res);
  const [w, s, e, n] = bbox;
  const capped = width === MAX_SIZE || height === MAX_SIZE;
  if (GEOGRAPHIC.has(wkid)) {
    const dx = (e - w) / width, dy = (n - s) / height;
    const metres = (Math.PI / 180) * 6371008.8;
    const midLat = ((s + n) / 2) * (Math.PI / 180);
    return {
      box: bbox, boxSR: 4326, width, height,
      note: `${width}×${height} cells of ${sig(dx)}° × ${sig(dy)}° (about ${sig(dx * metres * Math.cos(midLat), 4)} m × ${sig(dy * metres, 4)} m on the ground) in EPSG:${wkid}, over [${bbox.join(", ")}].${capped ? CAPPED(res) : ""}`,
    };
  }
  return {
    box: bbox, boxSR: 4326, width, height,
    note: `${width}×${height} cells in EPSG:${wkid}, sized from the lon/lat box: in this CRS a cell is about ${res} m, not exactly (raster.info gives its size).${capped ? CAPPED(res) : ""}`,
  };
}

/** ArcGIS answers a failed export with HTTP 200 and a JSON error body, whatever the
 *  content type says (image/tiff for RSP_Majority on F32 data, image/bmp for raw-F32 bmp). */
function arcgisError(bytes: Buffer): string | null {
  if (bytes[0] !== 0x7b /* { */) return null;
  try {
    const j = JSON.parse(bytes.toString("utf8")) as { error?: { message?: string; details?: string[] } };
    if (!j.error) return null;
    return [j.error.message, ...(j.error.details ?? [])].filter(Boolean).join(" ").trim() || "unknown error";
  } catch {
    return null;
  }
}

export async function retrieveThreeDEP(datatype: string, params: Record<string, unknown>): Promise<RetrievedSeries> {
  const dataset = str(params.dataset) || "3dep-dem";
  const baseUrl = DATASETS[dataset];
  if (!baseUrl) throw new Error(`Unknown 3DEP dataset '${dataset}'. Known: ${Object.keys(DATASETS).join(", ")}.`);

  if (datatype === "grid-data") {
    const bbox = parseBbox(params.bbox);
    // Output CRS: lon/lat unless asked otherwise (the service's own is Web Mercator).
    const wkid = Number(str(params.imageSR) || "4326");
    const grid = exportGrid(bbox, Number(params.resolution) || 30, wkid);
    const q = new URLSearchParams({
      bbox: grid.box.join(","),
      bboxSR: String(grid.boxSR),
      imageSR: String(wkid),
      size: `${grid.width},${grid.height}`,
      // The box as given, not widened to the size's shape: the cells are then the box over the size.
      adjustAspectRatio: "false",
      format: str(params.format) || "tiff",
      interpolation: str(params.interpolation) || "RSP_BilinearInterpolation",
      f: "image",
    });
    // A server-side raster function by name (hillshade, slope, contours, ...).
    const rule = str(params.renderingRule);
    if (rule) q.set("renderingRule", JSON.stringify({ rasterFunction: rule }));
    const resp = await fetch(`${baseUrl}/exportImage?${q}`);
    if (!resp.ok) throw new Error(`3DEP exportImage ${resp.status}: ${(await resp.text()).slice(0, 160)}`);
    const ct = resp.headers.get("content-type") ?? "";
    const bytes = Buffer.from(await resp.arrayBuffer());
    const err = arcgisError(bytes);
    if (err || /json/.test(ct)) {
      throw new Error(`3DEP exportImage returned an error instead of data: ${err ?? bytes.toString("utf8").slice(0, 200)}`);
    }
    return { points: [], raw: { __binary__: true, contentType: ct || "image/tiff", bytes } as unknown, normalized: false, note: `3DEP ${rule || "elevation (m)"}: ${grid.note}` };
  }

  if (datatype === "point-data") {
    const lat = Number(params.latitude);
    const lon = Number(params.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error("point-data needs numeric latitude and longitude.");
    // The INPUT SR must ride in the geometry JSON — the `sr`/bare-xy form is read as the
    // service SR (Web Mercator), which silently samples the wrong place → NoData.
    const geometry = encodeURIComponent(JSON.stringify({ x: lon, y: lat, spatialReference: { wkid: 4326 } }));
    const url =
      `${baseUrl}/identify?geometry=${geometry}&geometryType=esriGeometryPoint` +
      `&returnGeometry=false&f=json`;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`3DEP identify ${resp.status}: ${(await resp.text()).slice(0, 160)}`);
    const json: any = await resp.json();
    if (json?.error) throw new Error(`3DEP identify returned an error instead of data: ${json.error.message ?? JSON.stringify(json.error)}`);
    const raw = json?.value;
    const elevation = raw === undefined || raw === null || raw === "NoData" ? null : Number(raw);
    // Outside 3DEP coverage (e.g. open ocean) identify answers 200 with value "NoData".
    if (elevation === null || !Number.isFinite(elevation)) {
      throw new Error(`3DEP returned no data at latitude ${lat}, longitude ${lon} (value "${raw ?? "missing"}": outside 3DEP coverage).`);
    }
    return { points: [], raw: { dataset, latitude: lat, longitude: lon, elevation, units: "meters" }, normalized: false };
  }

  if (datatype === "dataset-info") {
    const resp = await fetch(`${baseUrl}?f=json`);
    if (!resp.ok) throw new Error(`3DEP service info ${resp.status}`);
    return { points: [], raw: await resp.json(), normalized: false };
  }

  throw new Error(`3DEP adapter supports grid-data | point-data | dataset-info, not '${datatype}'.`);
}
