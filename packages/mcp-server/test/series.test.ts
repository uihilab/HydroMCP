// hydromcp:series.resample and series.join through the gateway, on known answers: a series
// brought to a longer step and several joined end to end (src/hydromcp/series.ts).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { resample, resampleCalendar } from "../src/hydromcp/series-tools.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "mcp-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "series-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

const struct = (r: any) => r.structuredContent ?? {};
const HOUR = 3600e3;
const DAY = 24 * HOUR;

async function invoke(id: string, inputs: Record<string, unknown>, session?: string): Promise<any> {
  const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: `hydromcp:${id}`, inputs, ...(session ? { session } : {}) } });
  return r;
}
async function ok(id: string, inputs: Record<string, unknown>, session?: string): Promise<{ r: any; values: [string, number | null][] }> {
  const r = await invoke(id, inputs, session);
  assert.ok(!r.isError, r.content?.[0]?.text);
  const s = struct(r);
  return { r, values: (s.value ?? (await ctx.store.get(s.descriptor.handle))) as [string, number | null][] };
}
async function store(session: string, pairs: [string, number | null][], units: string, standard_name: string, step: string): Promise<string> {
  const put = await ctx.store.put(session, pairs, { kind: "timeseries", units, standard_name, temporal: { start: pairs[0][0], end: pairs[pairs.length - 1][0], step }, forceHandle: true });
  return put.kind === "handle" ? put.descriptor.handle : "";
}
const hours = (startMs: number, values: (number | null)[]): [string, number | null][] => values.map((v, i) => [new Date(startMs + i * HOUR).toISOString(), v]);

test("the bins: [start, start + step) labelled by the start; a bin short of a value is missing", () => {
  // Six hours from 22:00 into two days of four-hour bins from midnight: 22,23 | 00..03 (4) .
  const r = resample(Date.UTC(2024, 0, 1, 22), HOUR, [1, 2, 3, 4, 5, 6], 4 * HOUR, "sum", 0);
  assert.deepEqual(r.times.map((t) => new Date(t).toISOString()), ["2024-01-01T20:00:00.000Z", "2024-01-02T00:00:00.000Z"]);
  assert.deepEqual(r.values, [null, 18]);
  assert.equal(r.incomplete, 1);
  // Months by the calendar: January's 31 days, February's 29 in 2024.
  const days = Array.from({ length: 60 }, () => 1);
  const m = resampleCalendar(Date.UTC(2024, 0, 1), DAY, days, "month", "sum");
  assert.deepEqual(m.values, [31, 29]);
});

test("series.resample: hourly rain stored by handle to daily totals, said in the reply and kept as a series", async () => {
  const session = await ctx.store.createSession();
  // Two whole days and two hours of a third, with one missing hour on the second.
  const values = Array.from({ length: 50 }, (_, i) => (i === 30 ? null : i % 24 < 12 ? 1 : 0.5));
  const handle = await store(session, hours(Date.UTC(2024, 5, 1), values), "mm", "precipitation_amount", "PT1H");
  const { r, values: days } = await ok("series.resample", { params: { step: "P1D", how: "sum" }, data: handle }, session);
  assert.deepEqual(days, [["2024-06-01T00:00:00Z", 18], ["2024-06-02T00:00:00Z", null], ["2024-06-03T00:00:00Z", null]]);
  const d = struct(r).descriptor;
  assert.deepEqual([d.kind, d.units, d.standard_name, d.derived_from, d.temporal.step], ["timeseries", "mm", "precipitation_amount", [handle], "P1D"]);
  assert.match(r.content[0].text, /3 value\(s\), each the sum of the PT1H values/);
  assert.match(r.content[0].text, /2 step\(s\) short of a value they should hold are missing/);
  assert.deepEqual(struct(r).incomplete, 2);
});

test("series.resample: a value stamped at the end of its hour counts in the day the hour began in", async () => {
  // AORC's 01:00 is the hour from 00:00; its 00:00 the next day's is the last hour of the day before.
  const pairs = hours(Date.UTC(2024, 5, 1, 1), Array.from({ length: 48 }, (_, i) => (i < 24 ? 1 : 2)));
  const { values: start } = await ok("series.resample", { params: { step: "P1D", how: "sum" }, data: pairs });
  // Read as the start of each hour, the first day lacks its first hour and the third has one.
  assert.deepEqual(start.map((p) => p[1]), [null, 47, null]);
  const { values: end } = await ok("series.resample", { params: { step: "P1D", how: "sum", stamp: "end" }, data: pairs });
  assert.deepEqual(end, [["2024-06-01T00:00:00Z", 24], ["2024-06-02T00:00:00Z", 48]]);
});

test("series.resample: mean, min and max, three-hour steps, months and years", async () => {
  const pairs = hours(Date.UTC(2024, 5, 1), [1, 2, 3, 4, 5, 6]);
  const by = async (params: Record<string, unknown>) => (await ok("series.resample", { params, data: pairs })).values.map((p) => p[1]);
  assert.deepEqual(await by({ step: "PT3H" }), [2, 5]);
  assert.deepEqual(await by({ step: "PT3H", how: "min" }), [1, 4]);
  assert.deepEqual(await by({ step: 10800, how: "max" }), [3, 6]);
  const daily: [string, number][] = Array.from({ length: 366 + 365 }, (_, i) => [new Date(Date.UTC(2024, 0, 1) + i * DAY).toISOString().slice(0, 10), 1]);
  const months = (await ok("series.resample", { params: { step: "P1M", how: "sum" }, data: daily })).values;
  assert.equal(months.length, 24);
  assert.deepEqual([months[1], months[13]], [["2024-02-01T00:00:00Z", 29], ["2025-02-01T00:00:00Z", 28]]);
  const years = (await ok("series.resample", { params: { step: "P1Y", how: "sum" }, data: daily })).values;
  assert.deepEqual(years, [["2024-01-01T00:00:00Z", 366], ["2025-01-01T00:00:00Z", 365]]);
});

test("series.resample: what cannot be done is refused in words", async () => {
  const pairs = hours(Date.UTC(2024, 5, 1), [1, 2, 3, 4, 5, 6]);
  const refused = async (inputs: Record<string, unknown>, re: RegExp) => {
    const r = await invoke("series.resample", inputs);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, re);
  };
  await refused({ data: pairs }, /params\.step is required/);
  await refused({ params: { step: "daily" }, data: pairs }, /params\.step must be a step such as 'PT1H'/);
  await refused({ params: { step: "PT1H" }, data: pairs }, /must be a whole number of the series' step, PT1H, and longer/);
  await refused({ params: { step: "PT90M" }, data: pairs }, /must be a whole number of the series' step/);
  await refused({ params: { step: "P1D", how: "median" }, data: pairs }, /params\.how must be one of sum, mean, min, max/);
  await refused({ params: { step: "P1D", stamp: "middle" }, data: pairs }, /params\.stamp must be 'start' or 'end'/);
  await refused({ params: { step: "P1D" }, data: [1, 2, 3] }, /data must be a series with times/);
  await refused({ params: { step: "P1D" }, data: [pairs[1], pairs[0], pairs[2]] }, /not in time order/);
  await refused({ params: { step: "P1D" }, data: [...pairs, ["2024-06-01T06:30:00Z", 1]] }, /is not on that step/);
});

test("series.join: years fetched apart made one record, the first kept where they share a time, breaks and units said", async () => {
  const session = await ctx.store.createSession();
  const day = (i: number) => new Date(Date.UTC(2024, 0, 1) + i * DAY).toISOString().slice(0, 10);
  const a = await store(session, [[day(0), 1], [day(1), 2], [day(2), 3]], "mm", "precipitation_amount", "P1D");
  const b = await store(session, [[day(2), 30], [day(3), 4], [day(4), 5]], "mm", "precipitation_amount", "P1D");
  const { r, values } = await ok("series.join", { data: [a, b] }, session);
  assert.deepEqual(values.map((p) => p[1]), [1, 2, 3, 4, 5]);
  const d = struct(r).descriptor;
  assert.deepEqual([d.kind, d.units, d.standard_name, d.temporal.step, [...d.derived_from].sort()], ["timeseries", "mm", "precipitation_amount", "P1D", [a, b].sort()]);
  assert.match(r.content[0].text, /1 time\(s\) were in more than one series: the first series given keeps each, and at 1 the values differed/);

  // A break, and another unit: both said, and the units unknown.
  const c = await store(session, [[day(10), 7], [day(11), 8]], "in", "precipitation_amount", "P1D");
  const { r: r2, values: v2 } = await ok("series.join", { data: [a, c] }, session);
  assert.equal(v2.length, 5);
  assert.match(r2.content[0].text, /1 break\(s\) between its times, the longest from 2024-01-03T00:00:00Z to 2024-01-11T00:00:00Z/);
  assert.match(r2.content[0].text, /different units \(mm, in\): joined as given, and the result's units are unknown/);
  assert.notEqual(struct(r2).descriptor.units, "mm");

  // Pairs given inline join as well; one series is refused.
  const { values: v3 } = await ok("series.join", { data: [[[day(1), 9]], [[day(0), 8]]] });
  assert.deepEqual(v3.map((p) => p[1]), [8, 9]);
  const one = await invoke("series.join", { data: [[[day(0), 1]]] });
  assert.equal(one.isError, true);
  assert.match(one.content[0].text, /data must be a list of two or more series/);
});

test("joined then resampled: the record a daily model reads from hourly forcing fetched a day a call", async () => {
  const session = await ctx.store.createSession();
  const one = await store(session, hours(Date.UTC(2024, 5, 1), Array(24).fill(0.5)), "mm", "precipitation_amount", "PT1H");
  const two = await store(session, hours(Date.UTC(2024, 5, 2), Array(24).fill(1)), "mm", "precipitation_amount", "PT1H");
  const joined = struct((await ok("series.join", { data: [one, two] }, session)).r).descriptor.handle;
  const { values } = await ok("series.resample", { params: { step: "P1D", how: "sum" }, data: joined }, session);
  assert.deepEqual(values, [["2024-06-01T00:00:00Z", 12], ["2024-06-02T00:00:00Z", 24]]);
});
