// A table and a timeseries are the same data in two layouts. A
// timeseries read as a table is geo-table-input.test.ts. Here: a table read as one series
// (src/lib/table-series.ts), a table op's result on a series kept a series, and both through the
// tools that read a series: invoke_analysis_function and make_chart. A table op's result by
// handle is in the geo spec suite (geo-specs/specs/table.ts), which needs the service.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { seriesOfTable, seriesStill, instantOf } from "../src/lib/table-series.ts";
import { tableInput } from "../src/geo/table-input.ts";

const DAYS = ["2020-01-01", "2020-01-02", "2020-01-03", "2020-01-04"];
const Q = [10, 30, null, 50];

// ── a table read as a series ─────────────────────────────────────────────────────

test("a table with a time column and one column of numbers is that series", () => {
  const rows = DAYS.map((time, i) => ({ time, discharge: Q[i] }));
  assert.deepEqual(seriesOfTable(rows), { data: DAYS.map((t, i) => [t, Q[i]]), time: "time", value: "discharge" });
  // Held by columns, with the time column under another name, and numbers held as text.
  assert.deepEqual(seriesOfTable({ date: DAYS, q: ["10", "30", "", "50"] }), { data: DAYS.map((t, i) => [t, Q[i]]), time: "date", value: "q" });
  // A column of dates is the time column whatever it is called, when it is the only one.
  assert.deepEqual(seriesOfTable([{ day: "2020-01-01", q: 1 }, { day: "2020-01-02", q: 2 }]), { data: [["2020-01-01", 1], ["2020-01-02", 2]], time: "day", value: "q" });
});

test("columns of text beside the series are left out, and the rows are put in time order", () => {
  const rows = [
    { time: "2020-01-03", site: "05454500", q: 30, flag: "A" },
    { time: "2020-01-01", site: "05454500", q: 10, flag: "A" },
    { time: "2020-01-02", site: "05454500", q: 20, flag: "P" },
  ];
  // The site number is text here, as a vendor sends it; held as a number it would be a second column.
  assert.deepEqual(seriesOfTable(rows.map((r) => ({ ...r, site: "USGS-05454500" }))), { data: [["2020-01-01", 10], ["2020-01-02", 20], ["2020-01-03", 30]], time: "time", value: "q" });
});

test("a table with times and several columns of numbers is refused by name; one with no series is left alone", () => {
  const two = seriesOfTable(DAYS.map((time, i) => ({ time, discharge: Q[i], stage: i })));
  assert.ok(two && "problem" in two);
  assert.match(two.problem, /2 columns of numbers \(discharge, stage\).*keep 'time' and one column first.*table\.select/);
  // No numbers, no times with several numbers, pairs, plain values, a scalar: not a table that is a series.
  assert.equal(seriesOfTable([{ site: "A", name: "Iowa River" }]), null);
  assert.equal(seriesOfTable([{ T: 2, Q: 100, lower: 80 }, { T: 10, Q: 200, lower: 150 }]), null);
  assert.equal(seriesOfTable(DAYS.map((t, i) => [t, Q[i]])), null);
  assert.equal(seriesOfTable([1, 2, 3]), null);
  assert.equal(seriesOfTable({ slope: 2, intercept: 1 }), null);
  assert.equal(seriesOfTable([]), null);
});

test("a table with one column of numbers and no times is its values; an index column is the rows' place", () => {
  assert.deepEqual(seriesOfTable([{ q: 5 }, { q: null }, { q: 7 }]), { data: [5, null, 7], value: "q" });
  assert.deepEqual(seriesOfTable([{ index: 1, discharge: 5 }, { index: 2, discharge: 7 }]), { data: [5, 7], value: "discharge" });
});

test("a time is read as written: a date, a time with no zone as UTC, a time with a zone", () => {
  assert.equal(instantOf("2020-01-01"), Date.UTC(2020, 0, 1));
  assert.equal(instantOf("2020-01-01T06:00"), Date.UTC(2020, 0, 1, 6));
  assert.equal(instantOf("2020-01-01 06:00:00"), Date.UTC(2020, 0, 1, 6));
  assert.equal(instantOf("2020-01-01T06:00:00-06:00"), Date.UTC(2020, 0, 1, 12));
  assert.ok(Number.isNaN(instantOf("05454500")) && Number.isNaN(instantOf("Ice")) && Number.isNaN(instantOf(null)));
});

// ── a table op's result on a series ──────────────────────────────────────────────

const PARENT = {
  handle: "ws://s/artifact-0001", kind: "timeseries", standard_name: "discharge", units: "m3/s",
  temporal: { start: "2020-01-01", end: "2020-01-04", step: "P1D" }, coverage: { expected: 4, present: 3, fraction: 0.75 },
} as any;

test("rows that are still the series are stored as it: what it measures, its units and step, its new span", () => {
  const kept = seriesStill([{ time: "2020-01-02", discharge: 30 }, { time: "2020-01-03", discharge: null }, { time: "2020-01-04", discharge: 50 }], PARENT, "discharge")!;
  assert.deepEqual(kept.pairs, [["2020-01-02", 30], ["2020-01-03", null], ["2020-01-04", 50]]);
  assert.deepEqual(
    [kept.meta.kind, kept.meta.standard_name, kept.meta.units, kept.meta.temporal, kept.meta.derived_from],
    ["timeseries", "discharge", "m3/s", { start: "2020-01-02", end: "2020-01-04", step: "P1D" }, ["ws://s/artifact-0001"]]
  );
  // Completeness is counted again over the new span: two of its three days have a value.
  assert.deepEqual(kept.meta.coverage, { expected: 3, present: 2, fraction: 0.6667 });
  assert.deepEqual(kept.meta.nodata, { sentinel: null, count: 1 });
  // What comes back reads as the same table again.
  assert.deepEqual(tableInput(kept.pairs, { handle: "ws://s/artifact-0002", kind: "timeseries", standard_name: "discharge" })!.rows[0], { time: "2020-01-02", discharge: 30 });
});

test("rows that are no longer the series stay a table", () => {
  const rows = DAYS.map((time, i) => ({ time, discharge: Q[i] }));
  assert.ok(seriesStill(rows, PARENT, "discharge"));
  const not = (changed: unknown, why: string) => assert.equal(seriesStill(changed, PARENT, "discharge"), null, why);
  not([...rows].reverse(), "sorted the other way");
  not(rows.map((r) => ({ ...r, cfs: 1 })), "a column added");
  not(rows.map((r) => ({ time: r.time, flow: r.discharge })), "its column renamed");
  not(rows.map((r) => ({ time: r.time })), "its values dropped");
  not([{ year: 2020, discharge: 30 }], "grouped by year");
  not([rows[0], rows[0]], "a time twice");
  not(rows.map((r) => ({ ...r, discharge: r.discharge === null ? "Ice" : r.discharge })), "text among its values");
  not([], "no rows left");
  assert.equal(seriesStill(rows, { ...PARENT, temporal: undefined }, "discharge"), null, "a parent with no time axis");
});

// ── through the tools ────────────────────────────────────────────────────────────

let ctx: ServerContext;
let client: Client;
let blobRoot: string;
let session: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "table-series-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "table-series-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
  session = await ctx.store.createSession();
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

const put = async (payload: unknown, meta: Record<string, unknown>): Promise<string> => {
  const r = await ctx.store.put(session, payload, { forceHandle: true, ...meta } as any);
  assert.equal(r.kind, "handle");
  return (r as any).descriptor.handle;
};
const invoke = (id: string, inputs: unknown): Promise<any> => client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs, session } });
const text = (r: any): string => (r.content ?? []).map((c: any) => c.text ?? "").join("\n");

test("an analysis function reads a stored table as the series it is, as it reads a timeseries", async () => {
  const flows = [12, 15, 11, 30, 42, 25, 18, 14];
  const times = flows.map((_, i) => new Date(Date.UTC(2021, 0, 1 + i)).toISOString().slice(0, 10));
  const series = await put(times.map((t, i) => [t, flows[i]]), { kind: "timeseries", standard_name: "discharge", units: "m3/s", temporal: { start: times[0], end: times[7], step: "P1D" } });
  // The same data as a table: out of order, with a column of text, as rows and by columns.
  const rows = times.map((time, i) => ({ time, site: "USGS-05454500", q: flows[i] }));
  const asRows = await put([...rows].reverse(), { kind: "table" });
  const byColumns = await put({ date: times, q: flows }, { kind: "table" });

  const mean = async (data: unknown) => { const r = await invoke("hydrolang:analyze.stats.mean", { data }); assert.ok(!r.isError, text(r)); return r; };
  const want = flows.reduce((a, b) => a + b, 0) / flows.length;
  for (const [handle, columns] of [[asRows, "time and q"], [byColumns, "date and q"]] as const) {
    const r = await mean(handle);
    assert.ok(Math.abs(r.structuredContent.value - want) < 1e-9, `${r.structuredContent.value}, expected ${want}`);
    assert.match(text(r), new RegExp(`${handle} is a table and was read as a series: its columns ${columns}\\.`));
  }
  assert.ok(Math.abs((await mean(series)).structuredContent.value - want) < 1e-9);
  assert.doesNotMatch(text(await mean(series)), /read as a series/);

  // A function of the order of the values gets them in time order: the 3-day moving average of
  // the table sorted backwards is that of the series.
  const average = async (data: string) => {
    const r = await invoke("hydrolang:analyze.stats.simpleMovingAverage", { params: { windowSize: 3 }, data });
    assert.ok(!r.isError, text(r));
    const sc = r.structuredContent;
    const got = sc.kind === "handle" ? await ctx.store.get(sc.descriptor.handle) : sc.value;
    return (got as unknown[]).map((p) => (Array.isArray(p) ? p[p.length - 1] : p));
  };
  assert.deepEqual(await average(asRows), await average(series));
});

test("a table that holds several series is refused, naming its columns and the way on", async () => {
  const both = await put([{ time: "2021-01-01", q: 12, stage: 1.2 }, { time: "2021-01-02", q: 15, stage: 1.4 }], { kind: "table" });
  const r = await invoke("hydrolang:analyze.stats.mean", { data: both });
  assert.ok(r.isError);
  assert.match(text(r), /is a table with 2 columns of numbers \(q, stage\), and a series is one of them: keep 'time' and one column first/);
});

test("make_chart joins a table with a timeseries on time, the table read as its series", async () => {
  const times = ["2021-01-01", "2021-01-02", "2021-01-03"];
  const observed = await put(times.map((t, i) => [t, [12, 15, 11][i]]), { kind: "timeseries", standard_name: "discharge", units: "m3/s", temporal: { start: times[0], end: times[2], step: "P1D" } });
  const modelled = await put(times.map((time, i) => ({ time, q: [13, 14, 12][i] })), { kind: "table" });
  const r: any = await client.callTool({ name: "make_chart", arguments: { title: "Observed and modelled", data: { observed, modelled }, session } });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), new RegExp(`${modelled} is a table and was read as a series: its columns time and q\\.`));
  // A table that is no single series still says why it cannot be joined.
  const two = await put(times.map((time, i) => ({ time, q: i, stage: i })), { kind: "table" });
  const refused: any = await client.callTool({ name: "make_chart", arguments: { title: "x", data: { observed, two }, session } });
  assert.ok(refused.isError);
  assert.match(text(refused), /is a table that is not one series \(.*2 columns of numbers \(q, stage\)/);
});
