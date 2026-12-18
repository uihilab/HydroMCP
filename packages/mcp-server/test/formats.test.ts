// Binary format classification (formats.ts): content-type match, magic-byte fallback,
// and the artifact-kind routing that lands gridded returns where transform tools find them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { classifyBinary, maybeGunzip } from "../src/retrievers/formats.ts";

test("classifies by content-type", () => {
  assert.equal(classifyBinary("image/tiff").kind, "raster");
  assert.equal(classifyBinary("application/x-grib2").kind, "raster");
  assert.equal(classifyBinary("application/x-netcdf").dtype, "application/x-netcdf");
  assert.equal(classifyBinary("application/geo+json").kind, "vector");
  assert.equal(classifyBinary("application/zip; shapefile").kind, "vector");
  assert.equal(classifyBinary("text/csv").kind, "table");
});

test("falls back to magic bytes when content-type is generic", () => {
  const tiffLE = Buffer.from([0x49, 0x49, 0x2a, 0x00, 1, 2, 3, 4]); // "II*\0"
  assert.equal(classifyBinary("application/octet-stream", tiffLE).label, "GeoTIFF");

  const grib = Buffer.from("GRIB....", "latin1");
  assert.equal(classifyBinary(null, grib).dtype, "application/wmo-grib2");

  const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]); // "PK\x03\x04"
  assert.equal(classifyBinary(undefined, zip).kind, "vector");

  const netcdf = Buffer.from("CDF\x01", "latin1");
  assert.equal(classifyBinary("application/octet-stream", netcdf).kind, "raster");
});

test("unknown bytes fall back to an opaque artifact (never throws)", () => {
  const junk = Buffer.from([0x00, 0x01, 0x02, 0x03]);
  const c = classifyBinary("application/octet-stream", junk);
  assert.equal(c.kind, "artifact");
  assert.equal(c.dtype, "application/octet-stream");
});

test("content-type wins over magic bytes", () => {
  // GeoJSON content-type even if the (irrelevant) bytes look like something else.
  assert.equal(classifyBinary("application/geo+json", Buffer.from("GRIB")).kind, "vector");
});

test("a gzipped GeoTIFF is inflated, then classified as a raster", () => {
  // CHIRPS serves every daily and monthly grid as .tif.gz over a generic
  // content-type. Before inflation the gzip magic bytes matched no rule and the
  // file was stored as an opaque artifact that GDAL refused to open.
  const tiff = Buffer.concat([Buffer.from("II*\0", "latin1"), Buffer.alloc(64, 7)]);
  const gz = gzipSync(tiff);

  assert.equal(classifyBinary("application/octet-stream", gz).kind, "artifact", "still opaque while wrapped");

  const { bytes, inflatedFrom } = maybeGunzip(gz);
  assert.deepEqual(bytes, tiff);
  assert.equal(inflatedFrom, gz.length);
  assert.equal(classifyBinary("application/octet-stream", bytes).dtype, "image/tiff");
});

test("maybeGunzip leaves anything that is not gzip alone", () => {
  const plain = Buffer.from("II*\0plain tiff", "latin1");
  const { bytes, inflatedFrom } = maybeGunzip(plain);
  assert.equal(bytes, plain);
  assert.equal(inflatedFrom, undefined);

  const zip = Buffer.from("PK\x03\x04rest", "latin1");
  assert.equal(maybeGunzip(zip).bytes, zip, "a zip is a container, not a wrapper");
});

test("maybeGunzip refuses an expansion past the configured ceiling", () => {
  // 2 MiB of zeros compresses to a couple of kilobytes: the shape of a decompression
  // bomb, and why the gzip trailer's declared size is checked before allocating for it.
  const bomb = gzipSync(Buffer.alloc(2 * 1024 * 1024, 0));
  assert.ok(bomb.length < 64 * 1024, "the compressed form really is tiny");

  process.env.HYDRO_MAX_INFLATED_BYTES = "1024";
  try {
    assert.throws(() => maybeGunzip(bomb), /Refusing to inflate/);
  } finally {
    delete process.env.HYDRO_MAX_INFLATED_BYTES;
  }
  assert.equal(maybeGunzip(bomb).bytes.length, 2 * 1024 * 1024, "and passes under the default");
});
