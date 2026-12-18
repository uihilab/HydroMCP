// Offline unit tests for the artifact-description helpers: unit comparison,
// time-axis arithmetic and timestamp alignment. No Postgres, no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { alignOnTime, type TSPoint } from "../src/lib/tool-io.ts";
import { convertValue, sameDimension, isKnownUnit } from "../src/lib/units.ts";
import { expectedPoints, inferStep, sameStep, stepSeconds } from "../src/lib/temporal.ts";
import { standardNameForUsgsParameter, unknownQuantity } from "../src/lib/standard-names.ts";
import { yearOf } from "../src/lib/temporal.ts";
import { UNKNOWN_UNITS, validateArtifactMeta } from "../src/lib/describe.ts";

test("units: ft3/s and m3/s are the same quantity, ft3/s and mm are not", () => {
  assert.equal(sameDimension("ft3/s", "m3/s"), true);
  assert.equal(sameDimension("cfs", "m3/s"), true, "aliases resolve");
  assert.equal(sameDimension("ft3/s", "mm"), false);
  assert.equal(sameDimension("ft3/s", "bushels per fortnight"), null, "unknown is not 'incompatible'");
  assert.equal(isKnownUnit("MJ/m^2/day"), false);
});

test("units: conversion round-trips and handles an offset scale", () => {
  assert.ok(Math.abs(convertValue(1000, "ft3/s", "m3/s") - 28.3168) < 1e-3);
  assert.ok(Math.abs(convertValue(28.3168, "m3/s", "ft3/s") - 1000) < 1e-1);
  assert.ok(Math.abs(convertValue(32, "degF", "degC") - 0) < 1e-9);
  assert.ok(Math.abs(convertValue(100, "degC", "degF") - 212) < 1e-9);
  assert.throws(() => convertValue(1, "ft3/s", "mm"), /different dimensions/);
});

test("units: the spellings JSON APIs use (degree sign, km/h, superscripts) are understood", () => {
  // Open-Meteo's hourly_units: temperature_2m "°C", wind_speed_10m "km/h".
  assert.ok(isKnownUnit("°C") && isKnownUnit("°F") && isKnownUnit("km/h") && isKnownUnit("m³/s"));
  assert.ok(sameDimension("°C", "K"));
  assert.ok(sameDimension("km/h", "m/s") && sameDimension("mph", "kn"));
  assert.ok(sameDimension("m³/s", "ft3/s"));
  assert.ok(Math.abs(convertValue(36, "km/h", "m/s")! - 10) < 1e-9);
  assert.ok(Math.abs(convertValue(0, "°C", "K")! - 273.15) < 1e-9);
});

test("units: CF's powers (W m-2, kg m-2 s-1, mm h-1), pressure, radiation and humidity are understood", () => {
  // The forcing the models take, as AORC, NLDAS and NWM write it.
  assert.ok(sameDimension("W m-2", "W/m2") && sameDimension("W/m^2", "W m-2"));
  assert.ok(sameDimension("Pa", "hPa") && Math.abs(convertValue(993, "hPa", "Pa") - 99300) < 1e-6);
  assert.ok(sameDimension("kg kg-1", "kg/kg") && sameDimension("g/kg", "kg/kg"));
  assert.ok(sameDimension("mm h-1", "mm/s") && sameDimension("m s-1", "mm/s") && sameDimension("m3 s-1", "ft3/s"));
  // Water as mass on an area is its depth, as CF writes precipitation.
  assert.ok(Math.abs(convertValue(2, "kg m-2 s-1", "mm/s") - 2) < 1e-12);
  assert.ok(Math.abs(convertValue(5, "kg/m^2", "mm") - 5) < 1e-12);
  assert.equal(sameDimension("W m-2", "Pa"), false);
  assert.equal(isKnownUnit("m2 s-1"), false, "what the table has no entry for stays unknown");
});

test("temporal: ISO durations, step comparison and expected counts", () => {
  assert.equal(stepSeconds("P1D"), 86400);
  assert.equal(stepSeconds("PT15M"), 900);
  assert.equal(stepSeconds("not a duration"), null);
  assert.equal(sameStep("P1D", "P1D"), true);
  assert.equal(sameStep("P1D", "PT1H"), false);
  assert.equal(expectedPoints("2020-01-01", "2020-01-31", "P1D"), 31);
});

test("temporal: the step is inferred from the timestamps", () => {
  const daily = Array.from({ length: 10 }, (_, i) => [`2020-01-${String(i + 1).padStart(2, "0")}`, i] as const);
  assert.equal(inferStep(daily), "P1D");

  const hourly = Array.from(
    { length: 10 },
    (_, i) => [`2020-01-01T${String(i).padStart(2, "0")}:00:00Z`, i] as const
  );
  assert.equal(inferStep(hourly), "PT1H");

  // POWER climatology's axis is month-of-year, not dates.
  assert.equal(inferStep([["01", 1], ["02", 2], ["03", 3]] as const), null);
});

test("alignOnTime joins on the timestamp instead of the array index", () => {
  const observed: TSPoint[] = [
    ["2020-01-01", 10],
    ["2020-01-02", 20],
    ["2020-01-03", 30],
  ];
  // Same length, shifted by a day: index-wise comparison would have scored this.
  const modeled: TSPoint[] = [
    ["2020-01-02", 21],
    ["2020-01-03", 31],
    ["2020-01-04", 41],
  ];
  const r = alignOnTime(observed, modeled);
  assert.deepEqual(r.timestamps, ["2020-01-02", "2020-01-03"]);
  assert.deepEqual(r.a, [20, 30]);
  assert.deepEqual(r.b, [21, 31]);
  assert.equal(r.droppedA, 1);
  assert.equal(r.droppedB, 1);
});

test("alignOnTime refuses two different timesteps", () => {
  const a: TSPoint[] = [["2020-01-01T00:00:00Z", 1]];
  const b: TSPoint[] = [["2020-01-01T00:00:00Z", 1]];
  assert.throws(
    () => alignOnTime(a, b, { stepA: "P1D", stepB: "PT1H" }),
    /Timestep mismatch/,
    "resampling one to the other is the caller's decision"
  );
  assert.doesNotThrow(() => alignOnTime(a, b, { stepA: "P1D", stepB: "P1D" }));
});

test("alignOnTime matches year labels from an annual reduction", () => {
  const a: TSPoint[] = [["2008", 40900], ["2009", 12000]];
  const b: TSPoint[] = [["2009", 11800], ["2008", 39000]];
  const r = alignOnTime(a, b, { stepA: "P1Y", stepB: "P1Y" });
  assert.deepEqual(r.timestamps, ["2008", "2009"]);
  assert.deepEqual(r.b, [39000, 11800]);
});

test("alignOnTime drops a pair when either side is missing", () => {
  const a: TSPoint[] = [["2020-01-01", 10], ["2020-01-02", NaN]];
  const b: TSPoint[] = [["2020-01-01", 11], ["2020-01-02", 21]];
  const r = alignOnTime(a, b);
  assert.deepEqual(r.a, [10]);
  assert.equal(r.droppedA, 1);
});

test("standard names: USGS parameter codes map, unmapped variables are marked", () => {
  assert.equal(standardNameForUsgsParameter("00060"), "discharge");
  assert.equal(standardNameForUsgsParameter("65"), "gage_height", "codes are zero-padded");
  assert.equal(standardNameForUsgsParameter("99999"), undefined);
  assert.equal(unknownQuantity("Sediment load, suspended"), "unknown:sediment_load_suspended");
  assert.equal(unknownQuantity(undefined), "unknown");
});

test("yearOf reads the timestamp's own offset, not UTC", () => {
  // 20:00 on September 30 US Central is still water year 2020. Converting to UTC
  // first made it 2020-10-01T01:00Z and filed the reading under water year 2021,
  // which moved any flood peaking that evening into the wrong annual maximum.
  assert.equal(yearOf("2020-09-30T20:00:00-05:00", true), 2020);
  assert.equal(yearOf("2020-10-01T00:00:00-05:00", true), 2021);
  assert.equal(yearOf("2020-12-31T19:00:00-06:00", false), 2020);
  assert.equal(yearOf("2021-01-01T00:00:00-06:00", false), 2021);

  assert.equal(yearOf("2020-09-30T23:59:00Z", true), 2020, "UTC timestamps are unaffected");
  assert.equal(yearOf("2008", true), 2008, "a bare year label from an annual reduction");
  assert.equal(yearOf("not a date", true), null);
});

test("a timeseries cannot claim units that contradict its quantity", () => {
  const base = {
    kind: "timeseries" as const,
    standard_name: "discharge",
    temporal: { start: "2020-01-01", end: "2020-12-31", step: "P1D" },
  };

  // "1" asserts dimensionless. No retrieved quantity is, and this was the value a
  // fallback used to supply whenever a source reported no units.
  assert.throws(() => validateArtifactMeta({ ...base, units: "1" }), /discharge is measured in/);
  assert.throws(() => validateArtifactMeta({ ...base, units: "bananas per fortnight" }), /not a unit/);
  assert.throws(() => validateArtifactMeta({ ...base, units: "ft" }), /L3\/T/);

  assert.doesNotThrow(() => validateArtifactMeta({ ...base, units: "ft3/s" }));
  assert.doesNotThrow(() => validateArtifactMeta({ ...base, units: "m3/s" }));
  assert.doesNotThrow(
    () => validateArtifactMeta({ ...base, units: UNKNOWN_UNITS }),
    "an explicit placeholder makes no claim, so it passes"
  );
  assert.doesNotThrow(
    () => validateArtifactMeta({ ...base, standard_name: "unknown:sediment_load", units: "1" }),
    "an unmapped quantity has nothing to check against"
  );
  assert.doesNotThrow(
    () => validateArtifactMeta({ kind: "table", standard_name: "discharge", units: "1" }),
    "only timeseries are gated"
  );
});
