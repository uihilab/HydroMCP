// What a run tells the caller beyond its result (src/checks.mjs, src/ops/memory.mjs): whose fault
// a failure is, notes on output with no CRS or no values, and a raster too large refused before
// it is read.

import { test } from "node:test";
import assert from "node:assert/strict";
import { getOp } from "../src/ops/index.mjs";
import { gdal } from "../src/ops/rasterio.mjs";
import { classifyError, checkOutput } from "../src/checks.mjs";
import { cellLimit, checkCells } from "../src/ops/memory.mjs";
import { VALLEY, valleyBytes, demBytes } from "./fixtures.mjs";

const run = (id, params, inputs) => getOp(id)({ params, inputs });
const failure = async (promise) => {
  try { await promise; } catch (e) { return e; }
  assert.fail("it ran");
};

test("an op's own refusal is a refusal, passed as written", async () => {
  const e = await failure(run("raster.bandMath", { op: "clamp", operand: 5 }, { data: await valleyBytes() }));
  assert.equal(classifyError(e), "refusal");
  assert.equal(classifyError(await failure(run("raster.watershed", { pourPoint: { x: 99, y: 99 } }, { data: await valleyBytes() }))), "refusal");
});

test("a library's error is labelled: the input, a param, out of memory or time, a fault", async () => {
  // gdal-async, called from a line of ours (its error carries our line, not a `new Error`).
  const native = (() => { try { gdal.SpatialReference.fromUserInput("bogus"); } catch (e) { return e; } })();
  assert.equal(classifyError(native), "input");
  const opened = (() => { try { gdal.open("/no/such.tif"); } catch (e) { return e; } })();
  assert.equal(classifyError(opened), "input");
  // GDAL's command line (gdal/ops.mjs), in its words.
  assert.equal(classifyError(new Error("GDAL: Option '--resampling': invalid value 'bilinaer'")), "request");
  assert.equal(classifyError(new Error("GDAL: input.tif: TIFFReadDirectory: Corrupt data")), "input");
  // Param mistakes that were filed as the input (client tests, 2026-10-15): the reply said "not a
  // problem with the params" and sent a client to change a handle that was fine.
  for (const message of [
    "GDAL: rasterize: Must specify output resolution (--resolution) or size (--size) when writing rasterized features to a new dataset.",
    "GDAL: Value -9999 cannot be represented as data type Byte",
    "GDAL: Encountered value 18.173 with no specified mapping",
    "GDAL: Non numeric bound in subset specification.",
    "GDAL: Undefined function 'ST_Area' used.",
    "GDAL: In ExecuteSQL(): sqlite3_prepare_v2(): no such table: huc12",
  ]) assert.equal(classifyError(new Error(message)), "request", message);
  // Words that fit a param as well as the input: the params are checked first.
  for (const message of [
    "GDAL: Computed source window -62722 462769 1 1 falls completely outside source raster extent.",
    "GDAL: -te_srs ignored since coordinate transformation failed.",
    "GDAL: it stopped (exit 1) without saying why",
  ]) assert.equal(classifyError(new Error(message)), "either", message);
  // A pour point with its lon and lat swapped on a projected DEM, in gdal-async's words.
  const swapped = new Error("Error transforming point");
  swapped.stack = "Error: Error transforming point\n    at transformPoint (/app/node_modules/gdal-async/lib/gdal.js:1:1)";
  assert.equal(classifyError(swapped), "either");
  assert.equal(classifyError(new Error("GDAL ran out of memory (the system stopped it)")), "resources");
  assert.equal(classifyError(new Error("GDAL did not finish within 110 s")), "resources");
  // JavaScript's own: a fault, an allocation too large, text that isn't JSON.
  assert.equal(classifyError(new TypeError("Cannot read properties of undefined (reading 'x')")), "fault");
  assert.equal(classifyError(new RangeError("Array buffer allocation failed")), "resources");
  assert.equal(classifyError(new SyntaxError("Unexpected token N in JSON at position 0")), "input");
  assert.equal(classifyError("a thrown string"), "fault");
});

test("output notes: no CRS, and every cell no-data, once", async () => {
  // bandMath on a DEM with no CRS: the note says what can't be done with it.
  const bare = await run("raster.bandMath", { op: "*", operand: 2 }, { data: await demBytes(VALLEY.width, VALLEY.height, VALLEY.z, { epsg: null }) });
  checkOutput(bare);
  assert.match(bare.summary.note, /This raster has no CRS, so it can't be placed on the ground/);
  const placed = await run("raster.bandMath", { op: "*", operand: 2 }, { data: await valleyBytes() });
  checkOutput(placed);
  assert.equal(placed.summary.note, undefined);
  // An op that said so already gets no second note; a result that didn't gets one.
  const masked = await run("raster.mask", { min: 1e6 }, { data: await valleyBytes() });
  checkOutput(masked);
  assert.equal(masked.summary.note.match(/no-data/g).length, 1);
  const empty = { descriptor: { kind: "raster", crs: "EPSG:4326" }, summary: { stats: { cells: 4, noData: 4 } } };
  checkOutput(empty);
  assert.match(empty.summary.note, /^Every cell of the result is no-data: check that the area/);
  // A vector or table result has no stats, and nothing to say.
  const layer = { descriptor: { kind: "vector" }, summary: { features: 0 } };
  checkOutput(layer);
  assert.equal(layer.summary.note, undefined);
});

test("the cells an op takes follow the memory: 8 GB takes the Iowa River at 30 m (46 M cells) to fillSinks", () => {
  const GB = 2 ** 30;
  assert.ok(cellLimit("fill", 8 * GB, 2.2 * GB) > 46e6);
  assert.ok(cellLimit("fill", 3 * GB, 1.7 * GB) < 46e6);
  // Heavier ops take fewer cells.
  assert.ok(cellLimit("fill", 8 * GB, 4 * GB) < cellLimit("flow", 8 * GB, 4 * GB));
  assert.ok(cellLimit("flow", 8 * GB, 4 * GB) < cellLimit("grid", 8 * GB, 4 * GB));
});

test("a raster too large for the memory is refused before it is read, saying what to do", async () => {
  process.env.HYDRO_GEO_MEMORY_BYTES = "10000"; // fillSinks takes 104 cells, a grid op 312
  try {
    const data = await valleyBytes(); // 256 cells
    const e = await failure(run("raster.fillSinks", {}, { data }));
    assert.match(e.message, /^This raster has 256 cells \(16 x 16\), and with the memory this service has \(0\.0 GB\) this op takes up to 104\. Make the cells larger with gdal\.raster\.resize \(each side at least 1\.6 times as long\)/);
    assert.match(e.message, /HYDRO_MEMORY_LIMIT/);
    assert.equal(classifyError(e), "refusal");
    assert.ok((await run("raster.slope", {}, { data })).bytes);
    assert.throws(() => checkCells(16, 20, "grid"), /320 cells/);
  } finally {
    delete process.env.HYDRO_GEO_MEMORY_BYTES;
  }
});
