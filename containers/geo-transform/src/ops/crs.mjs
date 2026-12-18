// CRS handling shared by the raster and vector ops: reading a CRS from the forms it arrives in,
// transforming points between two, and carrying a vector's CRS in its GeoJSON. GDAL does the
// work, so any EPSG code resolves, not a short list of registered ones.
//
// A GeoJSON is lon/lat unless it says otherwise (RFC 7946). The ops that produce other
// coordinates (raster.vectorize on a projected DEM, vector.reproject) say so in a `crs` member,
// the form GDAL itself writes and reads, so a polygon traced from a UTM DEM is still known to be
// UTM when it comes back as a cutline or goes to vector.buffer.

import { gdal } from "./rasterio.mjs";

export const LONLAT = "EPSG:4326";

/** "EPSG:26915" from the forms a CRS arrives in: that, a bare code, or a GeoJSON crs name
 *  (urn:ogc:def:crs:EPSG::26915, urn:ogc:def:crs:OGC:1.3:CRS84). Anything else (a PROJ string,
 *  WKT, a name GDAL knows such as WGS84) is returned as given. */
export function normalizeCrs(text) {
  const s = String(text).trim();
  if (/^\d+$/.test(s)) return `EPSG:${s}`;
  const urn = /^urn:ogc:def:crs:EPSG:[^:]*:(\d+)$/i.exec(s);
  if (urn) return `EPSG:${urn[1]}`;
  if (/^urn:ogc:def:crs:OGC:[^:]*:CRS84$/i.test(s)) return LONLAT;
  return /^epsg:\d+$/i.test(s) ? s.toUpperCase() : s;
}

/** The CRS a caller or a file names, or a refusal that says what a CRS looks like. */
export function parseCrs(text) {
  try {
    return gdal.SpatialReference.fromUserInput(normalizeCrs(text));
  } catch {
    throw new Error(`unknown CRS '${text}'. Use an EPSG code such as 'EPSG:4326' (lon/lat) or 'EPSG:5070', or a PROJ string.`);
  }
}

/** "EPSG:26915" for a CRS that has an EPSG code, else null. */
export function crsName(srs) {
  try {
    const code = srs.getAuthorityCode(null);
    if (!code) return null;
    const authority = srs.getAuthorityName(null);
    // OGC:CRS84 is lon/lat; another authority's code is not an EPSG code (CRS84 came out as
    // "EPSG:CRS84", which the next op refused).
    if (authority === "OGC" && code === "CRS84") return LONLAT;
    return authority === "EPSG" ? `EPSG:${code}` : null;
  } catch {
    return null;
  }
}

/** The same CRS with x east and y north. gdal-async has no axis-order switch, and the EPSG
 *  definition of a geographic CRS puts latitude first; rebuilt from its PROJ string it doesn't. */
const xy = (srs) => gdal.SpatialReference.fromProj4(srs.toProj4());

/** (x, y) in `from` to [x, y] in `to`; x is longitude or easting in both. */
export function transformer(from, to) {
  const t = new gdal.CoordinateTransformation(xy(from), xy(to));
  return (x, y) => {
    const p = t.transformPoint(x, y);
    return [p.x, p.y];
  };
}

/** The CRS a GeoJSON's coordinates are in: its `crs` member, else lon/lat. */
export function geojsonCrs(gj) {
  const name = gj?.crs?.properties?.name;
  return typeof name === "string" && name ? normalizeCrs(name) : LONLAT;
}

/** Record `crs` on a GeoJSON: a `crs` member for anything but lon/lat, none for lon/lat. */
export function setGeojsonCrs(gj, crs) {
  const name = normalizeCrs(crs ?? LONLAT);
  if (name === LONLAT) delete gj.crs;
  else {
    const epsg = /^EPSG:(\d+)$/.exec(name);
    gj.crs = { type: "name", properties: { name: epsg ? `urn:ogc:def:crs:EPSG::${epsg[1]}` : name } };
  }
  return gj;
}
