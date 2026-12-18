// The stats functions on stored series: a statistic says what it is a statistic
// of, and a series comes back as a series on the same times. Against answers from outside the
// code:
//   A  values worked by hand, and the ones R prints for 1:5 and 1:10
//   C  properties that must hold: a result sits on the date it belongs to, nothing shifts at a gap
// Every call goes through invoke_analysis_function, as a client's would.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../../src/context.ts";
import { createServer } from "../../src/server.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "wsstats-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "wsstats-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

const day = (i: number): string => `2024-06-${String(i + 1).padStart(2, "0")}`;

/** A stored daily discharge series from 1 June 2024, and the session it is in. */
async function storeDaily(values: (number | null)[]): Promise<{ handle: string; session: string }> {
  const session = await ctx.store.createSession();
  const series = values.map((v, i) => [day(i), v]);
  const put = await ctx.store.put(session, series, {
    kind: "timeseries", units: "m3/s", standard_name: "discharge",
    temporal: { start: day(0), end: day(values.length - 1), step: "P1D" }, forceHandle: true,
  });
  return { handle: put.kind === "handle" ? put.descriptor.handle : "", session };
}

async function reply(fn: string, inputs: Record<string, unknown>, session?: string): Promise<any> {
  const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: `hydrolang:analyze.${fn}`, inputs, ...(session ? { session } : {}) } });
  assert.ok(!r.isError, `${fn}: ${r.content?.[0]?.text}`);
  return r;
}
/** The value a function returns, read back from the store when it was not sent inline. */
async function call(fn: string, inputs: Record<string, unknown>, session?: string): Promise<any> {
  const s = (await reply(fn, inputs, session)).structuredContent;
  return s.kind === "inline" ? s.value : await ctx.store.get(s.descriptor.handle);
}
async function refused(fn: string, inputs: Record<string, unknown>): Promise<string> {
  const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: `hydrolang:analyze.${fn}`, inputs } });
  assert.equal(r.isError, true, `${fn} should have been refused`);
  return r.content[0].text;
}
const near = (got: number, want: number, tolerance: number, what: string): void =>
  assert.ok(Math.abs(got - want) <= tolerance, `${what}: got ${got}, want ${want} ± ${tolerance}`);
const allNear = (got: (number | null)[], want: (number | null)[], tolerance: number, what: string): void => {
  assert.equal(got.length, want.length, `${what}: ${got.length} values, want ${want.length}`);
  got.forEach((g, i) => (want[i] === null || g === null ? assert.equal(g, want[i], `${what}[${i}]`) : near(g, want[i]!, tolerance, `${what}[${i}]`)));
};

// ---- one number from a stored series ----

test("a statistic of a stored series says how many values it is of, how many were missing, and its units", async () => {
  const { handle, session } = await storeDaily([10, 20, null, 30, 40]);
  const mean = await reply("stats.mean", { data: handle }, session);
  assert.equal(mean.structuredContent.value, 25);
  assert.match(mean.content[0].text, /From 4 value\(s\) \(1 missing\), in m3\/s\./);
  assert.deepEqual([mean.structuredContent.n, mean.structuredContent.missing, mean.structuredContent.units], [4, 1, "m3/s"]);
  // The variance is in the square of the units; a correlation or a test statistic has none.
  assert.match((await reply("stats.variance", { data: handle }, session)).content[0].text, /in \(m3\/s\)²\./);
  const acf = await reply("stats.autoCorrelation", { params: { lag: 1 }, data: handle }, session);
  assert.match(acf.content[0].text, /From 4 value\(s\) \(1 missing\)\./);
  assert.equal(acf.structuredContent.units, undefined);
  for (const fn of ["stats.sum", "stats.median", "stats.min", "stats.max", "stats.stddev", "stats.basicstats"]) {
    assert.match((await reply(fn, { data: handle }, session)).content[0].text, /From 4 value\(s\) \(1 missing\), in m3\/s\./, fn);
  }
  // With nothing missing the count is all it says of that; numbers sent inline are in front of the caller already.
  const whole = await storeDaily([1, 2, 3]);
  assert.match((await reply("stats.max", { data: whole.handle }, whole.session)).content[0].text, /From 3 value\(s\), in m3\/s\./);
  const inline = await reply("stats.mean", { data: [10, 20, 30] });
  assert.doesNotMatch(inline.content[0].text, /From 3 value/);
  assert.equal(inline.structuredContent.n, undefined);
});

test("quantile takes a list of probabilities (A: R's quantile(1:10))", async () => {
  // quantile(1:10, c(0.1, 0.5, 0.9)) in R: 1.9, 5.5, 9.1.
  const values = [7, 2, 9, 4, 1, 10, 3, 8, 5, 6];
  allNear(await call("stats.quantile", { params: { q: [0.1, 0.5, 0.9] }, data: values }), [1.9, 5.5, 9.1], 1e-12, "quantiles");
  near(await call("stats.quantile", { params: { q: 0.25 }, data: values }), 3.25, 1e-12, "the lower quartile");
  assert.deepEqual(await call("stats.quantile", { params: { q: [0, 1] }, data: values }), [1, 10]);
  // A stored series: the missing value is left out, and the reply gives the units.
  const { handle, session } = await storeDaily([10, 20, null, 30, 40]);
  const stored = await reply("stats.quantile", { params: { q: [0.5, 1] }, data: handle }, session);
  assert.deepEqual(stored.structuredContent.value, [25, 40]);
  assert.match(stored.content[0].text, /From 4 value\(s\) \(1 missing\), in m3\/s\./);
  assert.match(await refused("stats.quantile", { params: { q: 1.5 }, data: values }), /q must be from 0 to 1, not 1.5/);
});

// ---- a series in, a series out ----

test("the moving averages, differencing and standardize keep one value per input value (A: by hand)", async () => {
  // Means of 3: (1+2+3)/3 = 2 sits on the third value, or on the second when centred.
  assert.deepEqual(await call("stats.simpleMovingAverage", { params: { windowSize: 3 }, data: [1, 2, 3, 4, 5, 6] }), [null, null, 2, 3, 4, 5]);
  assert.deepEqual(await call("stats.simpleMovingAverage", { params: { windowSize: 3, align: "centre" }, data: [1, 2, 3, 4, 5, 6] }), [null, 2, 3, 4, 5, null]);
  // A window that holds a missing value has no mean; the ones after it are where they belong.
  assert.deepEqual(await call("stats.simpleMovingAverage", { params: { windowSize: 2 }, data: [1, 2, null, 4, 5, 6] }), [null, 1.5, null, null, 4.5, 5.5]);
  // 0.5 × 20 + 0.5 × 10 = 15, then 0.5 × 30 + 0.5 × 15 = 22.5. A gap is null and the average carries on: 0.5 × 40 + 0.5 × 22.5.
  assert.deepEqual(await call("stats.exponentialMovingAverage", { params: { alpha: 0.5 }, data: [10, 20, 30, null, 40] }), [10, 15, 22.5, null, 31.25]);
  assert.deepEqual(await call("stats.differencing", { params: { lag: 1 }, data: [1, 4, 9, 16] }), [null, 3, 5, 7]);
  assert.deepEqual(await call("stats.differencing", { params: { lag: 2 }, data: [1, 4, 9, null, 25, 36] }), [null, null, 8, null, 16, null]);
  // order is how many times the series is differenced (decided 2026-10-06): the second difference of squares is 2.
  assert.deepEqual(await call("stats.differencing", { params: { order: 2 }, data: [1, 4, 9, 16] }), [null, null, 2, 2]);
  assert.deepEqual(await call("stats.differencing", { params: { lag: 2, order: 2 }, data: [1, 4, 9, 16, 25, 36] }), [null, null, null, null, 8, 8]);
  assert.deepEqual(await call("stats.differencing", { data: [1, 4, 9, 16] }), [null, 3, 5, 7]);
  // Mean 5; population standard deviation 2, sample one √(32/7).
  assert.deepEqual(await call("stats.standardize", { params: { population: true }, data: [2, 4, 4, 4, 5, 5, 7, 9] }), [-1.5, -0.5, -0.5, -0.5, 0, 0, 1, 2]);
  const sd = Math.sqrt(32 / 7);
  allNear(await call("stats.standardize", { data: [2, 4, 4, 4, 5, 5, 7, 9] }), [-3, -1, -1, -1, 0, 0, 2, 4].map((v) => v / sd), 1e-12, "z with the sample standard deviation");
  // Other layouts come back as they came.
  assert.deepEqual(await call("stats.differencing", { data: [["a", "b", "c"], [1, 4, 9]] }), [["a", "b", "c"], [null, 3, 5]]);
  assert.match(await refused("stats.simpleMovingAverage", { params: { windowSize: 4, align: "centre" }, data: [1, 2, 3, 4, 5] }), /needs an odd windowSize/);
  assert.match(await refused("stats.standardize", { data: [3, 3, 3] }), /every value is the same/);
});

test("a stored series comes back as a stored series on the same dates, with what was done to it (C)", async () => {
  const flows = [10, 12, 14, null, 18, 20, 22, 24];
  const { handle, session } = await storeDaily(flows);

  const smoothed = await reply("stats.simpleMovingAverage", { params: { windowSize: 3 }, data: handle }, session);
  const d = smoothed.structuredContent.descriptor;
  assert.deepEqual([d.kind, d.units, d.standard_name, d.temporal.step], ["timeseries", "m3/s", "discharge", "P1D"]);
  assert.deepEqual(d.derived_from, [handle]);
  assert.match(d.method, /3-value moving average/);
  assert.match(smoothed.content[0].text, /Moving average over 3 values, each placed on the last value of its window\. 3 of 8 values; 5 are null/);
  // Each mean is on the last day of its window: 12 for 1 to 3 June, 20 for 5 to 7 June. The
  // three windows that hold 4 June have none. HydroLang's closed the gap up and gave 6 values with no dates.
  assert.deepEqual((await ctx.store.get(d.handle)) as any, [
    [day(0), null], [day(1), null], [day(2), 12], [day(3), null], [day(4), null], [day(5), null], [day(6), 20], [day(7), 22],
  ]);

  const changes = await reply("stats.differencing", { data: handle }, session);
  assert.equal(changes.structuredContent.descriptor.units, "m3/s");
  assert.deepEqual(((await ctx.store.get(changes.structuredContent.descriptor.handle)) as any[]).map((p: any) => p[1]), [null, 2, 2, null, null, 2, 2, 2]);

  // A z-score has no units and is no longer a discharge: it is a series of standardized anomalies, on the same dates.
  const z = await reply("stats.standardize", { data: handle }, session);
  const zd = z.structuredContent.descriptor;
  assert.deepEqual([zd.kind, zd.units, zd.standard_name, zd.temporal.step, zd.derived_from], ["timeseries", "1", "standardized_anomaly", "P1D", [handle]]);
  const scores = (await ctx.store.get(z.structuredContent.descriptor.handle)) as any[];
  assert.deepEqual([scores[3], scores.length], [[day(3), null], 8]);
  near(scores.reduce((s: number, p: any) => s + (p[1] ?? 0), 0), 0, 1e-9, "the z-scores sum to 0");

  // The result can be handed straight to the next function.
  const ema = await reply("stats.exponentialMovingAverage", { params: { alpha: 0.5 }, data: d.handle }, session);
  assert.equal(ema.structuredContent.descriptor.kind, "timeseries");
  assert.deepEqual(ema.structuredContent.descriptor.derived_from, [d.handle]);
});

// ---- statistics that depend on position ----

test("autoCorrelation and partialAutoCorrelation take a list of lags, and do not shift at a gap (A: R's acf(1:5) and pacf(1:5))", async () => {
  // acf(1:5) in R: 1, 0.4, −0.1, −0.4, −0.4. By hand, about a mean of 3 and a spread of 10:
  // lag 1 is (2 + 0 + 0 + 2)/10, lag 2 is (0 − 1 + 0)/10.
  allNear(await call("stats.autoCorrelation", { params: { lag: [0, 1, 2, 3, 4] }, data: [1, 2, 3, 4, 5] }), [1, 0.4, -0.1, -0.4, -0.4], 1e-12, "autocorrelations");
  near(await call("stats.autoCorrelation", { params: { lag: 1 }, data: [1, 2, 3, 4, 5] }), 0.4, 1e-12, "one lag");
  // pacf(1:5) in R: 0.4, −0.310. Lag 2 is (r2 − r1²)/(1 − r1²) = (−0.1 − 0.16)/0.84.
  allNear(await call("stats.partialAutoCorrelation", { params: { lag: [1, 2] }, data: [1, 2, 3, 4, 5] }), [0.4, -0.26 / 0.84], 1e-12, "partial autocorrelations");
  near(await call("stats.partialAutoCorrelation", { params: { lag: 0 }, data: [1, 2, 3, 4, 5] }), 1, 1e-12, "lag 0");

  // 1, 2, gap, 4, 5, as R's acf(c(1, 2, NA, 4, 5), na.action = na.pass) computes it: the mean is
  // 3 and the variance 10/4. One step apart only (1, 2) and (4, 5) are both there: their sum 4
  // over (2 pairs + 1), over 2.5, is 0.5333. With the gap closed up, (2, 4) would count as
  // neighbours: 0.3. The first version here divided by the whole sum of squares, 0.4, which
  // pulls every lag towards 0 at a gap (an independent review, 2026-10-06).
  near(await call("stats.autoCorrelation", { params: { lag: 1 }, data: [1, 2, null, 4, 5] }), 4 / 3 / 2.5, 1e-12, "lag 1 across a gap");
  const { handle, session } = await storeDaily([1, 2, null, 4, 5]);
  const stored = await reply("stats.autoCorrelation", { params: { lag: [1, 3] }, data: handle }, session);
  // Three steps apart: (1, 4) and (2, 5), (−2 × 1 + −1 × 2) = −4, over (2 + 3), over 2.5: −0.32.
  allNear(stored.structuredContent.value, [4 / 3 / 2.5, -0.32], 1e-12, "a stored series with a gap");
  assert.match(await refused("stats.autoCorrelation", { data: [1, 2, 3] }), /params.lag is required/);
  assert.match(await refused("stats.autoCorrelation", { params: { lag: 5 }, data: [1, 2, 3] }), /a lag must be a whole number from 0 to one less/);
});

test("seasonalDecompose refuses a series with gaps, which would move the seasons (C)", async () => {
  const data = [1, 2, 3, 4, 2, 3, null, 5, 3, 4, 5, 6];
  assert.match(await refused("stats.seasonalDecompose", { params: { period: 4 }, data }), /missing values.*Fill them first/);
  // A stored series with none is decomposed as before.
  const { handle, session } = await storeDaily([1, 2, 3, 4, 2, 3, 4, 5, 3, 4, 5, 6]);
  const [observed, trend] = await call("stats.seasonalDecompose", { params: { period: 4 }, data: handle }, session);
  assert.deepEqual([observed.length, trend[0], trend[2]], [12, null, 2.625]);
});

test("what another function gives is not listed, and can still be called", async () => {
  const listed: any = await client.callTool({ name: "list_analysis_functions", arguments: { filter: "Kolmogorov" } });
  assert.deepEqual(listed.structuredContent.functions.map((f: any) => f.id), ["hydrolang:analyze.stats.KS_computePValue"]);
  near(await call("stats.computeD", { data: { sampleA: [1, 2, 3, 4], sampleB: [3, 4, 5, 6] } }), 0.5, 1e-12, "D of two shifted samples");
  near(await call("stats.logSeriesDist", { params: { probSuccess: 0.5 }, args: { trials: 1 } }), 0.5 / Math.LN2, 1e-9, "log-series mass");
});

test("spiCompute on a stored series is a stored series of the index, each value on the last day of its window (C)", async () => {
  // Forty days of rain from a fixed sequence, with dry days among them.
  let state = 3;
  const next = (): number => (state = (state * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const rain = Array.from({ length: 40 }, () => (next() < 0.3 ? 0 : Math.round(20 * next() * 10) / 10));
  const session = await ctx.store.createSession();
  const dates = rain.map((_, i) => new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10));
  const put = await ctx.store.put(session, rain.map((v, i) => [dates[i], v]), {
    kind: "timeseries", units: "mm", standard_name: "precipitation", temporal: { start: dates[0], end: dates[39], step: "P1D" }, forceHandle: true,
  });
  const handle = put.kind === "handle" ? put.descriptor.handle : "";
  const r = await reply("hydro.spiCompute", { params: { scale: 3 }, data: handle }, session);
  const d = r.structuredContent.descriptor;
  assert.deepEqual([d.kind, d.units, d.standard_name, d.temporal.start, d.temporal.end, d.derived_from], ["timeseries", "1", "standardized_precipitation_index", dates[2], dates[39], [handle]]);
  const stored = (await ctx.store.get(d.handle)) as any[];
  // The same numbers as the plain values give, on the dates their windows end.
  const plain: number[] = await call("hydro.spiCompute", { params: { scale: 3 }, data: rain });
  assert.deepEqual(stored.map((p) => p[0]), dates.slice(2));
  assert.deepEqual(stored.map((p) => p[1]), plain);
});
