// Lon/lat to the projected CRSs a DEM is commonly asked for in, without a projection library:
// UTM (NAD83 and WGS 84 zones), CONUS Albers and Web Mercator. Used to size a 3DEP export in its
// output CRS (retrievers/threedep.ts), where a lon/lat box is first turned into the box it covers.
// The ellipsoid is GRS 80; WGS 84 differs from it by 0.1 mm in the semi-minor axis.

const A = 6378137;
const F = 1 / 298.257222101;
const E2 = F * (2 - F);
const E = Math.sqrt(E2);
const RAD = Math.PI / 180;

/** Transverse Mercator, Krüger's series to n³ (Karney 2011): well under a millimetre within a UTM zone. */
function transverseMercator(lon: number, lat: number, lon0: number, k0: number, falseE: number, falseN: number): [number, number] {
  const n = F / (2 - F);
  const a = (A / (1 + n)) * (1 + n ** 2 / 4 + n ** 4 / 64);
  const alpha = [n / 2 - (2 * n ** 2) / 3 + (5 * n ** 3) / 16, (13 * n ** 2) / 48 - (3 * n ** 3) / 5, (61 * n ** 3) / 240];
  const phi = lat * RAD, dl = (lon - lon0) * RAD;
  const c = (2 * Math.sqrt(n)) / (1 + n);
  const t = Math.sinh(Math.atanh(Math.sin(phi)) - c * Math.atanh(c * Math.sin(phi)));
  const xi = Math.atan2(t, Math.cos(dl));
  const eta = Math.atanh(Math.sin(dl) / Math.sqrt(1 + t * t));
  let x = eta, y = xi;
  alpha.forEach((al, i) => {
    const j = 2 * (i + 1);
    x += al * Math.cos(j * xi) * Math.sinh(j * eta);
    y += al * Math.sin(j * xi) * Math.cosh(j * eta);
  });
  return [falseE + k0 * a * x, falseN + k0 * a * y];
}

/** Albers equal-area conic on the ellipsoid (Snyder 1987, eq. 14-1 to 14-12). */
function albers(lon: number, lat: number, lon0: number, lat0: number, lat1: number, lat2: number): [number, number] {
  const q = (p: number) => {
    const s = Math.sin(p * RAD);
    return (1 - E2) * (s / (1 - E2 * s * s) - (1 / (2 * E)) * Math.log((1 - E * s) / (1 + E * s)));
  };
  const m = (p: number) => Math.cos(p * RAD) / Math.sqrt(1 - E2 * Math.sin(p * RAD) ** 2);
  const n = (m(lat1) ** 2 - m(lat2) ** 2) / (q(lat2) - q(lat1));
  const C = m(lat1) ** 2 + n * q(lat1);
  const rho0 = (A * Math.sqrt(C - n * q(lat0))) / n;
  const rho = (A * Math.sqrt(C - n * q(lat))) / n;
  const theta = n * (lon - lon0) * RAD;
  return [rho * Math.sin(theta), rho0 - rho * Math.cos(theta)];
}

/** Geographic wkids: a box in them needs no projecting. */
export const GEOGRAPHIC = new Set([4326, 4269, 4258, 4152]);

/** The projection for a wkid, or null for one this module doesn't know. */
export function projectionFor(wkid: number): ((lon: number, lat: number) => [number, number]) | null {
  // NAD83 / UTM zones 1N to 23N; WGS 84 / UTM zones 1 to 60, north and south.
  const utm = (zone: number, south: boolean) => (lon: number, lat: number) => transverseMercator(lon, lat, zone * 6 - 183, 0.9996, 500000, south ? 10_000_000 : 0);
  if (wkid >= 26901 && wkid <= 26923) return utm(wkid - 26900, false);
  if (wkid >= 32601 && wkid <= 32660) return utm(wkid - 32600, false);
  if (wkid >= 32701 && wkid <= 32760) return utm(wkid - 32700, true);
  // NAD83 / Conus Albers (and ESRI's USGS version of it); ESRI's USA Contiguous Albers.
  if (wkid === 5070 || wkid === 102039) return (lon, lat) => albers(lon, lat, -96, 23, 29.5, 45.5);
  if (wkid === 102003) return (lon, lat) => albers(lon, lat, -96, 37.5, 29.5, 45.5);
  // Web Mercator, on the sphere of radius A.
  if (wkid === 3857 || wkid === 102100 || wkid === 900913) return (lon, lat) => [A * lon * RAD, A * Math.log(Math.tan(Math.PI / 4 + (lat * RAD) / 2))];
  return null;
}

/** The box a lon/lat box covers in a projected CRS: its edges walked at 64 points each, since
 *  they bow. */
export function projectBox(bbox: [number, number, number, number], project: (lon: number, lat: number) => [number, number]): [number, number, number, number] {
  const [w, s, e, n] = bbox;
  const xs: number[] = [], ys: number[] = [];
  const STEPS = 64;
  for (let i = 0; i <= STEPS; i++) {
    const lon = w + ((e - w) * i) / STEPS, lat = s + ((n - s) * i) / STEPS;
    for (const [x, y] of [project(lon, s), project(lon, n), project(w, lat), project(e, lat)]) { xs.push(x); ys.push(y); }
  }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
