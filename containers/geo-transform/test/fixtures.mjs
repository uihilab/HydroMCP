// Synthetic inputs for the op tests, built in memory so no binary fixtures are
// committed. Everything here mirrors what the host writes to the blob volume:
// GeoTIFF bytes for rasters, UTF-8 JSON for vectors and tables.

import { readFile, rm } from "node:fs/promises";
import { gdal, tmp, decodeDem } from "../src/ops/rasterio.mjs";

/** Origin and cell size of every test DEM: 0.01° cells, top-left at (-92, 42). */
export const GT = [-92, 0.01, 0, 42, 0, -0.01];

/**
 * Encode a GeoTIFF where cell (x, y) of band 1 = z(x, y): Float32 in EPSG:4326 on GT unless
 * `opts` says otherwise. `nodata` tags that value as missing; `epsg: null` leaves the CRS out;
 * further bands (`bands`) hold band 1's values plus 1000 each.
 */
export async function demBytes(width, height, z, { gt = GT, epsg = 4326, nodata, type = gdal.GDT_Float32, bands = 1 } = {}) {
  const path = tmp(".tif");
  try {
    const ds = gdal.open(path, "w", "GTiff", width, height, bands, type);
    ds.geoTransform = gt;
    if (epsg) ds.srs = gdal.SpatialReference.fromEPSG(epsg);
    const data = new Float32Array(width * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data[y * width + x] = z(x, y);
    for (let b = 1; b <= bands; b++) {
      if (nodata !== undefined) ds.bands.get(b).noDataValue = nodata;
      ds.bands.get(b).pixels.write(0, 0, width, height, b === 1 ? data : data.map((v) => v + 1000 * (b - 1)));
    }
    ds.close();
    return await readFile(path);
  } finally {
    await rm(path, { force: true });
  }
}

/**
 * The spec suite's valley (packages/mcp-server/geo-specs): 21x21 cells, walls sloping 3 m per
 * cell to the centre column, which falls 1 m per row to the outlet at the bottom. On 30 m UTM
 * cells its wall slope is atan(sqrt((3/30)^2 + (1/30)^2)) = 6.0173 degrees.
 */
export const V21 = { width: 21, height: 21, z: (x, y) => 100 + 3 * Math.abs(x - 10) + (20 - y) };
export const UTM = { epsg: 26915, gt: [620000, 30, 0, 4615000, 0, -30] };
export const LONLAT = { epsg: 4326, gt: [-91.6, 0.0003, 0, 41.7, 0, -0.0003] };
export const v21Bytes = (opts) => demBytes(V21.width, V21.height, V21.z, opts);

/**
 * A 16×16 V-shaped valley along column 8 that slopes down toward row 15, so
 * every cell drains to the single lowest cell (8, 15). That makes D8 results
 * exact: accumulation at the outlet is 256 and its watershed is the whole grid.
 */
export const VALLEY = { width: 16, height: 16, z: (x, y) => 100 + 3 * Math.abs(x - 8) + (15 - y) };
export const OUTLET = { x: 8, y: 15 };

export const valleyBytes = () => demBytes(VALLEY.width, VALLEY.height, VALLEY.z);

/** Decode an op's GeoTIFF output back to { dem, width, height, geoTransform, crs }. */
export const grid = (bytes) => decodeDem(bytes);

export const json = (value) => Buffer.from(JSON.stringify(value), "utf8");
export const parse = (bytes) => JSON.parse(Buffer.from(bytes).toString("utf8"));

export const square = (x0, y0, x1, y1, properties = {}) => ({
  type: "Feature",
  properties,
  geometry: { type: "Polygon", coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]] },
});

export const point = (x, y, properties = {}) => ({ type: "Feature", properties, geometry: { type: "Point", coordinates: [x, y] } });

export const fc = (...features) => ({ type: "FeatureCollection", features });
