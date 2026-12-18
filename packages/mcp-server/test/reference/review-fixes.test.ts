// The faults an independent review found on 2026-10-06, each against an answer from outside the
// code:
//   A  values worked by hand, or counted (the exact Kolmogorov-Smirnov p-values are counts of
//      lattice paths)
//   C  properties that must hold: a refusal where a call used to give a wrong answer quietly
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
let session: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "review-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "review-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
  session = await ctx.store.createSession();
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

const day = (i: number): string => new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
const month = (i: number): string => new Date(Date.UTC(2024, i, 1)).toISOString().slice(0, 10);

async function store(times: string[], values: (number | null)[], meta: { units: string; standard_name: string; step: string; method?: string }): Promise<string> {
  const put = await ctx.store.put(session, times.map((t, i) => [t, values[i]]), {
    kind: "timeseries", units: meta.units, standard_name: meta.standard_name, ...(meta.method ? { method: meta.method } : {}),
    temporal: { start: times[0], end: times[times.length - 1], step: meta.step }, forceHandle: true,
  });
  return put.kind === "handle" ? put.descriptor.handle : "";
}
async function raw(id: string, inputs: Record<string, unknown>): Promise<any> {
  return client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs, session } });
}
async function call(fn: string, inputs: Record<string, unknown>): Promise<any> {
  const id = fn.startsWith("hydromcp:") ? fn : `hydrolang:analyze.${fn}`;
  const r: any = await raw(id, inputs);
  assert.ok(!r.isError, `${fn}: ${r.content?.[0]?.text}`);
  const s = r.structuredContent;
  return s.kind === "inline" ? s.value : await ctx.store.get(s.descriptor.handle);
}
async function refused(fn: string, inputs: Record<string, unknown>): Promise<string> {
  const id = fn.startsWith("hydromcp:") ? fn : `hydrolang:analyze.${fn}`;
  const r: any = await raw(id, inputs);
  assert.equal(r.isError, true, `${fn} should have been refused: ${r.content?.[0]?.text}`);
  return r.content[0].text;
}
async function describe(id: string): Promise<string> {
  const r: any = await client.callTool({ name: "describe_analysis_function", arguments: { id } });
  return r.content[0].text;
}
const near = (got: number, want: number, tolerance: number, what: string): void =>
  assert.ok(Math.abs(got - want) <= tolerance, `${what}: got ${got}, want ${want} ± ${tolerance}`);

// ---- stats ----

test("Kolmogorov-Smirnov: the exact p for small samples, counted by hand (A)", async () => {
  // n = m = 3, fully separated: D = 1, reached by 2 of the C(6, 3) = 20 orderings. p = 0.1, and at
  // 0.05 the test cannot reject. The approximation gave 0.033 and rejected.
  const [p3, d3] = await call("stats.KS_computePValue", { data: [[1, 2, 3], [4, 5, 6]] });
  assert.equal(d3, 1);
  near(p3, 2 / 20, 1e-12, "p, n = m = 3");
  assert.equal(await call("stats.KS_rejectAtAlpha", { params: { alpha: 0.05 }, data: [[1, 2, 3], [4, 5, 6]] }), false);
  // n = m = 5, D = 0.8: by reflection, 10 of the C(10, 5) = 252 paths touch each side: p = 20/252.
  const [p5, d5] = await call("stats.KS_computePValue", { data: [[1, 2, 3, 4, 5], [5.5, 6, 7, 8, 1.5]] });
  near(d5, 0.8, 1e-12, "D");
  near(p5, 20 / 252, 1e-12, "p, n = m = 5");
  assert.match(await refused("stats.KS_rejectAtAlpha", { data: [[1, 2, 3], [4, 5, 6]] }), /alpha is required/);
});

test("andersonDarling: a long series that is plainly not normal is significant (C, and R's cap)", async () => {
  // 2,000 daily values, most of them 0: R's nortest gives p 3.7e-24. HydroLang's formula, kept at
  // first, turned back up and gave null and 'not significant'.
  const values = Array.from({ length: 2000 }, (_, i) => (i % 5 === 0 ? 10 + (i % 7) : 0));
  const r = await call("stats.andersonDarling", { data: values });
  assert.ok(r.A2_adj > 300, `A* ${r.A2_adj}`);
  assert.equal(r.p, 3.7e-24);
  assert.equal(r.significant, true);
});

test("gapfiller fills with our gapremoval, refuses colliding times; timegaps reads a stored series (A: by hand)", async () => {
  // Our gapremoval keeps 9999, a real value unless listed as a gap, and fills in a straight line.
  assert.deepEqual(await call("stats.gapfiller", { params: { type: "data" }, data: [100, 9999, 120] }), [100, 9999, 120]);
  assert.deepEqual(await call("stats.gapfiller", { params: { type: "data" }, data: [10, null, null, 16] }), [10, 12, 14, 16]);
  assert.match(await refused("stats.gapfiller", { params: { timestep: 60 }, data: [[0, 10, 60, 120], [1, 2, 3, 4]] }), /fall on the same step/);
  // A date alone stays a date alone.
  assert.deepEqual(await call("stats.gapfiller", { params: { timestep: 1440 }, data: [[day(0), day(2)], [1, 3]] }), [[day(0), day(1), day(2)], [1, null, 3]]);

  // A stored daily series with 3 January missing: one gap of one step.
  const handle = await store([day(0), day(1), day(3), day(4)], [1, 2, 3, 4], { units: "mm", standard_name: "precipitation", step: "P1D" });
  assert.deepEqual(await call("stats.timegaps", { params: { timestep: 1440 }, data: handle }), [{ after: day(1), before: day(3), minutes: 2880, missing: 1 }]);
  // No gap is an empty list, which HydroLang's returned as nothing and broke the reply on.
  assert.deepEqual(await call("stats.timegaps", { params: { timestep: 60 }, data: [0, 60, 120, 180] }), []);
});

test("sum, mean, median, min and max read series, and min and max take long ones (A: by hand)", async () => {
  assert.equal(await call("stats.sum", { data: ["1", "2", "3"] }), 6);
  assert.equal(await call("stats.mean", { data: [1, null, 3] }), 2);
  assert.equal(await call("stats.mean", { data: [["2024-01-01", 1], ["2024-01-02", 3]] }), 2);
  // Two arrays [times, values] with numeric times: the values, not the times.
  assert.equal(await call("stats.median", { data: [[0, 60, 120], [5, 6, 7]] }), 6);
  assert.equal(await call("stats.max", { data: [[0, 1], [60, null], [120, 3]] }), 3);
  const long = Array.from({ length: 200000 }, (_, i) => (i * 7919) % 200003);
  assert.equal(await call("stats.max", { data: long }), long.reduce((m, v) => (v > m ? v : m), -Infinity));
  assert.equal(await call("stats.min", { data: long }), 0);
  assert.match(await refused("stats.mean", { data: [] }), /no values/);
});

test("bootstrap resamples the sample statistics, within limits; the random functions check their inputs (C)", async () => {
  const data = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const r = await call("stats.bootstrap", { params: { statistic: "stddev", iterations: 200, seed: 5 }, data });
  // The original statistic is the sample standard deviation, as stats.stddev gives it: 3.0277.
  near(r.originalStat, await call("stats.stddev", { data }), 1e-12, "original statistic");
  assert.ok(r.ci[0] <= r.originalStat && r.originalStat <= r.ci[1] + 1, `interval ${r.ci}`);
  assert.deepEqual(await call("stats.bootstrap", { params: { statistic: "stddev", iterations: 200, seed: 5 }, data }), r);
  assert.match(await refused("stats.bootstrap", { params: { statistic: "MK" }, data }), /statistic must be one of/);
  // No upper limit but the memory (until 2026-10-15, 10 to 100,000): one resample has no interval.
  assert.match(await refused("stats.bootstrap", { params: { iterations: 1 }, data }), /iterations must be a whole number of 2 or more/);
  assert.match(await refused("stats.bootstrap", { params: { iterations: 1e12 }, data }), /needs about .* GB of memory, and this server has .* GB free/);
  assert.match(await refused("stats.poissonProcess", { params: { lambda: -1, timeFrame: 10 } }), /above 0/);
  assert.match(await refused("stats.runMarkovChainMonteCarlo", { data: { initialState: 0, transitionMatrix: [[0.1, 0.1], [0.5, 0.5]] } }), /row 0 .* does not sum to 1/);
  assert.match(await refused("stats.multinomialDistribution", { params: { probabilities: [0.5, -0.5], n: 3 } }), /0 or more/);
});

test("MK gives Sen's slope at any length the memory holds (C)", async () => {
  // Over 3,000 values the slope was null, which the declared output (a number) then refused: every
  // MK of a long daily record failed (found by the client tests, 2026-10-15).
  const rising = Array.from({ length: 3500 }, (_, i) => 2 * i + (i % 7));
  const r = await call("stats.MK", { data: rising });
  near(r.slope, 2, 0.01, "slope");
  assert.equal(r.trend, "increasing");
});

test("the tests and the regression refuse what they used to misread (C)", async () => {
  assert.match(await refused("stats.tTest", { data: { sample1: [1, 2, 3, 4], sample2: [10, 11, 12, 13] } }), /sample2 was sent with no type/);
  assert.match(await refused("stats.regression", { data: { X: [[1], [null], [3], [4], [5]], y: [2, 4, 6, 8, 10] } }), /observation 1 has a missing value/);
  assert.match(await refused("stats.regression", { data: { X: [[1, 2], [3]], y: [1, 2] } }), /same number of predictors/);
  assert.match(await refused("stats.multiregression", { data: { X: [[1], [2]] } }), /needs X, .* and Y/);
  // A lowercase y is read as Y since 2026-10-15 (gateway/placement.ts), and the reply says so.
  assert.deepEqual(await call("stats.multiregression", { data: { X: [[1], [2], [3], [4]], y: [[2, 4, 6, 8]] } }), [[0, 2]]);
});

test("efficiencies keeps small errors, correlation matches series on time, fastFourier refuses a gap (A: by hand)", async () => {
  // Observed 1e-4 ... 4e-4, modeled 10% higher: RMSE = 0.1 × √((1 + 4 + 9 + 16)/4) × 1e-4 = 2.739e-5.
  const observed = [1e-4, 2e-4, 3e-4, 4e-4];
  const scores = await call("stats.efficiencies", { data: [observed, observed.map((v) => v * 1.1)] });
  near(scores.RMSE, 0.1 * Math.sqrt(30 / 4) * 1e-4, 1e-12, "RMSE");
  near(scores.bias, 0.25e-4, 1e-12, "bias");
  // Two series dated 1–4 and 2–5 January share three days, on which the values rise together.
  const a = [[day(0), 5], [day(1), 1], [day(2), 2], [day(3), 3]];
  const b = [[day(1), 10], [day(2), 20], [day(3), 30], [day(4), 0]];
  near(await call("stats.correlation", { data: { set1: a, set2: b } }), 1, 1e-12, "r on the shared days");
  assert.match(await refused("stats.fastFourier", { data: [1, null, -1, 0] }), /missing values/);
});

// ---- the gateway's own functions ----

test("frequency.analysis refuses a daily series and fits low flows from below (A: by hand, C)", async () => {
  const daily = await store(Array.from({ length: 30 }, (_, i) => day(i)), Array.from({ length: 30 }, (_, i) => 10 + i), { units: "m3/s", standard_name: "discharge", step: "P1D" });
  assert.match(await refused("hydromcp:frequency.analysis", { data: daily }), /step of P1D.*annualExtrema/);
  // Annual minima: the 10-year low flow is below the median and the 2-year one, where a fit of
  // maxima would put it above.
  const minima = [3.1, 2.4, 4.0, 2.9, 3.6, 1.8, 3.3, 2.7, 4.4, 2.2, 3.0, 2.6];
  const low = await call("hydromcp:frequency.analysis", { params: { extreme: "min", distribution: "lognormal", returnPeriods: [2, 10] }, data: minima });
  const [two, ten] = low.quantiles;
  assert.ok(ten.estimate < two.estimate, `10-year ${ten.estimate} below 2-year ${two.estimate}`);
  // Lognormal by moments of ln x: the 2-year minimum is the median, e^(mean of ln x).
  near(two.estimate, Math.exp(minima.reduce((s, v) => s + Math.log(v), 0) / minima.length), 1e-6, "2-year minimum");
  assert.equal(low.extreme, "min");
  // A stored series of annual minima says so itself.
  const stored = await store(minima.map((_, i) => String(2000 + i)), minima, { units: "m3/s", standard_name: "discharge", step: "P1Y", method: "annual minimum" });
  assert.equal((await call("hydromcp:frequency.analysis", { params: { distribution: "lognormal", returnPeriods: [10] }, data: stored })).extreme, "min");
  assert.match(await refused("hydromcp:frequency.analysis", { params: { extreme: "min", distribution: "gumbel" }, data: minima }), /distribution of maxima/);
  assert.match(await refused("hydromcp:frequency.analysis", { params: { returnPeriods: [0.5] }, data: minima }), /above 1/);
  assert.equal((await call("hydromcp:frequency.analysis", { params: { returnPeriods: 10 }, data: minima })).quantiles.length, 1);
});

test("annualExtrema reads millisecond times and gives the count of each year in the reply (C)", async () => {
  // Three rows: two rows of two numbers could as well be two columns.
  const r: any = await raw("hydromcp:series.annualExtrema", { params: { waterYear: "true" }, data: [[Date.UTC(2020, 11, 1), 5], [Date.UTC(2021, 0, 1), 7], [Date.UTC(2021, 9, 2), 4]] });
  assert.ok(!r.isError, r.content[0].text);
  // 1 December 2020 and 1 January 2021 are in water year 2021; 2 October 2021 begins 2022.
  assert.deepEqual(r.structuredContent.value, [["2021", 7], ["2022", 4]]);
  assert.deepEqual(r.structuredContent.byPeriod, { 2021: 2, 2022: 1 });
  // How many is the caller's (until 2026-10-15 at most 1,000,000, fewer for a large rate): only
  // more than the memory holds is refused, saying how much there is.
  assert.match(await refused("hydromcp:distribution.sample", { params: { distribution: "poisson", parameters: { rate: 3 }, n: 1e12 } }), /needs about .* GB of memory, and this server has .* GB free .*draw fewer/);
});

// ---- hydro ----

test("a stored input in units the method does not take is warned of, and used as given (C)", async () => {
  // Refused from 2026-10-06 to 2026-10-15 ("Convert it first."), which left a caller nowhere to
  // go: no listed function converts a series. The rule of 2026-10-14 is to warn.
  const said = (r: any): string => `${r.content.map((p: any) => p.text).join(" ")} ${JSON.stringify(r.structuredContent ?? {})}`;
  const months = Array.from({ length: 12 }, (_, i) => month(i));
  const fahrenheit = await store(months, [28, 32, 41, 52, 61, 70, 75, 73, 66, 54, 43, 32], { units: "degF", standard_name: "air_temperature", step: "P1M" });
  const et = await raw("hydrolang:analyze.hydro.ETThornthwaite", { params: { latitude: 40 }, data: { temperature: fahrenheit } });
  assert.equal(et.isError, undefined, said(et));
  assert.match(et.structuredContent.notes[0], /stored temperature is in degF, and the method takes degC\. Its values were used as given, not converted/);
  const inches = await store([day(0), day(1), day(2)], [0.5, 0, 1.2], { units: "in", standard_name: "precipitation", step: "P1D" });
  // Refused for something else, the call still says the units were wrong.
  assert.match(said(await raw("hydrolang:analyze.hydro.bucketmodel", { data: { rainfall: inches } })), /stored rainfall is in in, and the method takes mm/);
  assert.match(said(await raw("hydrolang:analyze.hydro.floodhydro", { args: { type: "SCS", cn: 80, units: "m" }, data: [inches, [[0, 24], [0, 1]]] })), /in in, and the method takes mm/);
});

test("the hydro functions refuse the layouts they used to misread, and read the ones they should (A: by hand)", async () => {
  // Two lists [stages, discharges]: Q = 2 h², so the power fit is A = 2, B = 2.
  const rating = await call("hydro.stageDischarge", { params: { type: "power" }, data: [[1, 1.5, 2, 2.5, 3], [2, 4.5, 8, 12.5, 18]] });
  near(rating.coefficients.A, 2, 1e-9, "A");
  near(rating.coefficients.B, 2, 1e-9, "B");
  assert.match(await refused("hydro.arithmetic", { data: [[day(0), 1], [day(1), 2], [day(2), 3]] }), /data is one series/);
  assert.match(await refused("hydro.rainaggr", { params: { type: "aggr", interval: 120 }, data: [["2024-01-01T00:00:00Z", 1], ["2024-01-01T01:00:00Z", 2], ["2024-01-01T05:00:00Z", 3], ["2024-01-01T06:00:00Z", 4]] }), /not at one regular step/);
  // Penman-Monteith: one number counts for every day; lists of different lengths are refused.
  const pm = { netRadiation: [13.28, 13.28], temperature: 16.9, windSpeed: 2.078, saturationVaporPressure: 1.997, actualVaporPressure: 1.409, psychrometricConstant: 0.0666 };
  const et: number[] = await call("hydro.ETPenmanMontheith", { params: pm });
  assert.equal(et.length, 2);
  near(et[0], et[1], 1e-12, "the same day twice");
  assert.match(await refused("hydro.ETPenmanMontheith", { params: { ...pm, windSpeed: [2, 2, 2] } }), /same length/);
  // Numeric [time, value] pairs: the flows continue at the rain's step of 1.
  assert.deepEqual(await call("hydro.floodhydro", { args: { type: "obs" }, data: [[[0, 1], [1, 2]], [[0, 1, 2, 3], [0, 2, 1, 0]]] }), [[0, 1, 2, 3, 4], [0, 2, 5, 2, 0]]);
  assert.match(await refused("hydro.floodhydro", { args: { type: "obs" }, data: [[[0, 1], [1, 2]], [[0, 0.5, 1, 1.5], [0, 2, 1, 0]]] }), /unit hydrograph is at a step of 0.5 and the rainfall at 1/);
  // Muskingum's first outflow sent in params, where the kinematic wave takes it, is read.
  const routed: number[] = await call("hydro.muskingumCunge", { params: { K: 2, X: 0.2, Dt: 1, initialOutflow: 50 }, data: { inflow: [10, 20, 30] } });
  assert.equal(routed[0], 50);
  assert.match(await refused("hydro.darcysLaw", { params: { aquiferType: "dynamic", hydraulicConductivity: 1 }, data: { hydraulicGradients: [0.01], aquiferThickness: [10] } }), /'dynamic'/);
  // The IDF table's default durations at a 2-hour step are the ones it divides: 2, 6, 12, 24.
  const record = Array.from({ length: 24 }, (_, i) => (i * 37) % 11);
  const idf = await call("hydro.rainfallIntensityDurationFrequency", { params: { timeStep: 2, valuesPerYear: 6, returnPeriods: [2] }, data: { precipitationData: record } });
  assert.deepEqual(idf.map((r: any) => r.duration), [2, 6, 12, 24]);
  assert.match(await refused("hydro.hyetogen", { params: { timestep: 1 } }), /params.intensity/);
});

test("dynamicGround1D with Sy takes the saturated thickness (A: the same diffusivity as Ss = Sy ÷ b)", async () => {
  const base = { params: { length: 100, nodes: 11, k: 2 }, args: { dt: 1, T: 50, h0: 20, hL: 10 } };
  const unconfined: number[] = await call("hydro.dynamicGround1D", { ...base, args: { ...base.args, Sy: 0.1, thickness: 20 } });
  const confined: number[] = await call("hydro.dynamicGround1D", { ...base, args: { ...base.args, Ss: 0.1 / 20 } });
  unconfined.forEach((h, i) => near(h, confined[i], 1e-9, `head ${i}`));
  assert.match(await refused("hydro.dynamicGround1D", { ...base, args: { ...base.args, Sy: 0.1 } }), /send args.thickness/);
});

// ---- the gateway ----

test("invoke refuses a stray input and a bare id, and does not cut an inline result (C)", async () => {
  const stray: any = await raw("hydrolang:analyze.stats.autoCorrelation", { lag: 1, data: [1, 2, 3, 4] } as any);
  assert.equal(stray.isError, true);
  assert.match(stray.content[0].text, /no input 'lag'.*Its inputs are/);
  const bare: any = await raw("stats.MK", { data: [1, 2, 3] });
  assert.match(bare.content[0].text, /not a function id/);
  // 30 lags fit inline; the text carries all of them, where it stopped at 400 characters.
  const lags = Array.from({ length: 30 }, (_, i) => i + 1);
  const r: any = await raw("hydrolang:analyze.stats.autoCorrelation", { params: { lag: lags }, data: Array.from({ length: 100 }, (_, i) => Math.sin(i / 3)) });
  assert.equal(r.structuredContent.kind, "inline");
  assert.ok(r.content[0].text.includes(JSON.stringify(r.structuredContent.value)), "the whole result is in the text");
});

test("descriptions: no blanket handle label, conditional fields marked, no HydroLang text where ours runs (C)", async () => {
  assert.doesNotMatch(await describe("hydrolang:analyze.stats.timegaps"), /takes a handle/);
  assert.match(await describe("hydrolang:analyze.hydro.syntheticalc"), /cn \(number, required for 'SCS'\)/);
  const darcy = await describe("hydrolang:analyze.hydro.darcysLaw");
  assert.doesNotMatch(darcy, /porosity|args \(/);
  assert.doesNotMatch(await describe("hydrolang:analyze.hydro.InfPhilip"), /invalid data type/);
  assert.match(await describe("hydrolang:analyze.stats.basicstats"), /output: \{count: number, missing: number,/);
  const listed: any = await client.callTool({ name: "list_analysis_functions", arguments: { limit: 200 } });
  assert.ok(!listed.structuredContent.functions.some((f: any) => f.id.endsWith("inverseDistanceWeighting")), "inverseDistanceWeighting is delisted");
});

test("outremove clears values outside fixed bounds, and keeps the series' dates (A: by hand)", async () => {
  // No negative flow: -3 goes, the rest stay; a missing value stays missing.
  assert.deepEqual(await call("stats.outremove", { params: { thresholds: [0, null] }, data: [12.5, -3, null, 8.1] }), [12.5, null, null, 8.1]);
  assert.deepEqual(await call("stats.outremove", { params: { thresholds: [0, 10], replaceValue: -1 }, data: [1, 15, 5] }), [1, -1, 5]);
  // A stored series comes back as a stored series on the same dates.
  const flows = await store([day(0), day(1), day(2)], [12.5, -3, 8.1], { units: "m3/s", standard_name: "discharge", step: "P1D" });
  const r: any = await raw("hydrolang:analyze.stats.outremove", { params: { thresholds: [0, null] }, data: flows });
  assert.equal(r.structuredContent.descriptor.kind, "timeseries");
  assert.deepEqual(await ctx.store.get(r.structuredContent.descriptor.handle), [[day(0), 12.5], [day(1), null], [day(2), 8.1]]);
  assert.match(r.content[0].text, /1 of 3 value\(s\) outside 0 to ∞ set to null/);
  assert.match(await refused("stats.outremove", { params: { thresholds: [10, 0] }, data: [1, 2] }), /lowest at most highest/);
});
