// lib/records.ts: a stored vendor table shows its records in the reply, and a vendor page
// smaller than its match count is flagged (CDO once returned 25 of 31 days silently).

import { test } from "node:test";
import assert from "node:assert/strict";
import { describeRecords, matchedOf, recordsOf } from "../src/lib/records.ts";

test("records are found in the usual envelopes", () => {
  assert.equal(recordsOf([{ a: 1 }, { a: 2 }])?.rows.length, 2);
  assert.equal(recordsOf({ metadata: {}, results: [{ a: 1 }] })?.path, "results");
  // GeoJSON features give their properties.
  const gj = recordsOf({ type: "FeatureCollection", features: [{ type: "Feature", properties: { id: "x" }, geometry: null }] });
  assert.deepEqual(gj?.rows, [{ id: "x" }]);
  // One level down (MET Norway's properties.timeseries).
  assert.equal(recordsOf({ type: "Feature", properties: { timeseries: [{ time: "t" }, { time: "u" }] } })?.path, "properties.timeseries");
  // NWPS stage/flow: {primaryUnits, data: [{validTime, primary, secondary}]}.
  assert.equal(recordsOf({ primaryUnits: "ft", data: [{ validTime: "t", primary: 15.9, secondary: 270 }] })?.rows[0].primary, 15.9);
  assert.equal(recordsOf({ a: 1 }), null);
});

test("an incomplete page is flagged before anyone totals it", () => {
  const body = { metadata: { resultset: { offset: 1, count: 31, limit: 25 } }, results: Array.from({ length: 25 }, (_, i) => ({ date: `2024-05-${i + 1}`, value: i })) };
  assert.equal(matchedOf(body), 31);
  const d = describeRecords(body)!;
  assert.equal(d.truncated, true);
  assert.match(d.text, /^INCOMPLETE: the source matched 31 record\(s\) but sent 25/);
  assert.match(d.text, /Ranges: value 0\.\.24/);
  const full = describeRecords({ ...body, metadata: { resultset: { count: 25 } } })!;
  assert.equal(full.truncated, false);
  assert.match(full.text, /25 record\(s\) \(under 'results'\), all 25 the source matched/);
});

test("link columns are left out of the preview; objects without records list their keys", () => {
  const d = describeRecords([{ id: "a", uri: "https://x/a", n: 1 }, { id: "b", uri: "https://x/b", n: 2 }])!;
  assert.match(d.text, /Columns: id, n \(\+1 more\)\./);
  assert.doesNotMatch(d.text, /https/);
  const form = describeRecords({ id: "reanalysis-era5-single-levels", inputs: { variable: {}, year: {}, month: {} } })!;
  assert.match(form.text, /inputs: \{variable, year, month\}/);
});

test("records with no fields say so, not 'Columns: .' (an NLDI basin's one feature)", () => {
  const basin = { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [] } }] };
  assert.equal(describeRecords(basin)!.text, "1 record(s) (under 'features'), with no fields.");
});
