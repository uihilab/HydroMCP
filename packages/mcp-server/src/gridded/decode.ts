// Decoding gridded files for retrieval, through the transform container (SciWrid for
// GRIB2 / NetCDF / Zarr, GDAL for GeoTIFF). The retriever fetches the bytes into
// the shared blob volume (cache.ts) and asks for exactly the selection the caller wanted:
// a value series at a point, or a window over a bbox. The container is the only place
// these codecs live, so gridded retrieval fails closed when it isn't running.

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { callContainer, containerUrl, type OpResponse } from "../geo/remote.ts";
import { sharedBlobRoot } from "../context.ts";

async function op(name: string, params: Record<string, unknown>, inputRefs: Record<string, string>): Promise<OpResponse> {
  let resp: OpResponse;
  try {
    resp = await callContainer(name, params, inputRefs);
  } catch (e) {
    const why = (e as Error).name === "AbortError" ? "timed out" : (e as Error).message;
    throw new Error(`gridded data needs the transform container, which is unavailable at ${containerUrl()} (${why}).`);
  }
  if (resp.error) throw new Error(`${name}: ${resp.error.message}`);
  return resp;
}

export interface GridInfo {
  format?: string;
  variable_names?: string[];
  times?: { values?: string[] };
  bbox?: number[];
  [k: string]: unknown;
}

/** What a gridded file holds: format, variable names, time axis, extent. */
export async function gridInfo(ref: string): Promise<GridInfo> {
  return ((await op("raster.info", {}, { data: ref })).summary ?? {}) as GridInfo;
}

/** The variable name a file actually uses: `wanted` when present, else the file's only
 *  variable (a single-message GRIB2 names it by its long name, e.g. "Temperature"). */
export async function resolveVariable(ref: string, wanted?: string): Promise<string> {
  const names = (await gridInfo(ref)).variable_names ?? [];
  if (wanted && names.includes(wanted)) return wanted;
  if (names.length === 1) return names[0];
  throw new Error(`variable ${wanted ? `'${wanted}' ` : ""}not found; the file has: ${names.join(", ") || "(none)"}`);
}

/** Values at one point: one per timestep in the file (or the given index/date range). */
export async function pointSeries(
  ref: string,
  sel: { variable: string; lat: number; lon: number; t1?: number; t2?: number; dateRange?: [string, string] }
): Promise<{ time: string; value: number | null }[]> {
  const s = (await op("raster.extractPoint", sel, { data: ref })).summary as { timeseries?: { time: string; value: number | null }[] } | null;
  return (s?.timeseries ?? []).map((p) => ({ time: p.time, value: p.value === null || !Number.isFinite(p.value) ? null : p.value }));
}

/** A window over `bbox` as GeoTIFF bytes (EPSG:4326), `width`×`height` cells. */
export async function gridWindow(
  ref: string,
  sel: { variable: string; bbox: number[]; width: number; height: number; time?: number; date?: string }
): Promise<Buffer> {
  const resp = await op("raster.extractGrid", sel, { data: ref });
  if (!resp.outputRef) throw new Error("raster.extractGrid returned no output");
  const out = join(sharedBlobRoot(), resp.outputRef);
  try {
    return await readFile(out);
  } finally {
    await rm(out, { force: true });
  }
}

/** Grid size for a bbox at roughly the source's own resolution (degrees per cell),
 *  capped so a window never balloons (2000 cells a side at most). */
export function windowSize(bbox: number[], degPerCell: number): { width: number; height: number } {
  const [w, s, e, n] = bbox;
  const clamp = (x: number) => Math.max(1, Math.min(2000, Math.round(x)));
  return { width: clamp((e - w) / degPerCell), height: clamp((n - s) / degPerCell) };
}
