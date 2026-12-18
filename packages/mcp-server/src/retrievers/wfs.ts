// Native adapter for the USGS WMA GeoServer WFS (api.water.usgs.gov/geoserver/wmadata),
// which serves both `nhdplus` (flowlines, waterbodies, catchments, gages) and `wbd`
// (HUC 2-12 boundaries). One adapter because it is one server with one protocol.
//
// Why not HydroLang's files: they hand the caller the raw WFS request, and the source
// test run (its results CSV, kept outside the repo) hit every consequence. Live-checked
// 2026-09-24:
//   - WFS 2.0.0 reads a bare EPSG:4326 bbox as lat/lon, so a lon/lat box matched
//     nothing (27 empty results). A CRS on the box fixes it.
//   - bbox and cql_filter are mutually exclusive on this server (500 / exception).
//     The box goes into the CQL instead, as INTERSECTS(geom, SRID=4326;POLYGON(...)).
//     Not BBOX(): GeoServer answers BBOX from each feature's bounding rectangle, so an
//     Iowa City box returned HUC2 regions 04 and 10 as well as 07. INTERSECTS tests the
//     real shape. Without SRID the literal is read lat/lon and matches nothing.
//   - The caller's filter is wrapped in parentheses after the box, so it must be one
//     self-contained expression: huc8='x') OR (huc8 LIKE '17%' closed the wrapper
//     early and its OR returned Pacific Northwest HUCs from an Iowa box.
//   - maxFeatures is ignored under 2.0.0; `count` is the limit.
//   - typeName/version/service/request were caller-settable, so a "huc06" request
//     could return HUC12 data under a huc06 label.
//   - Nothing bounded size: HUC2 polygons average 3.5 MB (77 MB for all 22), and wbd12 has 101,725
//     features. So: a bbox or cql_filter is required, `limit` defaults to 200, and
//     the download is cut off at a byte cap.
//   - USGS's front-end firewall 403s some multi-condition filters (state='IA' AND
//     class='Ref'; IN ('a','b')). The adapter does not try to get around it; a 403
//     is reported as the firewall's refusal.

import type { RetrievedSeries } from "./usgs.ts";

const ENDPOINT = process.env.HYDRO_WFS_URL ?? "https://api.water.usgs.gov/geoserver/wmadata/ows";
const FETCH_TIMEOUT_MS = 180_000;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 2000;
const MAX_BYTES = Number(process.env.HYDRO_WFS_MAX_BYTES ?? 100 * 1024 * 1024);
/** One or more `attr [ASC|DESC]` terms (GeoServer also takes the WFS 1.1 A|D suffix). */
const SORT_BY = /^[A-Za-z_]\w*(\s+(ASC|DESC|A|D))?(\s*,\s*[A-Za-z_]\w*(\s+(ASC|DESC|A|D))?)*$/i;

interface Layer { typeName: string; geom: string }

const NHD = "the_geom";
const WBD = "SHAPE";
export const LAYERS: Record<string, Record<string, Layer>> = {
  nhdplus: {
    flowlines: { typeName: "wmadata:nhdflowline_network", geom: NHD },
    waterbodies: { typeName: "wmadata:nhdwaterbody", geom: NHD },
    catchments: { typeName: "wmadata:catchmentsp", geom: NHD },
    gages: { typeName: "wmadata:gagesii", geom: NHD },
  },
  wbd: Object.fromEntries(
    ["02", "04", "06", "08", "10", "12"].map((n) => [`huc${n}`, { typeName: `wmadata:wbd${n}_20201006`, geom: WBD }])
  ),
};

export function supportedDatatypes(source: string): string[] {
  return Object.keys(LAYERS[source] ?? {});
}

/** [W,S,E,N] from an array, "W,S,E,N", or "[W, S, E, N]" (a trailing CRS token is tolerated). */
export function parseBbox(v: unknown): number[] | null {
  if (v === undefined || v === null || v === "") return null;
  const parts = Array.isArray(v) ? v : String(v).replace(/[[\]]/g, "").split(",");
  const nums = parts.slice(0, 4).map((x) => Number(String(x).trim()));
  const [w, s, e, n] = nums;
  if (nums.length !== 4 || nums.some((x) => !Number.isFinite(x)) || w >= e || s >= n || s < -90 || n > 90 || w < -180 || e > 180) {
    throw new Error(`bbox must be [west, south, east, north] in degrees (lon/lat), e.g. [-93.65, 41.5, -93.5, 41.6]; got ${JSON.stringify(v)}.`);
  }
  return nums;
}

function intParam(v: unknown, name: string, dflt: number, min: number, max: number): number {
  if (v === undefined || v === null || v === "") return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}; got ${JSON.stringify(v)}.`);
  return n;
}

/**
 * Refuse a filter that is not one self-contained expression: every quote closed and
 * every parenthesis matched, never closing more than it opened. Anything else could
 * close the parentheses buildFilter wraps it in and OR its way out of the box.
 * Quotes follow CQL: a string is '...' and '' inside it is a literal quote.
 */
export function checkFilter(cql: string): void {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < cql.length; i++) {
    const ch = cql[i];
    if (inString) {
      if (ch === "'" && cql[i + 1] === "'") i++;
      else if (ch === "'") inString = false;
      continue;
    }
    if (ch === "'") inString = true;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) break;
  }
  if (inString || depth !== 0) {
    throw new Error(
      `cql_filter must be one complete expression, with every quote closed and every parenthesis matched; ` +
        `got ${JSON.stringify(cql)}.`
    );
  }
}

/** The CQL sent to the server: the box as a real-shape test, then the caller's filter. */
export function buildFilter(layer: Layer, bbox: number[] | null, cql: string | null): string {
  if (cql) checkFilter(cql);
  let box: string | null = null;
  if (bbox) {
    const [w, s, e, n] = bbox;
    box = `INTERSECTS(${layer.geom}, SRID=4326;POLYGON((${w} ${s}, ${e} ${s}, ${e} ${n}, ${w} ${n}, ${w} ${s})))`;
  }
  if (box && cql) return `${box} AND (${cql})`;
  return (box ?? cql)!;
}

function query(layer: Layer, filter: string, extra: Record<string, string>): URLSearchParams {
  return new URLSearchParams({
    service: "WFS", version: "2.0.0", request: "GetFeature",
    typeName: layer.typeName, cql_filter: filter, ...extra,
  });
}

/** Read the body, but stop at MAX_BYTES rather than buffer a multi-gigabyte response. */
async function readCapped(res: Response): Promise<string> {
  const reader = res.body!.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw new Error(
        `response passed ${Math.round(MAX_BYTES / 1048576)} MB and was stopped. Narrow bbox or cql_filter, lower limit, ` +
          `use a finer HUC level, or set propertyName to attributes only (no geometry).`
      );
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function get(url: string, what: string): Promise<{ status: number; body: string }> {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (res.status === 403) {
    await res.body?.cancel();
    throw new Error(
      `${what}: USGS's firewall rejected the request (403). It refuses some filters with several quoted ` +
        `conditions. Use a single condition and refine the result with the vector transform tools ` +
        `(vector.attribute-filter).`
    );
  }
  return { status: res.status, body: await readCapped(res) };
}

/** Total matches, from a resultType=hits request (no features transferred). */
async function countMatches(layer: Layer, filter: string): Promise<number | null> {
  const { status, body } = await get(`${ENDPOINT}?${query(layer, filter, { resultType: "hits" })}`, "count");
  const m = status === 200 ? /numberMatched="(\d+)"/.exec(body) : null;
  return m ? Number(m[1]) : null;
}

/** The exception text of an OGC error document, or the start of the body. */
function serverMessage(body: string): string {
  const texts = [...body.matchAll(/<(?:\w+:)?(?:ServiceException|ExceptionText)\b[^>]*>([\s\S]*?)<\//g)].map((m) => m[1].trim());
  return (texts.join("; ") || body).replace(/\s+/g, " ").slice(0, 300);
}

export async function retrieveWfs(source: string, datatype: string, params: Record<string, unknown>): Promise<RetrievedSeries> {
  const layer = LAYERS[source]?.[datatype];
  if (!layer) throw new Error(`${source} supports ${supportedDatatypes(source).join("|")}, not '${datatype}'.`);

  const bbox = parseBbox(params.bbox);
  const cql = typeof params.cql_filter === "string" && params.cql_filter.trim() ? params.cql_filter.trim() : null;
  if (!bbox && !cql) {
    throw new Error(`${source} ${datatype} needs params.bbox or params.cql_filter: an unbounded request can return the whole layer.`);
  }
  const limit = intParam(params.limit, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT);
  const offset = intParam(params.offset, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
  const filter = buildFilter(layer, bbox, cql);

  const extra: Record<string, string> = { outputFormat: "application/json", count: String(limit) };
  if (offset) extra.startIndex = String(offset);
  if (typeof params.propertyName === "string" && params.propertyName.trim()) extra.propertyName = params.propertyName.trim();
  // WFS 2.0 sortBy ("attr ASC|DESC", comma-separated for several) and the output CRS.
  // The box is unaffected by srsName: it rides in the CQL with its own SRID=4326.
  const sortBy = typeof params.sortBy === "string" ? params.sortBy.trim() : "";
  if (sortBy) {
    if (!SORT_BY.test(sortBy)) {
      throw new Error(`sortBy must be attribute names, each optionally followed by ASC or DESC, e.g. "areasqkm DESC"; got ${JSON.stringify(params.sortBy)}.`);
    }
    extra.sortBy = sortBy;
  }
  const srsName = typeof params.srsName === "string" ? params.srsName.trim() : "";
  if (srsName) {
    if (!/^(EPSG:\d+|urn:ogc:def:crs:EPSG::\d+)$/i.test(srsName)) {
      throw new Error(`srsName must be an EPSG code such as "EPSG:4326" or "EPSG:3857"; got ${JSON.stringify(params.srsName)}.`);
    }
    extra.srsName = srsName;
  }

  const { status, body } = await get(`${ENDPOINT}?${query(layer, filter, extra)}`, `${source} ${datatype}`);
  let fc: { type?: string; features?: unknown[] };
  try {
    fc = JSON.parse(body);
  } catch {
    throw new Error(`${source} ${datatype} -> HTTP ${status}: ${serverMessage(body)}`);
  }
  if (status !== 200 || fc.type !== "FeatureCollection") {
    throw new Error(`${source} ${datatype} -> HTTP ${status}: ${serverMessage(body)}`);
  }

  // propertyName without the geometry column means attributes only. The WBD and gages
  // layers honour that; flowlines and waterbodies send the geometry regardless (live-
  // checked 2026-09-24), so drop it here and store what was asked for.
  const props = extra.propertyName?.split(",").map((s) => s.trim().toLowerCase());
  if (props && !props.includes(layer.geom.toLowerCase())) {
    for (const f of (fc.features ?? []) as { geometry?: unknown }[]) f.geometry = null;
  }

  // A full page may not be all of it: say how many match, so a partial answer is never silent.
  const returned = fc.features?.length ?? 0;
  let note: string | undefined;
  let matched: number | undefined;
  if (returned === limit) {
    const total = await countMatches(layer, filter);
    if (total !== null && total > offset + returned) {
      matched = total;
      note = `Returned features ${offset + 1}-${offset + returned} of ${total} matching. Pass offset=${offset + returned} for the next page, or narrow bbox/cql_filter.`;
    }
  }
  return { points: [], raw: fc, normalized: false, note, matched };
}
