// What a table op is given, read as rows: the conversion called with the data
// directly. The same layouts go through run_geo_op by handle in the geo spec suite
// (geo-specs/specs/table.ts), which needs the service.

import { test } from "node:test";
import assert from "node:assert/strict";
import { tableInput } from "../src/geo/table-input.ts";

const series = { handle: "ws://s/artifact-0001", kind: "timeseries" as const, standard_name: "discharge" };
const table = { handle: "ws://s/artifact-0002", kind: "table" as const };

test("rows of records are a table as they are", () => {
  const rows = [{ site: "A", q: 10 }, { site: "B", q: 30 }];
  assert.deepEqual(tableInput(rows, table), { rows });
  assert.deepEqual(tableInput([], table), { rows: [] });
});

test("a timeseries is a table of time and what it measures", () => {
  const got = tableInput([["2020-01-01", 10], ["2020-01-02", null], ["2020-01-03", 30]], series)!;
  assert.deepEqual(got.rows, [{ time: "2020-01-01", discharge: 10 }, { time: "2020-01-02", discharge: null }, { time: "2020-01-03", discharge: 30 }]);
  assert.match(got.note!, /ws:\/\/s\/artifact-0001 is a timeseries and was read as a table with the columns time, discharge/);
});

test("a timeseries with no standard_name gets a value column, and one stored under `data` is still a series", () => {
  assert.deepEqual(tableInput([["2020-01-01", 10]], { ...series, standard_name: undefined })!.rows, [{ time: "2020-01-01", value: 10 }]);
  assert.deepEqual(tableInput({ data: [["2020-01-01", 10]] }, series)!.rows, [{ time: "2020-01-01", discharge: 10 }]);
});

test("a timeseries held as two columns (HydroLang's layout) is read as pairs", () => {
  const got = tableInput([["2020-01-01", "2020-01-02", "2020-01-03"], [1, 2, 3]], series)!;
  assert.deepEqual(got.rows, [{ time: "2020-01-01", discharge: 1 }, { time: "2020-01-02", discharge: 2 }, { time: "2020-01-03", discharge: 3 }]);
});

test("values with no times are counted from 1", () => {
  const got = tableInput([5, null, 7], series)!;
  assert.deepEqual(got.rows, [{ index: 1, discharge: 5 }, { index: 2, discharge: null }, { index: 3, discharge: 7 }]);
  assert.match(got.note!, /no times.*index, discharge/);
});

test("a table held by columns is read as rows; columns of different lengths are not a table", () => {
  const got = tableInput({ site: ["A", "B"], q: [10, 30] }, table)!;
  assert.deepEqual(got.rows, [{ site: "A", q: 10 }, { site: "B", q: 30 }]);
  assert.match(got.note!, /stored by columns/);
  assert.equal(tableInput({ site: ["A", "B"], q: [10] }, table), null);
});

test("a vendor body gives the records under its key; GeoJSON features give their properties", () => {
  const got = tableInput({ metadata: { count: 2 }, results: [{ site: "A" }, { site: "B" }] }, table)!;
  assert.deepEqual(got.rows, [{ site: "A" }, { site: "B" }]);
  assert.match(got.note!, /records under 'results'; those 2 were read as the table/);
  const features = { type: "FeatureCollection", features: [{ type: "Feature", properties: { name: "gauge" }, geometry: null }] };
  assert.deepEqual(tableInput(features, table)!.rows, [{ name: "gauge" }]);
});

test("a body with no records in it is not a table", () => {
  assert.equal(tableInput({ status: "ok", message: "no data" }, table), null);
  assert.equal(tableInput("text", table), null);
  assert.equal(tableInput(null, table), null);
});
