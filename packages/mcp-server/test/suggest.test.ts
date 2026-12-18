// Rejected requests carry the fix (catalog/suggest.ts): the param a wrong name meant, the
// allowed values closest to a wrong one, a date reshaped to the source's format. The cases
// are the mistakes a model makes calling a source it hasn't described yet.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startHarness, type Harness } from "../sweep/lib/harness.ts";
import { editDistance, nearestParams, nearestValues, reshapeDate } from "../src/catalog/suggest.ts";

test("edit distance", () => {
  assert.equal(editDistance("startdt", "startdt"), 0);
  assert.equal(editDistance("parametercd", "parametercode"), 2);
});

test("the param a wrong name meant", () => {
  const p = (...names: string[]) => names.map((name) => ({ name }));
  assert.deepEqual(nearestParams("startDate", p("site", "startDT", "endDT")), ["startDT"]);
  assert.deepEqual(nearestParams("start", p("latitude", "start_date", "end_date")), ["start_date"]);
  assert.deepEqual(nearestParams("latitude", p("lat", "lon")), ["lat"]);
  assert.deepEqual(nearestParams("lng", p("lat", "lon")), ["lon"]);
  assert.deepEqual(nearestParams("station", p("monitoring_location_id", "time")), ["monitoring_location_id"]);
  assert.deepEqual(nearestParams("variable", p("latitude", "hourly", "daily"), ["hourly", "daily"]), ["hourly", "daily"]);
  assert.deepEqual(nearestParams("parameterCode", p("parameterCd", "site")), ["parameterCd"]);
  assert.deepEqual(nearestParams("start_date", p("start_date")), ["start_date"]);
  assert.deepEqual(nearestParams("zzz", p("site", "startDT")), []);
});

test("the allowed values closest to a wrong one", () => {
  const allowed = ["temperature_2m", "temperature_2m_max", "temperature_2m_min", "dewpoint_2m", "precipitation", "wind_speed_10m", "relative_humidity_2m"];
  assert.deepEqual(nearestValues("dew point", allowed, [{ code: "dewpoint_2m", variable: "dew_point" }]).slice(0, 1), ["dewpoint_2m"]);
  assert.equal(nearestValues("temp_max", allowed)[0], "temperature_2m_max");
  assert.equal(nearestValues("precipitaton", allowed)[0], "precipitation");
  assert.deepEqual(nearestValues("electricity", allowed), []);
});

test("a date in the source's shape", () => {
  assert.equal(reshapeDate("2020-01-31", "20240101"), "20200131");
  assert.equal(reshapeDate("20200131", "2024-01-01"), "2020-01-31");
  assert.equal(reshapeDate("2020-01-31", "2024-01-01T00:00:00UTC"), "2020-01-31T00:00:00UTC");
  assert.equal(reshapeDate("not a date", "20240101"), null);
});

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

const errorsFor = async (source: string, datatype: string, params: Record<string, unknown>) =>
  (await h.ctx.catalog.validate(source, datatype, params)).errors.join("\n");

test("validation errors name the fix", async () => {
  assert.match(await errorsFor("usgs", "daily-values", { site: "05454500", startDate: "2024-01-01" }), /'startDate'.*Did you mean 'startDT'\?/);
  assert.match(
    await errorsFor("openmeteo", "historical", { latitude: 41, longitude: -91, start: "2020-01-01", end_date: "2020-01-31" }),
    /'start'.*Did you mean 'start_date'\?/
  );
  assert.match(await errorsFor("usgs", "daily", { station: "USGS-05454500" }), /Did you mean 'monitoring_location_id'\?/);
  assert.match(await errorsFor("wqp", "results", { statecode: "US:19", characteristic: "Nitrate" }), /Did you mean 'characteristicName'\?/);
  assert.match(
    await errorsFor("nasapower", "point-data", { latitude: 41, longitude: -91, start: "2020-01-01", end: "20200131", parameters: "T2M", community: "ag" }),
    /'start'='2020-01-01'.*try '20200101'/
  );
  // A long param list isn't repeated in every error.
  assert.match(await errorsFor("usgs", "daily-values", { site: "05454500", foo: "1" }), /Valid \(\d+\): see describe_datasource/);
});

test("the source or datatype a wrong name meant", async () => {
  const { nearestNames } = await import("../src/catalog/suggest.ts");
  assert.deepEqual(nearestNames("usgs-nwis", ["usgs", "wqp", "nwm"]).slice(0, 1), ["usgs"]);
  assert.deepEqual(nearestNames("daily", ["datasets", "daily-summaries", "global-summary"]).slice(0, 1), ["daily-summaries"]);
  assert.deepEqual(nearestNames("zzzz", ["usgs", "wqp"]), []);
});
