// The hydro functions on stored series: a series comes back as a series on the
// right dates, gauges are matched on their times, and nothing shifts at a gap. Against answers
// from outside the code:
//   A  values worked by hand
//   C  properties that must hold: a stored series gives the numbers its plain values give, on
//      its dates; a function that carries each step into the next refuses a gap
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
  blobRoot = await mkdtemp(join(tmpdir(), "wshydro-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "wshydro-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
  session = await ctx.store.createSession();
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

const day = (i: number, from = 1): string => `2024-06-${String(i + from).padStart(2, "0")}`;
const hour = (i: number): string => new Date(Date.UTC(2024, 5, 1, i)).toISOString();
const month = (i: number, from = 0): string => new Date(Date.UTC(2024, from + i, 1)).toISOString().slice(0, 10);

/** A stored series of [time, value] pairs, and its handle. */
async function store(times: string[], values: (number | null)[], meta: { units: string; standard_name: string; step: string }): Promise<string> {
  const put = await ctx.store.put(session, times.map((t, i) => [t, values[i]]), {
    kind: "timeseries", units: meta.units, standard_name: meta.standard_name,
    temporal: { start: times[0], end: times[times.length - 1], step: meta.step }, forceHandle: true,
  });
  return put.kind === "handle" ? put.descriptor.handle : "";
}
const rainfall = (times: string[], values: (number | null)[], step = "P1D"): Promise<string> => store(times, values, { units: "mm", standard_name: "precipitation", step });

async function reply(fn: string, inputs: Record<string, unknown>): Promise<any> {
  const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: `hydrolang:analyze.${fn}`, inputs, session } });
  assert.ok(!r.isError, `${fn}: ${r.content?.[0]?.text}`);
  return r;
}
/** The value a function returns, read back from the store when it was not sent inline. */
async function call(fn: string, inputs: Record<string, unknown>): Promise<any> {
  const s = (await reply(fn, inputs)).structuredContent;
  return s.kind === "inline" ? s.value : await ctx.store.get(s.descriptor.handle);
}
/** A result that should be a stored series: its descriptor and its [time, value] pairs. */
async function stored(fn: string, inputs: Record<string, unknown>): Promise<{ d: any; pairs: any[]; text: string }> {
  const r = await reply(fn, inputs);
  assert.equal(r.structuredContent.kind, "handle", `${fn} should return a stored series: ${r.content[0].text}`);
  const d = r.structuredContent.descriptor;
  return { d, pairs: (await ctx.store.get(d.handle)) as any[], text: r.content[0].text };
}
async function refused(fn: string, inputs: Record<string, unknown>): Promise<string> {
  const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: `hydrolang:analyze.${fn}`, inputs, session } });
  assert.equal(r.isError, true, `${fn} should have been refused`);
  return r.content[0].text;
}
const near = (got: number, want: number, tolerance: number, what: string): void =>
  assert.ok(Math.abs(got - want) <= tolerance, `${what}: got ${got}, want ${want} ± ${tolerance}`);
const allNear = (got: (number | null)[], want: (number | null)[], tolerance: number, what: string): void => {
  assert.equal(got.length, want.length, `${what}: ${got.length} values, want ${want.length}`);
  got.forEach((g, i) => (want[i] === null || g === null ? assert.equal(g, want[i], `${what}[${i}]`) : near(g, want[i]!, tolerance, `${what}[${i}]`)));
};
const valuesOf = (pairs: any[]): (number | null)[] => pairs.map((p) => p[1]);
const timesOf = (pairs: any[]): string[] => pairs.map((p) => p[0]);

// ---- areal rainfall ----

test("arithmetic and thiessen match gauges on their dates, and average the gauges that have a value (A: by hand)", async () => {
  // Gauge A from 1 June, with 3 June missing; gauge B from 2 June.
  const a = await rainfall([day(0), day(1), day(2), day(3)], [2, 4, null, 8]);
  const b = await rainfall([day(1), day(2), day(3), day(4)], [6, 6, 6, 6]);
  const mean = await stored("hydro.arithmetic", { data: [a, b] });
  assert.deepEqual(timesOf(mean.pairs), [day(0), day(1), day(2), day(3), day(4)]);
  // 1 June: A alone; 2 June: (4 + 6)/2; 3 June: B alone; 4 June: (8 + 6)/2; 5 June: B alone.
  assert.deepEqual(valuesOf(mean.pairs), [2, 5, 6, 7, 6]);
  assert.deepEqual([mean.d.kind, mean.d.units, mean.d.standard_name, mean.d.temporal.step], ["timeseries", "mm", "precipitation", "P1D"]);
  assert.deepEqual(mean.d.derived_from.sort(), [a, b].sort());
  assert.match(mean.text, /at 3 step\(s\) some gauges had no value/);
  // Thiessen with areas 20 and 30: 2 June is (20 × 4 + 30 × 6)/50, 4 June (20 × 8 + 30 × 6)/50.
  allNear(valuesOf((await stored("hydro.thiessen", { params: { areas: [20, 30] }, data: [a, b] })).pairs), [2, 5.2, 6, 6.8, 6], 1e-12, "Thiessen");
  // Plain gauges by position. HydroLang's counted the step B lacks as 0 rain: (20 × 3 + 30 × 0)/50 = 1.2, where only A was read.
  assert.deepEqual(await call("hydro.thiessen", { params: { areas: [20, 30] }, data: [[1, 2, 3], [3, 4]] }), [2.2, 3.2, 3]);
  // Gauges in different units are not averaged.
  const inches = await store([day(0), day(1)], [0.1, 0.2], { units: "in", standard_name: "precipitation", step: "P1D" });
  assert.match(await refused("hydro.arithmetic", { data: [a, inches] }), /different units \((mm, in|in, mm)\)/);
});

// ---- routing and hydrographs ----

test("the routing functions route a stored hydrograph onto its own dates, and refuse a gap (C)", async () => {
  const inflow = [10, 20, 50, 60, 55, 45, 35, 27, 20, 15];
  const dates = inflow.map((_, i) => day(i));
  const handle = await store(dates, inflow, { units: "m3/s", standard_name: "discharge", step: "P1D" });
  const calls: [string, Record<string, unknown>][] = [
    ["hydro.muskingumCunge", { params: { K: 2.3, X: 0.15, Dt: 1 } }],
    ["hydro.lagAndRoute", { params: { lagTime: 1, routingCoefficients: [0.5, 0.5] } }],
    ["hydro.kinematicWaveRouting", { params: { C: 1, L: 2, dt: 1 } }],
  ];
  for (const [fn, inputs] of calls) {
    const plain: number[] = await call(fn, { ...inputs, data: { inflow } });
    const routed = await stored(fn, { ...inputs, data: { inflow: handle } });
    assert.deepEqual(timesOf(routed.pairs), dates, `${fn}: the dates`);
    assert.deepEqual(valuesOf(routed.pairs), plain, `${fn}: the same numbers as the plain inflow`);
    assert.deepEqual([routed.d.units, routed.d.standard_name, routed.d.derived_from], ["m3/s", "discharge", [handle]], fn);
    // A routing carries each step into the next: a gap is refused, not closed up.
    const gappy = await store(dates, inflow.map((v, i) => (i === 4 ? null : v)), { units: "m3/s", standard_name: "discharge", step: "P1D" });
    assert.match(await refused(fn, { ...inputs, data: { inflow: gappy } }), /1 missing value\(s\).*Fill them first/);
  }
});

test("timeAreaMethod and floodhydro run on past the rain, on the following dates (A: by hand)", async () => {
  const rain = await rainfall([day(0), day(1)], [1, 2]);
  // Excess 1 and 2 against areas 10, 20, 10: 10, 2·10 + 20, 2·20 + 10, 2·10.
  const area = await stored("hydro.timeAreaMethod", { params: { intervals: [1] }, data: { inflow: rain, areas: [10, 20, 10] } });
  assert.deepEqual(area.pairs, [[day(0), 10], [day(1), 40], [day(2), 50], [day(3), 20]]);
  assert.deepEqual([area.d.standard_name, area.d.units, area.d.temporal.end], ["discharge", "unknown", day(3)]);
  // 1 and 2 against the unit hydrograph 0, 2, 1, 0: 0, 2, 1 + 4, 2, 0.
  // The unit hydrograph is at the rain's daily step: its times in hours, 0, 24, 48, 72.
  const flood = await stored("hydro.floodhydro", { args: { type: "obs" }, data: [rain, [[0, 24, 48, 72], [0, 2, 1, 0]]] });
  assert.deepEqual(flood.pairs, [[day(0), 0], [day(1), 2], [day(2), 5], [day(3), 2], [day(4), 0]]);
  // Numeric times as before.
  assert.deepEqual(await call("hydro.floodhydro", { args: { type: "obs" }, data: [[[0, 1], [1, 2]], [[0, 1, 2, 3], [0, 2, 1, 0]]] }), [[0, 1, 2, 3, 4], [0, 2, 5, 2, 0]]);
});

// ---- evapotranspiration ----

test("the evapotranspiration methods take their dates and months from a stored temperature series (C)", async () => {
  // Hargreaves: three daily series give the same numbers as three plain arrays with the dates.
  const dates = [day(0), day(1), day(2)];
  const mean = [20, 22, 21];
  const high = [26, 29, 27];
  const low = [14, 15, 15];
  const temp = (v: number[]): Promise<string> => store(dates, v, { units: "degc", standard_name: "air_temperature", step: "P1D" });
  const plain: number[] = await call("hydro.ETHargreaves", { params: { latitude: 41.7 }, data: { temperature: mean, temperatureMax: high, temperatureMin: low, date: dates } });
  const et = await stored("hydro.ETHargreaves", { params: { latitude: 41.7 }, data: { temperature: await temp(mean), temperatureMax: await temp(high), temperatureMin: await temp(low) } });
  assert.deepEqual(timesOf(et.pairs), dates);
  allNear(valuesOf(et.pairs), plain, 1e-12, "Hargreaves");
  assert.deepEqual([et.d.standard_name, et.d.units, et.d.temporal.step], ["evapotranspiration", "mm", "P1D"]);

  // Thornthwaite over 2024, a leap year: the months and their days come from the dates.
  const monthly = [-2, 0, 5, 11, 16, 21, 24, 23, 19, 12, 6, 0];
  const months = monthly.map((_, i) => month(i));
  const handle = await store(months, monthly, { units: "degc", standard_name: "air_temperature", step: "P1M" });
  const days2024 = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const thornthwaite = await stored("hydro.ETThornthwaite", { params: { latitude: 40 }, data: { temperature: handle } });
  allNear(valuesOf(thornthwaite.pairs), await call("hydro.ETThornthwaite", { params: { latitude: 40 }, data: { temperature: monthly, monthDays: days2024 } }), 1e-12, "Thornthwaite");
  assert.deepEqual([thornthwaite.d.standard_name, thornthwaite.d.temporal.step], ["evapotranspiration", "P1M"]);
  // Blaney-Criddle from July: the start month comes from the first date.
  const summer = await store([month(6), month(7), month(8)], [25, 24, 20], { units: "degc", standard_name: "air_temperature", step: "P1M" });
  allNear(
    valuesOf((await stored("hydro.ETBlaneyCriddle", { params: { latitude: 35 }, data: { temperature: summer } })).pairs),
    await call("hydro.ETBlaneyCriddle", { params: { latitude: 35, startMonth: 7 }, data: { temperature: [25, 24, 20], monthDays: [31, 31, 30] } }),
    1e-12,
    "Blaney-Criddle"
  );
  // A month missing, or a series that is not monthly, is refused.
  const skipped = await store([month(0), month(2)], [5, 6], { units: "degc", standard_name: "air_temperature", step: "P1M" });
  assert.match(await refused("hydro.ETBlaneyCriddle", { params: { latitude: 35 }, data: { temperature: skipped } }), /months must follow one another/);
  assert.match(await refused("hydro.ETBlaneyCriddle", { params: { latitude: 35 }, data: { temperature: await temp(mean) } }), /monthly/);
});

// ---- rainfall series ----

test("rainaggr, hyetogen and stochasticRainfallGeneration return stored series at the right step (A: by hand)", async () => {
  // Four hours summed into two-hour steps: 1 + 2 and 3 + 4.
  const hourly = await rainfall([hour(0), hour(1), hour(2), hour(3)], [1, 2, 3, 4], "PT1H");
  const summed = await stored("hydro.rainaggr", { params: { type: "aggr", interval: 120 }, data: hourly });
  assert.deepEqual(summed.pairs, [[hour(0), 3], [hour(2), 7]]);
  assert.deepEqual([summed.d.temporal.step, summed.d.units, summed.d.standard_name], ["PT2H", "mm", "precipitation"]);
  // A step with a missing value sums to null.
  const gappy = await rainfall([hour(0), hour(1), hour(2), hour(3)], [1, null, 3, 4], "PT1H");
  assert.deepEqual(valuesOf((await stored("hydro.rainaggr", { params: { type: "aggr", interval: 120 }, data: gappy })).pairs), [null, 7]);

  // Half-hourly depths of 3 mm are 6 mm/h; the step comes from the stored series.
  const halfHours = [0, 30, 60].map((m) => new Date(Date.UTC(2024, 5, 1, 0, m)).toISOString());
  const depths = await rainfall(halfHours, [3, 1.5, 0], "PT30M");
  const rate = await stored("hydro.hyetogen", { data: depths });
  assert.deepEqual(valuesOf(rate.pairs), [6, 3, 0]);
  assert.deepEqual([rate.d.standard_name, rate.d.units], ["precipitation_rate", "mm/h"]);
  // Plain depths keep HydroLang's shape, and with no data HydroLang's bell-shaped storm is made.
  assert.deepEqual(await call("hydro.hyetogen", { params: { timestep: 0.5 }, data: [3, 1.5] }), { hyetograph: [6, 3], timestep: 0.5 });
  assert.equal((await call("hydro.hyetogen", { params: { duration: 4, timestep: 1, intensity: 10 } })).hyetograph.length, 4);

  // Synthetic rainfall on the record's dates, missing ones included.
  const record = await rainfall([day(0), day(1), day(2), day(3)], [0, 5, null, 10]);
  const synthetic = await stored("hydro.stochasticRainfallGeneration", { params: { seed: 3 }, data: record });
  assert.deepEqual(timesOf(synthetic.pairs), [day(0), day(1), day(2), day(3)]);
  assert.ok(valuesOf(synthetic.pairs).every((v) => typeof v === "number" && v >= 0));
});

test("the rainfall summaries and the rating curve read stored series (C)", async () => {
  // IDF: the stored hourly record gives the time step itself.
  const values = [0, 5, 12, 3, 0, 0, 1, 8, 2, 0, 15, 4, 0, 0, 6, 9, 1, 0];
  const record = await rainfall(values.map((_, i) => hour(i)), values, "PT1H");
  const params = { valuesPerYear: 6, durations: [1, 2], returnPeriods: [2, 10] };
  assert.deepEqual(
    await call("hydro.rainfallIntensityDurationFrequency", { params, data: { precipitationData: record } }),
    await call("hydro.rainfallIntensityDurationFrequency", { params: { ...params, timeStep: 1 }, data: { precipitationData: values } })
  );
  // Spells above 5: the handle in rainfallData is read for its values.
  assert.deepEqual(
    await call("hydro.rainfallThresholdAnalysis", { params: { threshold: 5 }, data: { rainfallData: record } }),
    await call("hydro.rainfallThresholdAnalysis", { params: { threshold: 5 }, data: { rainfallData: values } })
  );
  // A rating curve from a gauge's stage and discharge, paired on their dates: the stage has a
  // day the discharge lacks, and the fit is of the four days they share.
  const stage = await store([day(0), day(1), day(2), day(3), day(4)], [1, 1.5, 2, 2.5, 3], { units: "m", standard_name: "gage_height", step: "P1D" });
  const flow = await store([day(1), day(2), day(3), day(4)], [4.5, 8, 12.5, 18], { units: "m3/s", standard_name: "discharge", step: "P1D" });
  // Compared as a client receives them, in JSON.
  const json = async (data: unknown): Promise<string> => JSON.stringify(await call("hydro.stageDischarge", { params: { type: "power" }, data }));
  assert.equal(await json([stage, flow]), await json([[1.5, 4.5], [2, 8], [2.5, 12.5], [3, 18]]));
});
