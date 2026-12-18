// Offline unit tests for the retriever normalizers (pure functions, no network).
// Canned payloads in the real shapes each source returns → canonical [[ISO, value]].

import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeSeries } from "../src/retrievers/normalize.ts";

test("NWIS (usgs) shape → points with units + noData→null", () => {
  const raw = {
    value: {
      timeSeries: [
        {
          sourceInfo: { siteName: "Iowa River" },
          variable: { variableName: "Streamflow", unit: { unitCode: "ft3/s" }, noDataValue: -999999 },
          values: [{ value: [
            { dateTime: "2023-06-01T00:00:00", value: "1300" },
            { dateTime: "2023-06-02T00:00:00", value: "-999999" },
          ] }],
        },
      ],
    },
  };
  const r = normalizeSeries(raw)!;
  assert.equal(r.units, "ft3/s");
  assert.equal(r.variableName, "Streamflow");
  assert.deepEqual(r.points, [["2023-06-01T00:00:00", 1300], ["2023-06-02T00:00:00", null]]);
});

test("NASA POWER shape → points with YYYYMMDD→ISO and fill→null", () => {
  const raw = {
    properties: { parameter: { T2M: { "20230601": 23.81, "20230602": -999 } } },
    parameters: { T2M: { units: "C" } },
  };
  const r = normalizeSeries(raw)!;
  assert.equal(r.units, "C");
  assert.equal(r.variableName, "T2M");
  assert.deepEqual(r.points, [["2023-06-01", 23.81], ["2023-06-02", null]]);
});

test("Open-Meteo shape → points from parallel time/value arrays", () => {
  const raw = {
    hourly: { time: ["2023-06-01T00:00", "2023-06-01T01:00"], temperature_2m: [15.2, 14.9] },
    hourly_units: { temperature_2m: "°C" },
  };
  const r = normalizeSeries(raw)!;
  assert.equal(r.variableName, "temperature_2m");
  assert.equal(r.units, "°C");
  assert.deepEqual(r.points, [["2023-06-01T00:00", 15.2], ["2023-06-01T01:00", 14.9]]);
});

test("generic parallel arrays → points", () => {
  const r = normalizeSeries({ time: ["a", "b"], values: [1, 2] })!;
  assert.deepEqual(r.points, [["a", 1], ["b", 2]]);
});

test("record array → points", () => {
  const r = normalizeSeries([{ date: "2020", discharge: 5 }, { date: "2021", discharge: 7 }])!;
  assert.deepEqual(r.points, [["2020", 5], ["2021", 7]]);
});

test("unrecognized shape → null (caller stores raw)", () => {
  assert.equal(normalizeSeries({ weird: { nested: true } }), null);
  assert.equal(normalizeSeries("just a string"), null);
});

test("NWIS: the series with values is chosen; several with values are left raw", () => {
  const series = (code: string, values: { dateTime: string; value: string }[]) => ({
    variable: { variableCode: [{ value: code }], unit: { unitCode: "ft3/s" }, noDataValue: -999999 },
    sourceInfo: { siteName: "IOWA RIVER" },
    values: [{ value: values }],
  });
  const flow = [{ dateTime: "2024-06-01", value: "5000" }, { dateTime: "2024-06-02", value: "5100" }];
  // drought dv without parameterCd: an empty water-temperature series came first.
  const one = normalizeSeries({ value: { timeSeries: [series("00010", []), series("00060", flow)] } });
  assert.deepEqual(one?.points, [["2024-06-01", 5000], ["2024-06-02", 5100]]);
  assert.equal(normalizeSeries({ value: { timeSeries: [series("00060", flow), series("00065", flow)] } }), null);
});

test("record arrays: date-ish columns are never the value; multi-measure tables stay raw", () => {
  // USDM statistics: ValidStart matched /val/ and produced a series of nulls.
  const usdm = [{ MapDate: "20240130", AreaOfInterest: "19", None: 5.2, D0: 94.8, D1: 60.1, ValidStart: "2024-01-30", ValidEnd: "2024-02-05" }];
  assert.equal(normalizeSeries(usdm), null);
  const plain = [{ date: "2024-06-01", value: 1.5 }, { date: "2024-06-02", value: 2 }];
  assert.deepEqual(normalizeSeries(plain)?.points, [["2024-06-01", 1.5], ["2024-06-02", 2]]);
});
