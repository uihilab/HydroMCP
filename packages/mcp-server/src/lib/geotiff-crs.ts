// The CRS of a GeoTIFF, from its GeoKey directory (TIFF tag 34735), so a retrieved raster's
// descriptor says it. Without it, run_geo_op could not tell that a lon/lat bbox was being given to
// a projected DEM (client tests, geo-raster 43, 2026-10-15). Classic TIFF and BigTIFF; a CRS
// GeoTIFF defines itself (user-defined, 32767) gives none, as does anything that isn't a TIFF.

const GEO_KEY_DIRECTORY = 34735;
const PROJECTED = 3072; // ProjectedCSTypeGeoKey
const GEOGRAPHIC = 2048; // GeographicTypeGeoKey

/** "EPSG:<code>" for a GeoTIFF whose CRS is an EPSG code, else undefined. */
export function geotiffCrs(b: Uint8Array): string | undefined {
  try {
    const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
    const le = buf.toString("ascii", 0, 2) === "II";
    if (!le && buf.toString("ascii", 0, 2) !== "MM") return undefined;
    const u16 = (o: number) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
    const u32 = (o: number) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
    const u64 = (o: number) => Number(le ? buf.readBigUInt64LE(o) : buf.readBigUInt64BE(o));
    const version = u16(2);
    const big = version === 43;
    if (version !== 42 && !big) return undefined;
    const ifd = big ? u64(8) : u32(4);
    const count = big ? u64(ifd) : u16(ifd);
    const size = big ? 20 : 12;
    for (let i = 0; i < count; i++) {
      const e = ifd + (big ? 8 : 2) + i * size;
      if (u16(e) !== GEO_KEY_DIRECTORY) continue;
      const n = big ? u64(e + 4) : u32(e + 4);
      // SHORTs: inline when they fit in the value field (4 bytes, or 8 in BigTIFF).
      const at = n * 2 <= (big ? 8 : 4) ? e + (big ? 12 : 8) : big ? u64(e + 12) : u32(e + 8);
      const keys = u16(at + 6);
      const codes: Record<number, number> = {};
      for (let k = 0; k < keys; k++) {
        const key = at + 8 + k * 8;
        if (u16(key + 2) === 0) codes[u16(key)] = u16(key + 6); // the value is in the entry
      }
      const code = codes[PROJECTED] && codes[PROJECTED] !== 32767 ? codes[PROJECTED] : codes[GEOGRAPHIC] && codes[GEOGRAPHIC] !== 32767 ? codes[GEOGRAPHIC] : undefined;
      return code ? `EPSG:${code}` : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
