// The gridded-file fixtures hold what test/grid-fixtures.mjs says they hold. GDAL
// reads them here, a reader that is neither the library that wrote them nor the one the
// gridded-file ops decode with. GDAL in this image has no Zarr driver, so the Zarr file is
// checked only for being a Zarr store with the expected arrays.

import test from "node:test";
import assert from "node:assert/strict";
import { gdal } from "../src/ops/rasterio.mjs";
import { STORM, stormPath, stormBytes } from "./grid-fixtures.mjs";

const VARS = { precip: STORM.precip, temp: STORM.temp };

/** Assert a band holds `value(row, col)`, with the missing cell as the band's no-data value. */
function assertBand(band, value, label) {
  const data = band.pixels.read(0, 0, STORM.cols, STORM.rows);
  for (let row = 0; row < STORM.rows; row++) {
    for (let col = 0; col < STORM.cols; col++) {
      const want = value(row, col), got = data[row * STORM.cols + col];
      if (Number.isNaN(want)) assert.equal(got, band.noDataValue, `${label} (${row},${col}) is no-data`);
      else assert.ok(Math.abs(got - want) < 0.005, `${label} (${row},${col}): ${got}, expected ${want}`);
    }
  }
}

function assertGrid(ds, label) {
  assert.deepEqual([ds.rasterSize.x, ds.rasterSize.y], [STORM.cols, STORM.rows], `${label} size`);
  const want = [STORM.bbox[0], STORM.cell, 0, STORM.bbox[3], 0, -STORM.cell];
  ds.geoTransform.forEach((v, i) => assert.ok(Math.abs(v - want[i]) < 1e-9, `${label} geotransform[${i}] = ${v}`));
}

for (const format of ["netcdf4", "netcdf3"]) {
  test(`${format} fixture: GDAL reads the storm's values, north up, on the storm's grid`, () => {
    for (const [name, value] of Object.entries(VARS)) {
      const ds = gdal.open(`NETCDF:"${stormPath(format)}":${name}`);
      assertGrid(ds, `${format} ${name}`);
      assert.equal(ds.bands.count(), STORM.nt);
      for (let t = 0; t < STORM.nt; t++) assertBand(ds.bands.get(t + 1), (row, col) => value(t, row, col), `${format} ${name} step ${t}`);
      // Hours since 2024-06-01, one band per step.
      assert.equal(ds.getMetadata().NETCDF_DIM_time_VALUES, "{0,1,2}");
      ds.close();
    }
  });
}

test("grib2 fixture: GDAL reads six messages, three valid times per variable, with the storm's values", () => {
  // GDAL converts kelvin to Celsius unless told to leave a GRIB's units alone.
  gdal.config.set("GRIB_NORMALIZE_UNITS", "NO");
  const ds = gdal.open(stormPath("grib2"));
  assertGrid(ds, "grib2");
  assert.equal(ds.bands.count(), 2 * STORM.nt);
  const seen = { precip: [], temp: [] };
  ds.bands.forEach((band) => {
    const md = band.getMetadata();
    const name = /precip/i.test(md.GRIB_COMMENT) ? "precip" : /temperature/i.test(md.GRIB_COMMENT) ? "temp" : null;
    assert.ok(name, `band ${band.id} is precipitation or temperature: ${md.GRIB_COMMENT}`);
    const t = STORM.times.indexOf(new Date(Number(md.GRIB_VALID_TIME) * 1000).toISOString().replace(".000Z", "Z"));
    assert.ok(t >= 0, `band ${band.id} valid time ${md.GRIB_VALID_TIME}`);
    assertBand(band, (row, col) => VARS[name](t, row, col), `grib2 ${name} step ${t}`);
    seen[name].push(t);
  });
  assert.deepEqual(seen, { precip: [0, 1, 2], temp: [0, 1, 2] });
  ds.close();
});

test("zarr fixture: a zip holding consolidated metadata and the storm's five arrays", async () => {
  const text = (await stormBytes("zarr")).toString("latin1");
  assert.ok(text.startsWith("PK"), "a zip");
  for (const entry of [".zmetadata", "precip/.zarray", "temp/.zarray", "time/.zarray", "lat/.zarray", "lon/.zarray", "precip/0.0.0", "precip/2.0.0"]) {
    assert.ok(text.includes(entry), `has ${entry}`);
  }
});
