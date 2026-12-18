// Generates the small DEM fixtures for the geo spec suite. GDAL lives only in the
// hydromcp image, so this runs there and writes GeoTIFFs into geo-specs/data:
//   sh geo-specs/generate/run.sh        (from packages/mcp-server)
//
// Each DEM is built so the right answer is known by construction.
import gdal from "gdal-async";

const OUT = process.argv[2] ?? "/out";

/** A V-shaped valley: walls slope to the centre column, which slopes down to an outlet at the
 *  middle of the bottom edge. Every cell drains to that outlet. */
const valley = (w, h) => (x, y) => 100 + 3 * Math.abs(x - (w - 1) / 2) + (h - 1 - y);

function write(name, w, h, z, { epsg, origin, cell, nodata }) {
  const ds = gdal.open(`${OUT}/${name}`, "w", "GTiff", w, h, 1, gdal.GDT_Float32);
  ds.geoTransform = [origin[0], cell, 0, origin[1], 0, -cell];
  ds.srs = gdal.SpatialReference.fromEPSG(epsg);
  if (nodata !== undefined) ds.bands.get(1).noDataValue = nodata;
  const data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data[y * w + x] = z(x, y);
  ds.bands.get(1).pixels.write(0, 0, w, h, data);
  ds.flush();
  ds.close();
  console.log(`wrote ${name} (${w}x${h}, EPSG:${epsg})`);
}

const W = 21, H = 21;
// UTM zone 15N around Iowa City, 30 m cells: a projected CRS, as terrain and hydrology need.
const utm = { epsg: 26915, origin: [620000, 4615000], cell: 30 };
write("valley-utm.tif", W, H, valley(W, H), utm);

// The same valley with a closed 3x3 depression on the channel (rows 9-11, columns 9-11),
// 5 m below its surroundings: after fillSinks it is a flat, and water must still leave it.
const v = valley(W, H);
write("valley-pit-utm.tif", W, H, (x, y) => (x >= 9 && x <= 11 && y >= 9 && y <= 11 ? v(x, y) - 5 : v(x, y)), utm);

// The valley in geographic coordinates (degrees), for the ops that need a projected CRS.
write("valley-wgs84.tif", W, H, valley(W, H), { epsg: 4326, origin: [-91.6, 41.7], cell: 0.0003 });

// The valley with a 2-cell border of -9999 tagged as no-data, as a DEM cut from a larger tile
// has: an op that reads the border as elevations gives values in the thousands beside it.
write("valley-nodata-utm.tif", W, H, (x, y) => (x < 2 || y < 2 || x > W - 3 || y > H - 3 ? -9999 : v(x, y)), { ...utm, nodata: -9999 });

// The valley in a US-feet CRS (NAD83 / Iowa South (ftUS)), 100 ft cells, as county and state
// DEMs often come: an area worked out as if the cells were metres is 10.8 times too large.
write("valley-ftus.tif", W, H, valley(W, H), { epsg: 3418, origin: [1040000, 607000], cell: 100 });
