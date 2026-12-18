// lib/period.ts: the span notation, find's `period` input, and the check a request's dates
// get before retrieve_data sends them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { boundMs, checkPeriod, dateMs, formatPeriod, parseWanted, periodSlack, relation, requestedWindow, periodWindow } from "../src/lib/period.ts";
import type { DatatypeDef } from "../src/sources/types.ts";

const NOW = Date.UTC(2026, 8, 28, 12);
const d = (s: string) => dateMs(s)!;

test("dates in the forms vendors take", () => {
  assert.equal(dateMs("2024-06-01"), Date.UTC(2024, 5, 1));
  assert.equal(dateMs("2024-06-01", true), Date.UTC(2024, 5, 2) - 1);
  assert.equal(dateMs("20240601"), Date.UTC(2024, 5, 1));
  assert.equal(dateMs("2024060112"), Date.UTC(2024, 5, 1, 12));
  assert.equal(dateMs("2024"), Date.UTC(2024, 0, 1));
  assert.equal(dateMs("2024", true), Date.UTC(2025, 0, 1) - 1);
  assert.equal(dateMs("2024-06"), Date.UTC(2024, 5, 1));
  assert.equal(dateMs("2024-01-01T00:00:00UTC"), Date.UTC(2024, 0, 1));
  assert.equal(dateMs("2024-01-01T06:00"), Date.UTC(2024, 0, 1, 6));
  assert.equal(dateMs("05454500"), null);
  assert.equal(dateMs("soon"), null);
});

test("bounds: now, offsets, dates", () => {
  assert.equal(boundMs("now", NOW), NOW);
  assert.equal(boundMs("-P5D", NOW), NOW - 5 * 86_400_000);
  assert.equal(boundMs("+P16D", NOW), NOW + 16 * 86_400_000);
  assert.equal(formatPeriod({ start: "1940-01-01", end: "-P5D" }), "1940-01-01 → ~5 days ago");
  assert.equal(formatPeriod({ start: "now", end: "+P16D", maxSpan: "P3M" }), "now → 16 days ahead; at most 3 months per request");
  assert.equal(formatPeriod({ end: "now" }), "(varies) → now");
});

test("find's period input", () => {
  assert.deepEqual(parseWanted("1995", NOW), { start: Date.UTC(1995, 0, 1), end: Date.UTC(1996, 0, 1) - 1 });
  assert.deepEqual(parseWanted("1950/1960", NOW), { start: Date.UTC(1950, 0, 1), end: Date.UTC(1961, 0, 1) - 1 });
  assert.deepEqual(parseWanted("now/+P7D", NOW), { start: NOW, end: NOW + 7 * 86_400_000 });
  assert.deepEqual(parseWanted("../2000", NOW), { start: null, end: Date.UTC(2001, 0, 1) - 1 });
  assert.equal(parseWanted("next week", NOW), null);
  assert.equal(parseWanted("2020/2010", NOW), null);
});

test("a span covers, overlaps or misses the asked dates", () => {
  const era5 = periodWindow({ start: "1940-01-01", end: "-P5D" }, NOW);
  assert.equal(relation(era5, parseWanted("1995", NOW)!), "covers");
  assert.equal(relation(era5, parseWanted("1930/1950", NOW)!), "part");
  assert.equal(relation(era5, parseWanted("1900/1930", NOW)!), "miss");
  assert.equal(relation(era5, parseWanted("now/+P7D", NOW)!), "miss");
});

const DT = (params: DatatypeDef["params"], period?: DatatypeDef["period"]): DatatypeDef => ({ datatype: "x", description: "", url: "", params, period });

test("a request's window from its params", () => {
  const dt = DT([{ name: "startDT" }, { name: "endDT" }, { name: "site" }]);
  assert.deepEqual(requestedWindow(dt, { startDT: "2024-06-01", endDT: "2024-06-07", site: "05454500" }, NOW), {
    start: d("2024-06-01"),
    end: dateMs("2024-06-07", true),
  });
  // A start alone leaves the end open (vendors default it differently); no dates at all can't be checked.
  assert.deepEqual(requestedWindow(dt, { startDT: "2024-06-01" }, NOW), { start: d("2024-06-01"), end: null });
  assert.equal(requestedWindow(dt, { site: "05454500" }, NOW), null);
  // Intervals, compact dates, arrays of years, durations.
  const iv = DT([{ name: "time" }, { name: "year" }, { name: "period" }]);
  assert.deepEqual(requestedWindow(iv, { time: "2024-01-01/2024-01-31" }, NOW), { start: d("2024-01-01"), end: dateMs("2024-01-31", true) });
  assert.deepEqual(requestedWindow(iv, { year: ["2019", "2021"] }, NOW), { start: d("2019"), end: dateMs("2021", true) });
  assert.deepEqual(requestedWindow(iv, { period: "P7D" }, NOW), { start: NOW - 7 * 86_400_000, end: NOW });
  const power = DT([{ name: "start" }, { name: "end" }]);
  assert.deepEqual(requestedWindow(power, { start: "20200101", end: "20200131" }, NOW), { start: d("2020-01-01"), end: dateMs("2020-01-31", true) });
  // An override: a date-like name that isn't one.
  assert.equal(requestedWindow(DT([{ name: "date", time: "none" }]), { date: "2024-01-01" }, NOW), null);
});

test("the check before sending: outside refused, too long refused, partly outside noted", () => {
  const era5 = DT([{ name: "start_date" }, { name: "end_date" }], { start: "1940-01-01", end: "-P5D" });
  assert.equal(checkPeriod("openmeteo", era5, { start_date: "1990-01-01", end_date: "1990-12-31" }, NOW).kind, "ok");
  const out = checkPeriod("openmeteo", era5, { start_date: "1900-01-01", end_date: "1920-12-31" }, NOW);
  assert.equal(out.kind, "outside");
  assert.match((out as { message: string }).message, /1940-01-01 → ~5 days ago.*1900-01-01 to 1920-12-31/);
  const part = checkPeriod("openmeteo", era5, { start_date: "1930-01-01", end_date: "1950-12-31" }, NOW);
  assert.equal(part.kind, "partial");
  assert.match((part as { note: string }).note, /at most 1940-01-01 to 1950-12-31/);
  // Two days into the ~5-day lag is within the slack of a moving bound.
  assert.equal(checkPeriod("openmeteo", era5, { start_date: "2026-09-01", end_date: "2026-09-25" }, NOW).kind, "ok");

  const iv = DT([{ name: "startDT" }, { name: "endDT" }], { start: "2007-10-01", end: "now", maxSpan: "P3Y" });
  const long = checkPeriod("usgs", iv, { startDT: "2010-01-01", endDT: "2020-01-01" }, NOW);
  assert.equal(long.kind, "too-long");
  assert.match((long as { message: string }).message, /at most 3 years per request.*4 requests/);
  // Only an end given: the open start isn't "before the record".
  assert.equal(checkPeriod("openmeteo", era5, { end_date: "1990-12-31" }, NOW).kind, "ok");
  // No period recorded: nothing to check.
  assert.equal(checkPeriod("x", DT([{ name: "startDT" }]), { startDT: "1800-01-01" }, NOW).kind, "ok");
});

test("dates that don't exist are caught, not rolled over", async () => {
  const { impossibleDate, dateMs } = await import("../src/lib/period.ts");
  assert.equal(dateMs("2024-13-01"), null);
  assert.equal(dateMs("2024-02-30"), null);
  assert.equal(dateMs("20240229") !== null, true);
  assert.match(impossibleDate("2024-13-01")!, /no month 13/);
  assert.match(impossibleDate("2024-01-01/2024-02-30")!, /February 2024 has 29 days/);
  assert.equal(impossibleDate("05454500"), null);
  assert.equal(impossibleDate("2024-02-29"), null);
});

test("a span touching the asked dates only within its tolerance doesn't answer them", () => {
  // Data to now doesn't answer "the next 3 days"; a ~550-day station file doesn't reach 2024.
  assert.equal(relation(periodWindow({ end: "now" }, NOW), parseWanted("now/+P3D", NOW)!, periodSlack({ end: "now" })), "miss");
  const p = { start: "-P550D", end: "-P1D" };
  assert.equal(relation(periodWindow(p, NOW), parseWanted("2024-06-01/2024-06-30", NOW)!, periodSlack(p)), "miss");
  // A single day just past a moving end is still within it.
  const era5 = { start: "1940-01-01", end: "-P5D" };
  assert.notEqual(relation(periodWindow(era5, NOW), parseWanted("2026-09-24", NOW)!, periodSlack(era5)), "miss");
});
