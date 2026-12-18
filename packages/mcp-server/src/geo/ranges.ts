// Coordinates in a run_geo_op call that can't be what they say: a latitude past ±90, a longitude
// past ±180, a bbox in degrees out of range or out of order, a lon/lat box given to a projected
// raster with nothing saying it is lon/lat. A warning, not a refusal (decided 2026-10-15): the op
// runs as asked, and the reply says what looks wrong. Before, such a call failed in PROJ's or
// GDAL's words ("Error transforming point", "falls completely outside source raster extent"),
// which said nothing of the swap, the 0–360 longitude or the missing bbox-crs.

import type { OpDescriptor } from "./ops-registry.ts";

const LAT = ["lat", "latitude"];
const LON = ["lon", "lng", "long", "longitude"];
const GEOGRAPHIC = /^(EPSG:(4326|4269|4258|4283|4617)|OGC:CRS84|CRS84|WGS84|NAD83)$/i;

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const pick = (o: Record<string, unknown>, names: string[]): [string, number] | undefined => {
  for (const n of names) {
    const v = num(o[n]);
    if (v !== undefined) return [n, v];
  }
  return undefined;
};

/** A point's lon and lat, wherever a call gives them: the params themselves, or an object in them. */
function pointWarnings(where: string, o: Record<string, unknown>, out: string[]): void {
  const lat = pick(o, LAT);
  const lon = pick(o, LON);
  if (lat && Math.abs(lat[1]) > 90) {
    const swapped = lon && Math.abs(lon[1]) <= 90 && Math.abs(lat[1]) <= 180;
    out.push(`${where}${lat[0]} ${lat[1]} is not a latitude (-90 to 90)${swapped ? `: with ${lon![0]} ${lon![1]}, the two look swapped` : ""}.`);
  }
  if (lon && Math.abs(lon[1]) > 180) {
    out.push(`${where}${lon[0]} ${lon[1]} is not a longitude (-180 to 180)${lon[1] > 180 && lon[1] <= 360 ? `: on the 0–360 convention it is ${Number((lon[1] - 360).toFixed(9))}` : ""}.`);
  }
}

/** What looks wrong with the call's coordinates, given the op and the input raster's CRS. */
export function rangeWarnings(op: OpDescriptor, params: Record<string, unknown>, inputCrs: string | undefined): string[] {
  const out: string[] = [];
  pointWarnings("", params, out);
  for (const [name, v] of Object.entries(params)) {
    if (v && typeof v === "object" && !Array.isArray(v)) pointWarnings(`${name}: `, v as Record<string, unknown>, out);
  }
  const bbox = params.bbox;
  if (Array.isArray(bbox) && bbox.length === 4 && bbox.every((x) => num(x) !== undefined)) {
    const [w, s, e, n] = bbox as number[];
    const declared = op.params.find((p) => p.name === "bbox");
    const bboxCrs = typeof params["bbox-crs"] === "string" ? (params["bbox-crs"] as string) : undefined;
    const inDegrees = /degree/i.test(declared?.units ?? "") || (bboxCrs !== undefined && GEOGRAPHIC.test(bboxCrs));
    const looksLonLat = [w, e].every((x) => Math.abs(x) <= 180) && [s, n].every((y) => Math.abs(y) <= 90);
    if (inDegrees) {
      if (!looksLonLat) {
        const latFirst = [w, e].every((x) => Math.abs(x) <= 90) && [s, n].some((y) => Math.abs(y) > 90) && [s, n].every((y) => Math.abs(y) <= 180);
        out.push(
          `bbox ${JSON.stringify(bbox)} is not [minLon, minLat, maxLon, maxLat] in degrees` +
            (latFirst ? ": it looks lat-first, [minLat, minLon, maxLat, maxLon]." : [w, e].some((x) => x > 180 && x <= 360) ? ": its longitudes look 0–360; subtract 360 from those over 180." : ": its numbers look like meters or another CRS's units.")
        );
      } else if (w >= e || s >= n) {
        out.push(`bbox ${JSON.stringify(bbox)} is not [minLon, minLat, maxLon, maxLat]: ${w >= e ? "its west is not below its east" : "its south is not below its north"}.`);
      }
    } else if (declared && bboxCrs === undefined && looksLonLat && inputCrs && !GEOGRAPHIC.test(inputCrs) && op.params.some((p) => p.name === "bbox-crs")) {
      // GDAL reads a bbox in the raster's CRS unless bbox-crs says otherwise.
      out.push(`bbox ${JSON.stringify(bbox)} looks like lon/lat degrees, and without bbox-crs it is read in the input's CRS (${inputCrs}), in its units: add "bbox-crs": "EPSG:4326" if it is lon/lat.`);
    }
  }
  return out;
}
