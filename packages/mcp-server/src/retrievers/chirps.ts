// Native CHIRPS retrieval adapter.
//
// HydroLang's chirps.js exports only `global-daily` and `africa-daily` as datatype
// keys, even though its own dataset table describes the monthly product. The
// vendored tree is pinned, so the monthly grids are reached here instead —
// the same call made for USGS and 3DEP.
//
// Why monthly matters: a monthly total via the daily product costs 28-31 retrievals
// of a global 0.05-degree grid, which is how "average monthly rainfall over a basin"
// became impractical. One monthly file answers it.
//
// Every CHIRPS file is one path in a directory tree whose layout differs per product and
// format (see buildUrl), which is why this is an adapter and not a URL template. The
// endpoint definition (sources/defs/chirps.ts) declares the params.
//
// GeoTIFFs are served gzipped over application/octet-stream; the caller inflates them
// (formats.ts maybeGunzip) before classification. COGs are plain; Africa BILs are a
// .tar.gz of one day's .bil + header.

import type { RetrievedSeries } from "./usgs.ts";

const BASE = "https://data.chc.ucsb.edu/products/CHIRPS-2.0/";

/** Resolution as CHIRPS spells it in the path. */
const RESOLUTION_DIR: Record<string, string> = { "0.05": "p05", "0.25": "p25", p05: "p05", p25: "p25" };

const FETCH_TIMEOUT_MS = 120_000;

/** Datatypes this adapter implements, for registry.ts's executable check. */
export function supportedDatatypes(): string[] {
  return ["global-daily", "africa-daily", "global-monthly"];
}

const pad = (v: unknown, width: number): string => String(v ?? "").trim().padStart(width, "0");

/** The file format a caller asked for, as one of the product's directory kinds. */
function formatKind(datatype: string, v: unknown): "tif" | "cog" | "bil" {
  const f = String(v ?? "").trim().toLowerCase().replace(/^\./, "");
  if (!f || ["tif", "tifs", "tiff", "geotiff"].includes(f)) return "tif";
  if (datatype === "global-daily" && ["cog", "cogs"].includes(f)) return "cog";
  if (datatype === "africa-daily" && ["bil", "bils"].includes(f)) return "bil";
  if (datatype === "global-daily" && ["netcdf", "nc"].includes(f)) {
    throw new Error("chirps global-daily netcdf is one 1.4 GB file per year; use format tif (default) or cog for one day.");
  }
  const allowed = datatype === "global-daily" ? "tif (default) or cog" : datatype === "africa-daily" ? "tif (default) or bil" : "tif";
  throw new Error(`chirps ${datatype} format must be ${allowed}; got '${v}'.`);
}

function buildUrl(datatype: string, params: Record<string, unknown>): string {
  const year = String(params.year ?? "").trim();
  if (!/^\d{4}$/.test(year)) throw new Error(`chirps needs a 4-digit 'year'; got '${params.year ?? ""}'.`);
  const month = pad(params.month, 2);
  if (!/^(0[1-9]|1[0-2])$/.test(month)) throw new Error(`chirps needs 'month' as 01-12; got '${params.month ?? ""}'.`);

  if (datatype === "global-monthly") {
    // Flat directory, no year folder: .../global_monthly/tifs/chirps-v2.0.YYYY.MM.tif.gz
    return `${BASE}global_monthly/tifs/chirps-v2.0.${year}.${month}.tif.gz`;
  }

  if (datatype === "global-daily" || datatype === "africa-daily") {
    const day = pad(params.day, 2);
    if (!/^(0[1-9]|[12]\d|3[01])$/.test(day)) throw new Error(`chirps ${datatype} needs 'day' as 01-31; got '${params.day ?? ""}'.`);
    const date = new Date(`${year}-${month}-${day}T00:00:00Z`);
    if (Number.isNaN(date.getTime()) || date.getUTCDate() !== Number(day)) {
      throw new Error(`chirps ${datatype}: ${year}-${month}-${day} is not a real date.`);
    }
    const resText = String(params.resolution ?? "0.05").trim();
    const res = RESOLUTION_DIR[resText];
    if (!res) throw new Error(`chirps ${datatype} resolution must be 0.05 or 0.25; got '${resText}'.`);
    const kind = formatKind(datatype, params.format);
    const product = datatype === "global-daily" ? "global_daily" : "africa_daily";
    if (kind === "cog") return `${BASE}${product}/cogs/${res}/${year}/chirps-v2.0.${year}.${month}.${day}.cog`;
    if (kind === "bil") return `${BASE}${product}/bils/${res}/${year}/v2p0chirps${year}${month}${day}.tar.gz`;
    return `${BASE}${product}/tifs/${res}/${year}/chirps-v2.0.${year}.${month}.${day}.tif.gz`;
  }

  throw new Error(`CHIRPS adapter supports ${supportedDatatypes().join("|")}, not '${datatype}'.`);
}

export async function retrieveChirps(datatype: string, params: Record<string, unknown>): Promise<RetrievedSeries> {
  const url = buildUrl(datatype, params);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 404) {
    throw new Error(
      `No CHIRPS file at ${url}. Check the date is within the record (1981 to roughly two months ago) ` +
        `and that the month is zero-padded.`
    );
  }
  if (!res.ok) throw new Error(`CHIRPS ${datatype} -> HTTP ${res.status} for ${url}`);

  const bytes = Buffer.from(await res.arrayBuffer());
  return {
    points: [],
    // The grid is global, so no point geometry applies; the caller clips it.
    standard_name: "precipitation",
    units: "mm",
    raw: {
      __binary__: true,
      contentType: res.headers.get("content-type") ?? "application/octet-stream",
      bytes,
    } as unknown,
  };
}
