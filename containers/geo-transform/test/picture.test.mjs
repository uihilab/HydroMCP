// Pictures of a grid, and telling the gridded formats apart: the two things SciWrid-Toolkit did
// until it was removed on 2026-10-09. The pictures were compared with its own in
// every pixel before it went; here they are held to the colours a ramp gives at known places.
// raster.render through the op is in raster.test.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, rm } from "node:fs/promises";
import { gdal, tmp } from "../src/ops/rasterio.mjs";
import { drawPng, thumbnail, RAMPS } from "../src/ops/picture.mjs";
import { cfFormat, griddedFormat } from "../src/ops/gridded.mjs";
import { fixtureBytes } from "./grid-fixtures.mjs";
import { v21Bytes, UTM } from "./fixtures.mjs";

/** A PNG's size, bands and pixels as [r, g, b, a]. */
async function pixels(png) {
  const path = tmp(".png");
  await writeFile(path, png);
  try {
    const ds = gdal.open(path);
    const { x: width, y: height } = ds.rasterSize, bands = ds.bands.count();
    const b = [1, 2, 3, 4].map((i) => ds.bands.get(i).pixels.read(0, 0, width, height));
    ds.close();
    return { width, height, bands, at: (i) => [b[0][i], b[1][i], b[2][i], b[3][i]] };
  } finally {
    await rm(path, { force: true });
  }
}

test("a value's colour is its place on the ramp: the ends, the stops, and half way between two", async () => {
  // 0 to 16 over a range of 0 to 16: the nine stops are at the even values.
  const data = Float32Array.from({ length: 17 }, (_, i) => i);
  for (const [name, stops] of Object.entries(RAMPS)) {
    if (stops.length !== 9) continue;
    const p = await pixels(await drawPng(data, 17, 1, { ramp: name, vmin: 0, vmax: 16 }));
    assert.deepEqual([p.width, p.height, p.bands], [17, 1, 4]);
    for (let k = 0; k < 9; k++) assert.deepEqual(p.at(2 * k), [...stops[k], 255], `${name}, stop ${k}`);
    // An odd value is half way between its two stops, each channel rounded.
    for (let k = 0; k < 8; k++) {
      assert.deepEqual(p.at(2 * k + 1), [...stops[k].map((c, ch) => Math.round((c + stops[k + 1][ch]) / 2)), 255], `${name}, between stops ${k} and ${k + 1}`);
    }
  }
  // The colours themselves: viridis from dark purple to yellow, RdBu's middle near white.
  assert.deepEqual([RAMPS.viridis[0], RAMPS.viridis[8], RAMPS.RdBu[4]], [[68, 1, 84], [253, 231, 37], [247, 247, 247]]);
  const grey = await pixels(await drawPng(Float32Array.from([0, 25, 50, 75, 100]), 5, 1, { ramp: "grayscale" }));
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => grey.at(i)[0]), [0, 64, 128, 191, 255]);
});

test("a value past the range takes the end's colour, a cell with no value is transparent, and the default is viridis over the grid's own values", async () => {
  const data = Float32Array.from([0, 25, NaN, 75, 100]);
  const clamped = await pixels(await drawPng(data, 5, 1, { ramp: "grayscale", vmin: 25, vmax: 75 }));
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => clamped.at(i)), [[0, 0, 0, 255], [0, 0, 0, 255], [0, 0, 0, 0], [255, 255, 255, 255], [255, 255, 255, 255]]);
  const plain = await pixels(await drawPng(data, 5, 1));
  assert.deepEqual([plain.at(0), plain.at(2), plain.at(4)], [[...RAMPS.viridis[0], 255], [0, 0, 0, 0], [...RAMPS.viridis[8], 255]]);
  // One end given: the other is the grid's own.
  const half = await pixels(await drawPng(data, 5, 1, { ramp: "grayscale", vmax: 50 }));
  assert.deepEqual([half.at(0)[0], half.at(1)[0], half.at(3)[0]], [0, 128, 255]);
  // No value at all: a picture of the grid's size with nothing drawn.
  const none = await pixels(await drawPng(new Float32Array(6).fill(NaN), 3, 2));
  assert.deepEqual([none.width, none.height, ...[0, 1, 2, 3, 4, 5].map((i) => none.at(i)[3])], [3, 2, 0, 0, 0, 0, 0, 0]);
});

test("a grid of one value is drawn in the ramp's middle colour, not left empty", async () => {
  // A mask of all 1s, with its one value given as both ends of the range, as raster.render gives
  // it: SciWrid drew nothing (0 divided by 0).
  for (const range of [{ vmin: 1, vmax: 1 }, {}]) {
    const p = await pixels(await drawPng(Float32Array.from([1, 1, NaN, 1]), 2, 2, { ramp: "viridis", ...range }));
    assert.deepEqual([p.at(0), p.at(1), p.at(2), p.at(3)], [[...RAMPS.viridis[4], 255], [...RAMPS.viridis[4], 255], [0, 0, 0, 0], [...RAMPS.viridis[4], 255]]);
  }
});

test("a thumbnail is a 12 by 12 PNG of the grid's box averages, as a data URL", async () => {
  // 24 by 24 with the value its column: each pixel is the mean of two columns.
  const data = Float32Array.from({ length: 576 }, (_, i) => i % 24);
  const url = await thumbnail(data, 24, 24, 12);
  assert.match(url, /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/);
  const p = await pixels(Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
  assert.deepEqual([p.width, p.height], [12, 12]);
  // The first column is the lowest (viridis' first colour), the last the highest.
  assert.deepEqual([p.at(0), p.at(11), p.at(143)], [[...RAMPS.viridis[0], 255], [...RAMPS.viridis[8], 255], [...RAMPS.viridis[8], 255]]);
});

test("a gridded file is told by what it begins with, and anything else is none", async () => {
  for (const [name, format] of [
    ["storm.nc", "netcdf4"], ["storm-classic.nc", "netcdf3"], ["storm.zarr.zip", "zarr"], ["storm.grib2", "grib2"], ["lambert.grib2", "grib2"],
    ["clocks.zarr.zip", "zarr"], ["rotated.nc", "netcdf4"], ["stations.nc", "netcdf4"],
  ]) {
    assert.equal(await griddedFormat(await fixtureBytes(name)), format, name);
  }
  // A GeoTIFF, GeoJSON text, nothing, and a zip that is no Zarr store (a zipped shapefile begins the same).
  assert.equal(await griddedFormat(await v21Bytes(UTM)), null, "a GeoTIFF");
  assert.equal(cfFormat(Buffer.from('{"type":"FeatureCollection","features":[]}')), null);
  assert.equal(cfFormat(Buffer.alloc(0)), null);
  const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(26), Buffer.from("basins.shp"), Buffer.alloc(40)]);
  assert.equal(cfFormat(zip), null);
  assert.equal(cfFormat(Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(26), Buffer.from("precip/.zarray"), Buffer.alloc(40)])), "zarr");
  // NetCDF classic's two versions; an HDF5 file whose signature follows a user block of 512 bytes.
  assert.equal(cfFormat(Buffer.concat([Buffer.from("CDF\x01", "latin1"), Buffer.alloc(32)])), "netcdf3");
  assert.equal(cfFormat(Buffer.concat([Buffer.from("CDF\x02", "latin1"), Buffer.alloc(32)])), "netcdf3");
  const hdf5 = Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(cfFormat(Buffer.concat([Buffer.alloc(512), hdf5, Buffer.alloc(32)])), "netcdf4");
  assert.equal(cfFormat(Buffer.concat([Buffer.alloc(100), hdf5, Buffer.alloc(32)])), null, "not where a user block ends");
  // A typed array that is not a Buffer is read the same.
  assert.equal(cfFormat(new Uint8Array(await fixtureBytes("storm.nc"))), "netcdf4");
});
