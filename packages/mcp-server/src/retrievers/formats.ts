// Binary format entry point. When a retriever returns bytes that aren't a timeseries
// (GeoTIFF, GRIB2, NetCDF, zipped shapefile, …), this classifies them into the correct
// artifact **kind** + canonical dtype so the store lands them where downstream tools can
// pick them up (a `raster` handle feeds the geo-transform container, a `vector` handle the
// turf ops), instead of an opaque `application/octet-stream` blob.
//
// Deliberately a small, extensible REGISTRY: adding a new binary format is one row here,
// not a code change elsewhere — the scalable "receive → normalize to correct type" surface.
// It does NOT decode the payload (that's the transform container's job); it only assigns
// the right kind/dtype from the HTTP content-type, falling back to magic-byte sniffing when
// the server sends a generic type (very common for cloud raster endpoints).

import { gunzipSync } from "node:zlib";
import type { ArtifactKind } from "@hydromcp/workspace-store";

/** Ceiling on an inflated payload, so a small download cannot exhaust memory.
 *  Read at call time so a host can raise it without a restart. */
const maxInflated = (): number => {
  const raw = Number(process.env.HYDRO_MAX_INFLATED_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : 256 * 1024 * 1024;
};

/**
 * Inflate a gzipped payload so the bytes underneath can be classified.
 *
 * Several archives serve a raster gzipped with no hint of what is inside — CHIRPS
 * ships every daily and monthly GeoTIFF as `.tif.gz` over `application/octet-stream`.
 * Classification then saw gzip magic bytes it had no rule for, stored the file as an
 * opaque artifact, and GDAL refused it with "not recognized as being in a supported
 * file format". Unwrapping here means the registry below sees the real format.
 *
 * Only single-member gzip is handled. A zipped bundle (shapefile) is a container, not
 * a wrapper, and stays classified as a zip for the ops that expect one.
 */
export function maybeGunzip(bytes: Buffer): { bytes: Buffer; inflatedFrom?: number } {
  if (bytes.length < 3 || bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 0x08) {
    return { bytes };
  }
  // The last four bytes of a gzip member hold the uncompressed size modulo 2^32,
  // which is enough to refuse an implausible expansion before allocating for it.
  const declared = bytes.length >= 4 ? bytes.readUInt32LE(bytes.length - 4) : 0;
  const limit = maxInflated();
  if (declared > limit) {
    throw new Error(
      `Refusing to inflate ${bytes.length} compressed bytes to ${declared} bytes ` +
        `(limit ${limit}). Raise HYDRO_MAX_INFLATED_BYTES if this file is genuinely that large.`
    );
  }
  const out = gunzipSync(bytes);
  if (out.length > limit) {
    throw new Error(`Inflated payload is ${out.length} bytes, over the ${limit} limit.`);
  }
  return { bytes: out, inflatedFrom: bytes.length };
}

export interface BinaryClass {
  kind: ArtifactKind;
  /** Canonical media type stored as the artifact dtype. */
  dtype: string;
  /** Human label for the summary/reply. */
  label: string;
  /** Suggested file extension (used by the host file bridge). */
  ext: string;
}

interface Rule {
  /** Match against the response content-type and any filename hint. */
  ct?: RegExp;
  /** Match against the first bytes (magic number), when content-type is generic. */
  magic?: (b: Buffer) => boolean;
  cls: BinaryClass;
}

const ascii = (b: Buffer, s: string, off = 0): boolean => b.toString("latin1", off, off + s.length) === s;

// Order matters: first match wins. Add a format = add a row.
const REGISTRY: Rule[] = [
  {
    ct: /tiff|geotiff|cog/,
    magic: (b) => ascii(b, "II*\0") || ascii(b, "MM\0*"), // little/big-endian TIFF
    cls: { kind: "raster", dtype: "image/tiff", label: "GeoTIFF", ext: "tif" },
  },
  {
    ct: /grib/,
    magic: (b) => ascii(b, "GRIB"),
    cls: { kind: "raster", dtype: "application/wmo-grib2", label: "GRIB2", ext: "grib2" },
  },
  {
    ct: /netcdf/,
    magic: (b) => ascii(b, "CDF") || ascii(b, "\x89HDF"), // classic NetCDF or HDF5-backed
    cls: { kind: "raster", dtype: "application/x-netcdf", label: "NetCDF", ext: "nc" },
  },
  {
    ct: /zarr/,
    cls: { kind: "raster", dtype: "application/zarr", label: "Zarr", ext: "zarr" },
  },
  {
    ct: /(geo\+json|geojson)/,
    cls: { kind: "vector", dtype: "application/geo+json", label: "GeoJSON", ext: "geojson" },
  },
  {
    ct: /(zip|shapefile|x-shapefile)/,
    magic: (b) => ascii(b, "PK\x03\x04"), // ZIP (shapefile bundles ship zipped)
    cls: { kind: "vector", dtype: "application/zip", label: "Zipped vector", ext: "zip" },
  },
  {
    ct: /csv/,
    cls: { kind: "table", dtype: "text/csv", label: "CSV", ext: "csv" },
  },
];

const FALLBACK: BinaryClass = { kind: "artifact", dtype: "application/octet-stream", label: "binary file", ext: "bin" };

/**
 * Classify retrieved bytes into an artifact kind + canonical dtype. Matches the HTTP
 * content-type first (plus an optional filename hint), then sniffs magic bytes when the
 * type is generic/absent. Never throws; unknown formats fall back to an opaque artifact.
 */
export function classifyBinary(contentType?: string | null, bytes?: Buffer, filenameHint?: string): BinaryClass {
  const hint = `${contentType ?? ""} ${filenameHint ?? ""}`.toLowerCase();
  for (const r of REGISTRY) if (r.ct && r.ct.test(hint)) return r.cls;
  if (bytes && bytes.length >= 4) for (const r of REGISTRY) if (r.magic && r.magic(bytes)) return r.cls;
  return FALLBACK;
}
