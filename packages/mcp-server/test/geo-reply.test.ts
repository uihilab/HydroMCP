// The line of a run_geo_op reply that says what the result holds: the function
// called with summaries as the service returns them. The same line is checked in real replies by
// the geo spec suite (geo-specs/), which needs the service.

import { test } from "node:test";
import assert from "node:assert/strict";
import { describeResult, failureText } from "../src/geo/remote.ts";

test("a failed op: its own refusal as written; a library's words with whose fault it is and what to do", () => {
  assert.equal(failureText("raster.bandMath", { message: "bandMath can't divide by 0", kind: "refusal" }), "raster.bandMath: bandMath can't divide by 0");
  assert.equal(failureText("raster.slope", { message: "no kind from an older service" }), "raster.slope: no kind from an older service");
  const input = failureText("raster.zonalStats", { message: "TIFFReadDirectory: Corrupt data", kind: "input" });
  assert.match(input, /^raster\.zonalStats failed \(the input\): TIFFReadDirectory: Corrupt data\nWhat to do: .*describe_geo_op\("raster\.zonalStats"\).*If its words name a param or a value you sent, change that instead\.$/);
  // The input's advice no longer says the params are fine: a param mistake GDAL words as the
  // data's sent a client to change a handle that was fine.
  assert.doesNotMatch(input, /not a problem with the params/);
  const either = failureText("gdal.raster.clip", { message: "GDAL: Computed source window falls completely outside source raster extent.", kind: "either" });
  assert.match(either, /failed \(a param or the input\).*\nWhat to do: .*Check the params first.*bbox and bbox-crs/);
  assert.match(failureText("gdal.raster.reproject", { message: "GDAL: Option '--resampling': invalid value", kind: "request" }), /failed \(a param refused\).*\nWhat to do: A param value was refused/);
  assert.match(failureText("gdal.raster.proximity", { message: "GDAL ran out of memory (the system stopped it)", kind: "resources" }), /\(out of memory or time\).*\nWhat to do: .*gdal\.raster\.resize/);
  assert.match(failureText("vector.buffer", { message: "Cannot read properties of undefined", kind: "fault" }), /\(a service fault\).*\nWhat to do: .*running it again unchanged gives the same/);
});

test("a raster: the range and mean of its values, its units, and its no-data count", () => {
  const stats = { min: 0.954841, max: 6.017297, mean: 5.549312, cells: 441, noData: 0 };
  assert.equal(describeResult("raster", { stats }, "EPSG:26915", "degrees"), "Values 0.954841 to 6.0173 (degrees), mean 5.54931; 441 cells, none no-data.");
  assert.equal(describeResult("raster", { stats: { ...stats, noData: 216 } }, "EPSG:26915"), "Values 0.954841 to 6.0173, mean 5.54931; 441 cells, 216 no-data.");
});

test("a raster with no values has no range to give: the op's own note says it is empty", () => {
  assert.equal(describeResult("raster", { stats: { min: null, max: null, mean: null, cells: 16, noData: 16 } }, null), null);
  assert.equal(describeResult("raster", {}, null), null);
  assert.equal(describeResult("raster", null, null), null);
});

test("a decoded grid, which carries a histogram, gives the range from its outer edges and its own units", () => {
  const summary = { variable: "APCP", units: "kg/m^2", histogram: { bins: [3, 1], edges: [0, 12.5, 25] } };
  assert.equal(describeResult("raster", summary, "EPSG:4326"), "Values 0 to 25 (kg/m^2).");
});

test("a picture of a raster: its size, what its colors span, and the size it is shown at", () => {
  const stats = { min: 100, max: 150, mean: 128, cells: 441, noData: 0 };
  assert.equal(describeResult("artifact", { width: 21, height: 21, ramp: "viridis", stats }, null), "A 21x21 picture; its colors (viridis) run from 100 to 150. Shown below.");
  assert.equal(describeResult("artifact", { width: 21, height: 21, ramp: "RdBu", vmin: 0, vmax: 200, stats }, null), "A 21x21 picture; its colors (RdBu) run from 0 to 200. Shown below.");
  assert.equal(
    describeResult("artifact", { width: 4000, height: 2000, ramp: "viridis", stats, shown: [1024, 512] }, null),
    "A 4000x2000 picture; its colors (viridis) run from 100 to 150. Shown below at 1024x512, each pixel the mean of the cells it covers."
  );
});

test("a vector layer: its features, extent and properties, in degrees or in its CRS's units", () => {
  const lonLat = { features: 2, geometryTypes: ["Point"], bbox: [-91.6, 41.6, -91.5, 41.7], properties: ["name", "v"] };
  assert.equal(describeResult("vector", lonLat, "EPSG:4326"), "2 feature(s) (Point); extent lon -91.6 to -91.5, lat 41.6 to 41.7; properties: name, v.");
  const utm = { features: 1, geometryTypes: ["Polygon"], bbox: [620000, 4614670, 620630, 4615000], properties: [] };
  assert.equal(describeResult("vector", utm, "EPSG:26915"), "1 feature(s) (Polygon); extent x 620000 to 620630, y 4614670 to 4615000 (EPSG:26915); no properties.");
  assert.equal(describeResult("vector", { features: 0, geometryTypes: [], bbox: null, properties: [] }, "EPSG:4326"), null);
});

test("a table: its rows and columns", () => {
  assert.equal(describeResult("table", { rows: 3, columns: ["time", "discharge"] }, null), "3 row(s); columns: time, discharge.");
  const many = Array.from({ length: 45 }, (_, i) => `c${i}`);
  assert.match(describeResult("table", { rows: 1, columns: many }, null)!, /c39, and 5 more\.$/);
});
