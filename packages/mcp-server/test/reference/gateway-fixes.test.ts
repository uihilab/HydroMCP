// The gateway functions this server computes with its own code, in place of HydroLang's
// (src/hydrolang-fixes), checked against answers that come from somewhere other
// than that code:
//   A  a worked example in a textbook or official guide, or the equation evaluated by hand
//   C  a property that must hold: a known closed-form solution, a conserved volume, a sum of 1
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
  blobRoot = await mkdtemp(join(tmpdir(), "gwfix-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "gwfix-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

/** The value a gateway function returns, read back from the store when it was not sent inline. */
async function call(fn: string, inputs: Record<string, unknown>): Promise<any> {
  const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: `hydrolang:analyze.${fn}`, inputs } });
  assert.ok(!r.isError, `${fn}: ${r.content?.[0]?.text}`);
  const s = r.structuredContent;
  return s.kind === "inline" ? s.value : await ctx.store.get(s.descriptor.handle);
}

async function refused(fn: string, inputs: Record<string, unknown>): Promise<string> {
  const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: `hydrolang:analyze.${fn}`, inputs } });
  assert.equal(r.isError, true, `${fn} should have been refused`);
  return r.content[0].text;
}

const near = (got: number, want: number, tolerance: number, what: string): void =>
  assert.ok(Math.abs(got - want) <= tolerance, `${what}: got ${got}, want ${want} ± ${tolerance}`);
const allNear = (got: number[], want: number[], tolerance: number, what: string): void => {
  assert.equal(got.length, want.length, `${what}: ${got.length} values, want ${want.length}`);
  got.forEach((g, i) => near(g, want[i], tolerance, `${what}[${i}]`));
};
const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

// ---- evapotranspiration ----

test("ETPenmanMontheith is FAO-56 equation 6 (A: the inputs of FAO-56 Example 18, which reports 3.9 mm/day)", async () => {
  // Evaluated by hand: [0.408·0.1221·(13.28 − 0.14) + 0.0666·(900/289.9)·2.078·0.588] / [0.1221 + 0.0666·(1 + 0.34·2.078)].
  const example = { netRadiation: 13.28, temperature: 16.9, windSpeed: 2.078, saturationVaporPressure: 1.997, actualVaporPressure: 1.409, psychrometricConstant: 0.0666, soilHeatFlux: 0.14 };
  near(await call("hydro.ETPenmanMontheith", { params: example }), 3.85, 0.01, "ET0");
  // The psychrometric constant from the air pressure (eq. 8: 0.000665 × 100.1 kPa), and arrays in, arrays out.
  const arrays = Object.fromEntries(Object.entries({ ...example, psychrometricConstant: undefined, airPressure: 100.1 }).filter(([, v]) => v !== undefined).map(([k, v]) => [k, [v, v]]));
  allNear(await call("hydro.ETPenmanMontheith", { params: arrays }), [3.85, 3.85], 0.01, "ET0 from arrays");
  assert.match(await refused("hydro.ETPenmanMontheith", { params: { temperature: 20 } }), /Missing required input: data\.netRadiation/);
});

test("ETHargreaves is FAO-56 equation 52 (A: Ra = 32.2 MJ/m²/day at 20°S on 3 September, FAO-56 Example 8)", async () => {
  // 0.0023 × (20 + 17.8) × √(25 − 15) × 0.408 × 32.2 = 3.61 mm/day.
  const et = await call("hydro.ETHargreaves", { params: { latitude: -20 }, data: { temperature: [20], temperatureMax: [25], temperatureMin: [15], date: ["2023-09-03"] } });
  allNear(et, [3.61], 0.01, "ET0");
  // The day comes from the date as written, whatever zone the server is in.
  const dated = await call("hydro.ETHargreaves", { params: { latitude: -20 }, data: { temperature: [20], temperatureMax: [25], temperatureMin: [15], date: ["2023-09-03T00:00:00Z"] } });
  allNear(dated, et, 1e-9, "the same day with a time");
});

test("ETThornthwaite and ETBlaneyCriddle follow the month and the latitude (C, and A: the equations by hand)", async () => {
  const months = { temperature: [-2, 0, 5, 11, 16, 21, 24, 23, 19, 12, 6, 0], monthDays: [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] };
  const pet: number[] = await call("hydro.ETThornthwaite", { params: { latitude: 40 }, data: months });
  assert.equal(pet.length, 12);
  for (const i of [0, 1, 11]) assert.equal(pet[i], 0, `month ${i + 1} is not above 0 °C`);
  assert.equal(pet.indexOf(Math.max(...pet)), 6, "July, the warmest month, is not the highest");
  // July by hand: I = 52.36, a = 1.316, 16·(240/52.36)^1.316 = 118.7 mm unadjusted, × (14.57 h / 12) × (31/30).
  near(pet[6], 149, 2, "July");
  near(sum(pet), 700, 30, "the year's total, mm");
  assert.match(await refused("hydro.ETThornthwaite", { params: { latitude: 40 }, data: { temperature: [20], monthDays: [30] } }), /whole years/);

  // Blaney-Criddle: p (0.46 T + 8) × days. At 35°N p is 0.226 in January and 0.323 in July (FAO-24 Table 1: 0.23 and 0.32).
  const january: number[] = await call("hydro.ETBlaneyCriddle", { params: { latitude: 35 }, data: { temperature: [25], monthDays: [31] } });
  const july: number[] = await call("hydro.ETBlaneyCriddle", { params: { latitude: 35, startMonth: 7 }, data: { temperature: [25], monthDays: [31] } });
  near(january[0] / 31 / 19.5, 0.23, 0.005, "p in January");
  near(july[0] / 31 / 19.5, 0.32, 0.005, "p in July");
});

test("ETPriestelyTaylor is α Δ/(Δ + γ) (Rn − G)/λ (A: by hand)", async () => {
  // At 25 °C: Δ = 0.1887, γ = 0.0674 at 101.3 kPa; 1.26 × 0.7369 × 15 / 2.45 = 5.68 mm/day.
  near(await call("hydro.ETPriestelyTaylor", { params: { netRadiation: 15, temperature: 25 } }), 5.685, 0.005, "ET");
  near(await call("hydro.ETPriestelyTaylor", { params: { netRadiation: 15, temperature: 25, alpha: 1 } }), 5.685 / 1.26, 0.005, "with alpha 1");
});

// ---- infiltration ----

test("the infiltration models give Chow, Maidment and Mays' worked answers (A)", async () => {
  // Example 4.3.1: silt loam, K = 0.65 cm/h, ψ = 16.7 cm, Δθ = 0.340, after 1 h: f = 1.81 cm/h.
  near(await call("hydro.InfGreenAmpt", { params: { Ks: 0.65, psi: 16.7, theta_i: 0.146, theta_s: 0.486, t: 1 } }), 1.81, 0.01, "Green-Ampt rate");
  // Example 4.2.1: S = 5 cm/h^½, K = 0.4 cm/h, after 30 min: f = 3.94 cm/h.
  near(await call("hydro.InfPhilip", { params: { K: 0.4, S: 5, t: 0.5 } }), 3.94, 0.005, "Philip rate");
  // Horton by hand: 1 + (5 − 1)e^(−1).
  near(await call("hydro.InfHorton", { params: { f0: 5, fc: 1, k: 2, t: 0.5 } }), 1 + 4 * Math.exp(-1), 1e-9, "Horton rate");
  near(await call("hydro.InfHorton", { params: { f0: 5, fc: 1, k: 2, t: 0 } }), 5, 1e-12, "Horton at t = 0");
});

test("InfSmithParlange starts high, falls towards K and stays under Green-Ampt (C)", async () => {
  const soil = { K: 0.65, G: 16.7, theta_i: 0.146, theta_s: 0.486 };
  const at = (t: number): Promise<number> => call("hydro.InfSmithParlange", { params: { ...soil, t } });
  const rates = [await at(0.1), await at(1), await at(10), await at(1e6)];
  for (let i = 1; i < rates.length; i++) assert.ok(rates[i] < rates[i - 1], `the rate rose: ${rates}`);
  near(rates[3], 0.65, 1e-3, "the rate at a long time");
  const greenAmpt = await call("hydro.InfGreenAmpt", { params: { Ks: 0.65, psi: 16.7, theta_i: 0.146, theta_s: 0.486, t: 1 } });
  assert.ok(rates[1] < greenAmpt, `Smith-Parlange ${rates[1]} is not under Green-Ampt ${greenAmpt}`);
  // The rate belongs to the cumulative infiltration that the model's time equation gives.
  const B = 16.7 * 0.34;
  const F = -B * Math.log(1 - 0.65 / rates[1]);
  near(F + B * (Math.exp(-F / B) - 1), 0.65 * 1, 1e-6, "K t from the rate");
});

// ---- routing and hydrographs ----

test("muskingumCunge routes by Chow, Maidment and Mays' coefficients and keeps the volume (A, C)", async () => {
  // Example 8.4.1: K = 2.3 h, X = 0.15, Δt = 1 h gives C1 = 0.0631, C2 = 0.3442, C3 = 0.5927.
  const inflow = [10, 20, 50, 60, 55, 45, 35, 27, 20, 15, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10];
  const out: number[] = await call("hydro.muskingumCunge", { params: { K: 2.3, X: 0.15, Dt: 1 }, data: { inflow } });
  near(out[1], 0.0631 * 20 + 0.3442 * 10 + 0.5927 * 10, 0.005, "the second outflow");
  near(out[2], 0.0631 * 50 + 0.3442 * 20 + 0.5927 * out[1], 0.01, "the third outflow");
  assert.ok(Math.max(...out) < Math.max(...inflow), "the peak was not attenuated");
  assert.ok(out.indexOf(Math.max(...out)) > inflow.indexOf(Math.max(...inflow)), "the peak was not delayed");
  near(sum(out), sum(inflow), 0.01 * sum(inflow), "the volume routed");
  allNear(await call("hydro.muskingumCunge", { params: { K: 2.3, X: 0.15, Dt: 1 }, data: { inflow: [10, 10, 10, 10] } }), [10, 10, 10, 10], 1e-9, "steady flow");
  // X and Dt count now: HydroLang's returned K × inflow whatever they were.
  const other: number[] = await call("hydro.muskingumCunge", { params: { K: 2.3, X: 0.4, Dt: 1 }, data: { inflow } });
  assert.ok(Math.abs(other[3] - out[3]) > 1, "X made no difference");
});

test("lagAndRoute delays and spreads, timeAreaMethod convolves, kinematicWaveRouting translates (C)", async () => {
  allNear(await call("hydro.lagAndRoute", { params: { lagTime: 1, routingCoefficients: [0.5, 0.5] }, data: { inflow: [10, 20, 30, 0, 0] } }), [0, 5, 15, 25, 15], 1e-9, "lag 1, two coefficients");
  allNear(await call("hydro.lagAndRoute", { params: { lagTime: 0.5, routingCoefficients: [1] }, data: { inflow: [10, 20, 30] } }), [5, 15, 25], 1e-9, "half a step of lag");
  allNear(await call("hydro.lagAndRoute", { params: { lagTime: 0, routingCoefficients: [1] }, data: { inflow: [10, 20, 30] } }), [10, 20, 30], 1e-9, "no lag, no spreading");

  // Excess of 1 then 2 over areas 10, 20, 10: 10, 20 + 20, 10 + 40, 20.
  const q: number[] = await call("hydro.timeAreaMethod", { params: { intervals: [1] }, data: { inflow: [1, 2], areas: [10, 20, 10] } });
  allNear(q, [10, 40, 50, 20], 1e-9, "time-area flows");
  near(sum(q), (1 + 2) * (10 + 20 + 10), 1e-9, "volume: total excess × total area");

  // A kinematic wave at constant celerity is the exact solution Q(L, t) = Q(0, t − L/C): the
  // hydrograph arrives one travel time later with its shape whole. The first version here
  // was a linear reservoir that cut this pulse's peak by 75% (an independent review, 2026-10-06).
  allNear(await call("hydro.kinematicWaveRouting", { params: { C: 1, L: 1, dt: 1 }, data: { inflow: [10, 20, 30, 20, 10] } }), [10, 10, 20, 30, 20], 1e-9, "one step of travel");
  const pulse = [0, 10, 0, 0, 0, 0, 0, 0];
  allNear(await call("hydro.kinematicWaveRouting", { params: { C: 0.25, L: 1, dt: 1, initialOutflow: 0 }, data: { inflow: pulse } }), [0, 0, 0, 0, 0, 10, 0, 0], 1e-9, "four steps of travel, the peak whole");
  // Half a step of travel: each outflow is halfway between the inflow now and one step before.
  allNear(await call("hydro.kinematicWaveRouting", { params: { C: 2, L: 1, dt: 1, initialOutflow: 0 }, data: { inflow: pulse } }), [0, 5, 5, 0, 0, 0, 0, 0], 1e-9, "half a step of travel");
  // The volume is carried through when the wave arrives within the record.
  near(sum(await call("hydro.kinematicWaveRouting", { params: { C: 0.4, L: 1, dt: 1, initialOutflow: 0 }, data: { inflow: pulse } })), 10, 1e-9, "volume");
});

test("floodhydro convolves rainfall excess with a unit hydrograph (C, and A: the curve number by hand)", async () => {
  // 1 then 2 units of excess on a unit hydrograph of 0, 2, 1, 0.
  const obs = await call("hydro.floodhydro", { args: { type: "obs" }, data: [[[0, 1], [1, 2]], [[0, 1, 2, 3], [0, 2, 1, 0]]] });
  assert.deepEqual(obs, [[0, 1, 2, 3, 4], [0, 2, 5, 2, 0]]);
  assert.deepEqual((await call("hydro.floodhydro", { params: { baseflow: 3 }, args: { type: "obs" }, data: [[[0, 1], [1, 2]], [[0, 1, 2, 3], [0, 2, 1, 0]]] }))[1], [3, 5, 8, 5, 3]);
  // CN 80: S = 2.5 in, Ia = 0.5 in. Cumulative rain 1, 3, 4 in gives runoff 0.0833, 1.25, 2.0417: increments 0.0833, 1.1667, 0.7917.
  const scs = await call("hydro.floodhydro", { args: { type: "SCS", cn: 80, units: "si" }, data: [[[1, 2, 3], [1, 2, 1]], [[0, 1, 2, 3], [0, 100, 50, 0]]] });
  allNear(scs[1], [0, 8.33, 120.83, 137.5, 39.58, 0], 0.01, "SCS flows");
  assert.equal(scs[0].length, scs[1].length, "times and flows differ in length");
});

// ---- rainfall ----

test("arithmetic returns, and is the mean across gauges (C)", async () => {
  // HydroLang's never returned for more than one time step.
  allNear(await call("hydro.arithmetic", { data: [[1, 2, 3], [3, 4, 5]] }), [2, 3, 4], 1e-12, "mean of two gauges");
  assert.deepEqual(await call("hydro.arithmetic", { data: [[1, 2, 3], [3, null]] }), [2, 2, 3]);
});

test("rainaggr sums into longer steps and splits into shorter ones without losing rain (C)", async () => {
  const times = ["2024-01-01T00:00:00Z", "2024-01-01T00:30:00Z", "2024-01-01T01:00:00Z", "2024-01-01T01:30:00Z", "2024-01-01T02:00:00Z"];
  assert.deepEqual(await call("hydro.rainaggr", { params: { type: "aggr", interval: 60 }, data: [times, [1, 2, 3, 4, 5]] }), [["2024-01-01T00:00:00.000Z", "2024-01-01T01:00:00.000Z"], [3, 7]]);
  assert.deepEqual(await call("hydro.rainaggr", { params: { type: "aggr", interval: 60, timestep: 30 }, data: [1, 2, 3, 4] }), [[0, 60], [3, 7]]);
  // A stored series is [time, value] pairs, and comes back as pairs.
  const split = await call("hydro.rainaggr", { params: { type: "disagg", factor: 2 }, data: [[times[0], 2], [times[2], 4]] });
  assert.deepEqual(split, [["2024-01-01T00:00:00.000Z", 1], ["2024-01-01T00:30:00.000Z", 1], ["2024-01-01T01:00:00.000Z", 2], ["2024-01-01T01:30:00.000Z", 2]]);
  for (const method of ["normal", "huff", "gumbel", "exponential"]) {
    const [, parts] = await call("hydro.rainaggr", { params: { type: "disagg", factor: 4, method, timestep: 60 }, data: [10, 6] });
    near(sum(parts), 16, 1e-9, `${method}: total rain after splitting`);
    near(sum(parts.slice(0, 4)), 10, 1e-9, `${method}: the first value's parts`);
  }
  assert.match(await refused("hydro.rainaggr", { params: { type: "aggr", interval: 45 }, data: [times, [1, 2, 3, 4, 5]] }), /whole multiple/);
});

test("rainfallIntensityDurationFrequency depends on the record, and is a Gumbel fit to its annual maxima (A: by hand)", async () => {
  const record = [0, 5, 12, 3, 0, 0, 1, 8, 2, 0, 15, 4, 0, 0, 6, 9, 1, 0];
  const params = { timeStep: 1, valuesPerYear: 6, durations: [1, 2], returnPeriods: [2, 10] };
  const rows: any[] = await call("hydro.rainfallIntensityDurationFrequency", { params, data: { precipitationData: record } });
  const at = (duration: number, T: number): number => rows.find((r) => r.duration === duration && r.returnPeriod === T).intensity;
  // 1 h maxima 12, 15, 9: mean 12, sd 3. K(2) = −0.1643, K(10) = 1.3046.
  near(at(1, 2), 12 - 0.1643 * 3, 0.001, "1 h, 2 years");
  near(at(1, 10), 12 + 1.3046 * 3, 0.001, "1 h, 10 years");
  // 2 h maxima 17, 19, 15 mm, as intensities 8.5, 9.5, 7.5: mean 8.5, sd 1.
  near(at(2, 10), 8.5 + 1.3046, 0.001, "2 h, 10 years");
  assert.ok(at(1, 10) > at(2, 10), "a longer duration is not less intense");
  // HydroLang's returned the same table whatever the data.
  const doubled: any[] = await call("hydro.rainfallIntensityDurationFrequency", { params, data: { precipitationData: record.map((v) => v * 2) } });
  near(doubled[0].intensity, 2 * rows[0].intensity, 1e-9, "twice the rain");
  assert.match(await refused("hydro.rainfallIntensityDurationFrequency", { params: { timeStep: 1 }, data: { precipitationData: record } }), /at least 2 years/);
});

test("rainfallThresholdAnalysis counts the spells above the threshold (C)", async () => {
  const spells = await call("hydro.rainfallThresholdAnalysis", { params: { threshold: 5 }, data: { rainfallData: [0, 6, 7, 0, 9, 0, 6, 8, 0] } });
  assert.deepEqual(spells, [{ duration: 1, count: 1, frequency: 1 / 3 }, { duration: 2, count: 2, frequency: 2 / 3 }]);
  assert.deepEqual(await call("hydro.rainfallThresholdAnalysis", { params: { threshold: 50 }, data: { rainfallData: [0, 6, 7] } }), []);
});

test("rainfallErosivityIndex is energy × the largest 30-minute intensity (A: by hand)", async () => {
  // 0.5 h at 10 mm/h, 0.5 h at 40, 1 h at 20. Unit energy 0.2063, 0.2589, 0.2326 MJ/ha/mm on 5, 20, 20 mm: E = 10.86. I30 = 40.
  near(await call("hydro.rainfallErosivityIndex", { data: { intensity: [10, 40, 20], duration: [0.5, 0.5, 1] } }), 434.4, 0.1, "EI30");
  // The wettest half hour can straddle two periods: 0.25 h at 80 and 0.25 h at 40 is 30 mm in half an hour.
  const straddle = await call("hydro.rainfallErosivityIndex", { data: { intensity: [80, 40], duration: [0.25, 0.25] } });
  near(straddle, (0.283 * 20 + (0.119 + 0.0873 * Math.log10(40)) * 10) * 60, 0.01, "EI30 across two periods");
});

test("inverseDistanceWeighting shares the total by area and inverse distance (C)", async () => {
  allNear(await call("hydro.inverseDistanceWeighting", { params: { totalRainfall: 100, basinAreas: [1, 3], distances: [1, 1] } }), [25, 75], 1e-9, "by area");
  allNear(await call("hydro.inverseDistanceWeighting", { params: { totalRainfall: 100, basinAreas: [1, 1], distances: [1, 3] } }), [75, 25], 1e-9, "by inverse distance");
  allNear(await call("hydro.inverseDistanceWeighting", { params: { totalRainfall: 100, basinAreas: [1, 1], distances: [1, 3], power: 2 } }), [90, 10], 1e-9, "by inverse distance squared");
});

test("stochasticRainfallGeneration runs and returns rainfall (C)", async () => {
  const drawn: number[] = await call("hydro.stochasticRainfallGeneration", { data: [0, 0, 5, 10, 0, 3, 0, 8] });
  assert.equal(drawn.length, 8);
  assert.ok(drawn.every((v) => Number.isFinite(v) && v >= 0), `not rainfall: ${drawn}`);
});

// ---- groundwater ----

test("staticGround1d matches the exact steady solutions (A)", async () => {
  // Flux in at x = 0, head 10 at x = 100, no recharge: h = hL + (q0 / K)(L − x).
  allNear(await call("hydro.staticGround1d", { params: { length: 100, k: 1, nodes: 5 }, args: { q0: 0.1, hL: 10 } }), [20, 17.5, 15, 12.5, 10], 1e-9, "a flux and a head");
  // Recharge w0, no flux at x = 0: h = hL + w0 (L² − x²) / (2K).
  const heads: number[] = await call("hydro.staticGround1d", { params: { length: 100, k: 2, nodes: 5 }, args: { w0: 0.001, hL: 10 } });
  allNear(heads, [0, 25, 50, 75, 100].map((x) => 10 + (0.001 * (100 ** 2 - x ** 2)) / 4), 1e-9, "uniform recharge");
});

test("dynamicGround1D follows the diffusion solution and ends on the steady line (A)", async () => {
  // A step in head at x = 0 into a long aquifer: h = hL + (h0 − hL) erfc(x / (2 √(K t / S))).
  // K/S = 1000, t = 0.05, x = 10: erfc(0.7071) = 0.3173.
  const early: number[] = await call("hydro.dynamicGround1D", { params: { length: 100, nodes: 101, k: 1 }, args: { dt: 0.001, T: 0.05, h0: 20, hL: 10, Ss: 0.001 } });
  near(early[10], 10 + 10 * 0.3173, 0.01, "head at x = 10");
  near(early[20], 10 + 10 * 0.0455, 0.01, "head at x = 20");
  const late: number[] = await call("hydro.dynamicGround1D", { params: { length: 100, nodes: 11, k: 1 }, args: { dt: 1, T: 100000, h0: 20, hL: 10, Ss: 0.001 } });
  allNear(late, [20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10], 1e-6, "the steady state");
});

// ---- statistics ----

test("regression, and the tests built on it, give known answers (A, C)", async () => {
  allNear(await call("stats.regression", { data: { X: [[1], [2], [3], [4]], y: [3, 5, 7, 9] } }), [1, 2], 1e-9, "y = 1 + 2x");
  // y = 2 + 3a − b, exactly.
  const X = [[1, 1], [2, 0], [3, 2], [4, 1], [5, 5], [0, 3]];
  allNear(await call("stats.regression", { data: { X, y: X.map(([a, b]) => 2 + 3 * a - b) } }), [2, 3, -1], 1e-9, "two predictors");
  assert.deepEqual((await call("stats.multiregression", { data: { X: [[1], [2], [3], [4]], Y: [[3, 5, 7, 9], [1, 3, 5, 7]] } })).map((c: number[]) => c.map((v) => Number(v.toFixed(9)))), [[1, 2], [-1, 2]]);
  assert.match(await refused("stats.regression", { data: { X: [[1], [1], [1]], y: [1, 2, 3] } }), /singular/);

  // Residuals of constant size: nothing to find. HydroLang's Breusch-Pagan called them significant.
  const flat = { errors: [1, -1, 1, -1, 1, -1, 1, -1], regressors: [[1], [2], [3], [4], [5], [6], [7], [8]] };
  const bpFlat = await call("stats.breuschPaganTest", { data: flat });
  near(bpFlat.testStatistic, 0, 1e-9, "Breusch-Pagan statistic for constant residuals");
  near(bpFlat.pValue, 1, 1e-9, "its p-value");
  // Residuals that grow with x.
  const growing = { errors: [1, -2, 3, -4, 5, -6, 7, -8], regressors: flat.regressors };
  const bp = await call("stats.breuschPaganTest", { data: growing });
  // e² = x² regressed on x over 1..8 has R² = 0.9529, so n R² = 7.62; the chi-square tail on 1 df is 0.0058.
  near(bp.testStatistic, 7.62, 0.01, "Breusch-Pagan statistic");
  near(bp.pValue, 0.0058, 0.0005, "Breusch-Pagan p-value");
  const white = await call("stats.whitesTest", { data: growing });
  // e² = x² is fitted exactly by x and x², so R² = 1 and the statistic is n; exp(−8/2) = 0.0183 on 2 df.
  near(white.testStatistic, 8, 1e-6, "White statistic");
  near(white.pValue, Math.exp(-4), 1e-6, "White p-value");
  assert.equal(white.df, 2);

  const gqFlat = await call("stats.goldfeldQuandtTest", { data: { residuals: [1, -1, 1, -1, 1, -1, 1, -1, 1, -1], independentVar: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] } });
  near(gqFlat.testStatistic, 1, 1e-9, "Goldfeld-Quandt F for equal ends");
  near(gqFlat.pValue, 0.5, 1e-9, "its p-value");
  const gq = await call("stats.goldfeldQuandtTest", { data: { residuals: [0.1, -0.1, 0.2, -0.1, 0.1, -0.2, 2, -3, 4, -5, 6, -7], independentVar: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] } });
  assert.ok(gq.testStatistic > 100 && gq.pValue < 0.01, `a variance that grows was not found: ${JSON.stringify(gq)}`);
});

test("the Kolmogorov-Smirnov functions measure the samples they are given (A, C)", async () => {
  near(await call("stats.computeD", { data: { sampleA: [1, 2, 3], sampleB: [2, 3, 4] } }), 1 / 3, 1e-12, "D of two shifted samples");
  near(await call("stats.computeD", { data: { sampleA: [1, 2, 3, 4, 5], sampleB: [10, 11, 12, 13, 14] } }), 1, 1e-12, "D of two samples apart");
  const same = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.deepEqual(await call("stats.KS_computePValue", { data: [same, same] }), [1, 0]);
  const [p, d] = await call("stats.KS_computePValue", { data: [[1, 2, 3, 4, 5], [10, 11, 12, 13, 14]] });
  assert.equal(d, 1);
  // Two samples of five that do not overlap: 2 of the C(10, 5) = 252 orderings, so p = 2/252.
  // Small samples with no ties get the exact p, as in R's ks.test.
  near(p, 2 / 252, 1e-12, "exact p");
  assert.equal(await call("stats.KS_rejectAtAlpha", { params: { alpha: 0.05 }, data: [[1, 2, 3, 4, 5], [10, 11, 12, 13, 14]] }), true);
  assert.equal(await call("stats.KS_rejectAtAlpha", { params: { alpha: 0.05 }, data: [same, same] }), false);
});

test("the gap, transform and distribution functions do what they are named for (C)", async () => {
  assert.equal(await call("stats.datagaps", { data: [1, null, 3, null] }), 2);
  assert.equal(await call("stats.datagaps", { data: [["2024-01-01", 1], ["2024-01-02", null], ["2024-01-03", 2]] }), 1);

  const filled = await call("stats.gapfiller", { params: { timestep: 60 }, data: [["2024-01-01T00:00:00Z", "2024-01-01T01:00:00Z", "2024-01-01T03:00:00Z"], [1, 2, 4]] });
  // The time put back is written as the series writes its own.
  assert.deepEqual(filled, [["2024-01-01T00:00:00Z", "2024-01-01T01:00:00Z", "2024-01-01T02:00:00Z", "2024-01-01T03:00:00Z"], [1, 2, null, 4]]);
  assert.deepEqual(await call("stats.gapfiller", { data: [0, 60, 180] }), [0, 60, 120, 180]);

  // A constant transforms to its sum at frequency zero; an alternating series to its sum at the highest.
  assert.deepEqual(await call("stats.fastFourier", { data: [1, 1, 1, 1] }), [[4, 0], [0, 0], [0, 0], [0, 0]]);
  const alternating: number[][] = await call("stats.fastFourier", { data: [1, -1, 1, -1] });
  allNear(alternating.map((c) => c[0]), [0, 0, 4, 0], 1e-12, "real parts");
  // Parseval: Σ |X|² = N Σ x².
  const x = [3, 1, -2, 5, 0, 4, -1, 2];
  const X: number[][] = await call("stats.fastFourier", { data: x });
  near(sum(X.map(([re, im]) => re * re + im * im)), 8 * sum(x.map((v) => v * v)), 1e-9, "energy");

  let total = 0;
  for (let k = 1; k <= 200; k++) total += await call("stats.logSeriesDist", { params: { probSuccess: 0.5 }, args: { trials: k } });
  near(total, 1, 1e-9, "the logarithmic series probabilities");

  const drawn = await call("stats.multinomialDistribution", { params: { probabilities: [0.2, 0.3, 0.5], n: 20, trials: 10 } });
  assert.ok(drawn.samples.every((s: number[]) => sum(s) === 10), "a sample's counts do not sum to its trials");
  assert.equal(sum(drawn.frequencies), 200);
});

test("the simulation functions return numbers (C)", async () => {
  const data = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  // Mean 5.5, population sd 2.87: one sd either side.
  const one = await call("stats.runSimulation", { data });
  assert.ok(one >= 5.5 - 2.873 && one <= 5.5 + 2.873, `out of range: ${one}`);
  const many: number[] = await call("stats.runMonteCarlo", { params: { iterations: 50 }, data });
  assert.equal(many.length, 50);
  assert.ok(many.every((v) => v >= 5.5 - 2.873 && v <= 5.5 + 2.873), "a draw fell outside one standard deviation of the mean");
  const vegas: number[] = await call("stats.runVegas", { params: { iterations: 3 }, data: [data, [100, 200]] });
  assert.equal(vegas.length, 6);
  assert.ok(vegas.every(Number.isFinite));
});
// ---- functions that ran and gave a wrong number ----

// The sleep data of Cushny and Peebles (1905), as R ships it and as its t.test help page uses it.
const SLEEP_1 = [0.7, -1.6, -0.2, -1.2, -0.1, 3.4, 3.7, 0.8, 0.0, 2.0];
const SLEEP_2 = [1.9, 0.8, 1.1, 0.1, -0.1, 4.4, 5.5, 1.6, 4.6, 3.4];

test("correlation is Pearson's r (A: Anscombe's first dataset, r = 0.816)", async () => {
  // Anscombe (1973), dataset I: every one of his four has r = 0.816.
  const x = [10, 8, 13, 9, 11, 14, 6, 4, 12, 7, 5];
  const y = [8.04, 6.95, 7.58, 8.81, 8.33, 9.96, 7.24, 4.26, 10.84, 4.82, 5.68];
  near(await call("stats.correlation", { data: { set1: x, set2: y } }), 0.8164, 0.0001, "r");
  near(await call("stats.correlation", { data: { set1: x, set2: x.map((v) => 3 - 2 * v) } }), -1, 1e-12, "r of a falling line");
  // A position with a missing value is left out of both.
  near(await call("stats.correlation", { data: { set1: [...x, null], set2: [...y, 5] } }), 0.8164, 0.0001, "r with a gap");
  assert.match(await refused("stats.correlation", { data: { set1: [1, 2, 3], set2: [1, 2] } }), /must be the same length/);
  assert.match(await refused("stats.correlation", { data: { set1: [1, 2, 3], set2: [4, 4, 4] } }), /all the same/);
});

test("kurtosis and basicstats are the sample statistics (A: the examples of the KURT and SKEW functions)", async () => {
  // Microsoft's documentation of KURT and SKEW: this data gives −0.151799637 and 0.359543071.
  const data = [3, 4, 5, 2, 3, 4, 5, 6, 4, 7];
  near(await call("stats.kurtosis", { data }), -0.151799637, 1e-8, "kurtosis");
  const stats = await call("stats.basicstats", { data });
  near(stats.skewness, 0.359543071, 1e-8, "skewness");
  near(stats.kurtosis, -0.151799637, 1e-8, "kurtosis in basicstats");
  assert.deepEqual([stats.count, stats.missing, stats.min, stats.max, stats.sum, stats.mean, stats.median], [10, 0, 2, 7, 43, 4.3, 4]);
  // The sample variance, 20.1/9, as R's var() and Excel's VAR.S give it; the population one, 20.1/10, on request.
  near(stats.variance, 20.1 / 9, 1e-12, "sample variance");
  near(stats.sd, Math.sqrt(20.1 / 9), 1e-12, "sample standard deviation");
  near((await call("stats.basicstats", { params: { population: true }, data })).variance, 2.01, 1e-12, "population variance");
  // A flood in ft³/s is above 99,998, which HydroLang's function turned into 0. A missing value is counted.
  const floods = await call("stats.basicstats", { data: [100000, 200000, null, 300000] });
  assert.deepEqual([floods.count, floods.missing, floods.min, floods.max, floods.sum, floods.mean, floods.median], [3, 1, 100000, 300000, 600000, 200000, 200000]);
  assert.equal(floods.kurtosis, null, "kurtosis of 3 values");
  assert.match(await refused("stats.kurtosis", { data: [1, 2, 3] }), /at least 4 values/);
});

test("MK corrects the variance for ties at any length (A: by hand)", async () => {
  // 12 values, none falling: S is the 66 pairs less the 7 tied ones. The groups of ties are
  // one of three and four of two: Var = [12·11·29 − (3·2·11 + 4·2·1·9)] / 18 = 205.
  const tied = await call("stats.MK", { data: [1, 2, 2, 3, 3, 3, 4, 4, 5, 5, 6, 6] });
  assert.equal(tied.S, 59);
  near(tied.z, 58 / Math.sqrt(205), 1e-12, "z with ties");
  assert.deepEqual([tied.trend, tied.significant], ["increasing", true]);
  // Without ties: 5 rising values, S = 10, Var = 5·4·15/18, z = 9/√16.667 = 2.2045, p = 0.0275.
  const rising = await call("stats.MK", { data: [1, 2, 3, 4, 5] });
  near(rising.z, 2.2045, 0.0001, "z");
  near(rising.p, 0.0275, 0.0001, "p");
  // Reversed, the same size the other way; pairs are read for their values; a flat series has no trend.
  const falling = await call("stats.MK", { data: [["2020", 5], ["2021", 4], ["2022", 3], ["2023", 2], ["2024", 1]] });
  near(falling.z, -rising.z, 1e-12, "z reversed");
  assert.deepEqual(await call("stats.MK", { data: [4, 4, 4, 4] }), { S: 0, z: 0, p: 1, trend: "no trend", significant: false, slope: 0 });
  // Sen's slope by hand: the ten pairwise slopes of 1, 3, 2, 5, 4 sorted are −1, −1, 1/3, 1/2,
  // 3/4, 1, 1, 4/3, 2, 3, and their median is (3/4 + 1)/2.
  near((await call("stats.MK", { data: [1, 3, 2, 5, 4] })).slope, 0.875, 1e-12, "Sen's slope");
  // A missing value keeps its place: in 1, gap, 3, 5 the slopes are 2/2, 4/3 and 2/1, so the median is 4/3.
  near((await call("stats.MK", { data: [1, null, 3, 5] })).slope, 4 / 3, 1e-12, "Sen's slope across a gap");
});

test("seasonalDecompose recovers a line and a cycle exactly, and has no residual where it has no trend (A: by construction)", async () => {
  // 2t plus a four-step cycle that sums to 0: the centred moving average of that is 2t.
  const cycle = [3, -1, -4, 2];
  const data = Array.from({ length: 16 }, (_, t) => 2 * t + cycle[t % 4]);
  const [observed, trend, seasonal, residuals] = await call("stats.seasonalDecompose", { params: { period: 4 }, data });
  assert.deepEqual(observed, data);
  for (let t = 0; t < 16; t++) {
    const inside = t >= 2 && t < 14;
    near(seasonal[t], cycle[t % 4], 1e-12, `seasonal[${t}]`);
    if (inside) {
      near(trend[t], 2 * t, 1e-12, `trend[${t}]`);
      near(residuals[t], 0, 1e-12, `residual[${t}]`);
    } else {
      assert.deepEqual([trend[t], residuals[t]], [null, null], `the ends have no trend and no residual (${t})`);
    }
  }
  // Multiplicative: a level times a cycle whose mean is 1.
  const factors = [1.5, 0.5, 1.25, 0.75];
  const [, level, season, left] = await call("stats.seasonalDecompose", { params: { period: 4, model: "multiplicative" }, data: Array.from({ length: 16 }, (_, t) => 100 * factors[t % 4]) });
  near(level[5], 100, 1e-9, "level");
  near(season[5], 0.5, 1e-9, "seasonal factor");
  near(left[5], 1, 1e-9, "residual factor");
  assert.match(await refused("stats.seasonalDecompose", { params: { period: 12 }, data: [1, 2, 3, 4, 5, 6] }), /less than two cycles/);
});

test("tTest and fTest give R's answers for the sleep data (B: t.test and var.test)", async () => {
  // t.test(extra ~ group, sleep, paired = TRUE): t = −4.0621, df = 9, p-value = 0.002833.
  const paired = await call("stats.tTest", { params: { type: "paired" }, data: { sample1: SLEEP_1, sample2: SLEEP_2 } });
  near(paired.t, -4.0621, 0.00005, "paired t");
  near(paired.p, 0.002833, 0.0000005, "paired p");
  assert.equal(paired.df, 9);
  // t.test(extra ~ group, sleep, var.equal = TRUE): t = −1.8608, df = 18, p-value = 0.07919.
  const two = await call("stats.tTest", { params: { type: "two" }, data: { sample1: SLEEP_1, sample2: SLEEP_2 } });
  near(two.t, -1.8608, 0.00005, "two-sample t");
  near(two.p, 0.07919, 0.000005, "two-sample p");
  assert.equal(two.df, 18);
  // t.test(sleep$extra[1:10]): t = 1.3257, df = 9, p-value = 0.2176.
  const one = await call("stats.tTest", { data: { sample1: SLEEP_1 } });
  near(one.t, 1.3257, 0.00005, "one-sample t");
  near(one.p, 0.2176, 0.00005, "one-sample p");
  // Against its own mean there is nothing to find.
  near((await call("stats.tTest", { params: { mu: 0.75 }, data: { sample1: SLEEP_1 } })).p, 1, 1e-9, "p against the sample mean");
  // var.test(extra ~ group, sleep): F = 0.79834, num df = 9, denom df = 9, p-value = 0.7427.
  const f = await call("stats.fTest", { data: { sample1: SLEEP_1, sample2: SLEEP_2 } });
  near(f.F, 0.79834, 0.000005, "F");
  near(f.p, 0.7427, 0.00005, "F test p");
  assert.deepEqual([f.df1, f.df2], [9, 9]);
  // Samples of different sizes, where a ratio of population variances is off: by hand,
  // [1, 2, 3, 4] has a sample variance of 5/3 and [2, 4, 6, 8, 10, 12] of 14.
  near((await call("stats.fTest", { data: { sample1: [1, 2, 3, 4], sample2: [2, 4, 6, 8, 10, 12] } })).F, 5 / 3 / 14, 1e-12, "F of unequal samples");
});

/** Repeatable numbers from 0 to 1, for series to test with. */
function sequence(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1664525 + 1013904223) % 4294967296) / 4294967296;
}

test("spiCompute is negative for dry windows, and is the normal value of a gamma probability (A: by hand, C)", async () => {
  // 40 years of monthly rain with a wet season, from a fixed sequence.
  const next = sequence(11);
  const rain = Array.from({ length: 480 }, (_, i) => Math.round((40 + 35 * Math.sin((2 * Math.PI * (i % 12)) / 12)) * (0.2 + 1.6 * next())));
  const sums = (scale: number): number[] => Array.from({ length: rain.length - scale + 1 }, (_, i) => sum(rain.slice(i, i + scale)));
  const mean = (xs: number[]): number => sum(xs) / xs.length;

  const spi12: number[] = await call("hydro.spiCompute", { data: rain });
  const totals = sums(12);
  assert.equal(spi12.length, 469);
  // The driest window has the lowest index and the wettest the highest; HydroLang's was never below 0.
  assert.equal(spi12.indexOf(Math.min(...spi12)), totals.indexOf(Math.min(...totals)));
  assert.equal(spi12.indexOf(Math.max(...spi12)), totals.indexOf(Math.max(...totals)));
  assert.ok(Math.min(...spi12) < -1.5 && Math.max(...spi12) > 1.5, `the index runs from ${Math.min(...spi12)} to ${Math.max(...spi12)}`);
  near(mean(spi12), 0, 0.05, "mean index");
  near(Math.sqrt(mean(spi12.map((v) => v * v))), 1, 0.1, "spread of the index");

  // By hand for three windows: Thom's fit, α = (1 + √(1 + 4A/3)) / 4A with A = ln(mean) − mean(ln),
  // β = mean / α, and the standard normal value of the gamma probability, from the distribution function.
  const A = Math.log(mean(totals)) - mean(totals.map(Math.log));
  const shape = (1 + Math.sqrt(1 + (4 * A) / 3)) / (4 * A);
  const evaluate = async (params: Record<string, unknown>, data: unknown): Promise<any> => {
    const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: "hydromcp:distribution.evaluate", inputs: { params, data } } });
    return r.structuredContent.value;
  };
  const at = [0, 100, 400];
  const probability: number[] = await evaluate({ distribution: "gamma", parameters: { shape, scale: mean(totals) / shape } }, at.map((i) => totals[i]));
  const expected: number[] = await evaluate({ distribution: "normal", parameters: { mean: 0, sd: 1 }, what: "quantile" }, probability);
  at.forEach((i, k) => near(spi12[i], expected[k], 1e-6, `the index of window ${i}`));

  // One fit for all windows leaves the seasons in a 1-month index; one per month takes them out.
  const month = (xs: number[], m: number): number => mean(xs.filter((_, i) => i % 12 === m));
  const plain: number[] = await call("hydro.spiCompute", { params: { scale: 1 }, data: rain });
  const seasonal: number[] = await call("hydro.spiCompute", { params: { scale: 1, period: 12 }, data: rain });
  assert.ok(month(plain, 3) > 0.5 && month(plain, 9) < -0.5, `wet and dry months without a period: ${month(plain, 3)}, ${month(plain, 9)}`);
  for (let m = 0; m < 12; m++) near(month(seasonal, m), 0, 0.1, `mean index of month ${m + 1} with a period`);

  // A window with no rain has the share of such windows as its probability: 1 in 4 here is −0.674.
  const withDry = Array.from({ length: 80 }, (_, i) => (i % 4 === 0 ? 0 : 10 + 20 * next()));
  const dry: number[] = await call("hydro.spiCompute", { params: { scale: 1 }, data: withDry });
  near(dry[0], -0.6745, 0.0005, "the index of a window with no rain");
  assert.ok(dry.every((v, i) => i % 4 === 0 || v > dry[0]), "a window with rain is above one without");
  assert.match(await refused("hydro.spiCompute", { params: { scale: 3 }, data: [5, 8, 2, 0, 9, 4, 7, 1] }), /too few to fit a distribution/);
  assert.match(await refused("hydro.spiCompute", { data: [5, null, 2] }), /missing values/);
});

test("syntheticalc gives the same basin the same times in either unit system (A: by hand, C)", async () => {
  // NRCS lag equation by hand: 5,000 ft, CN 75 (S = 3.333 in), 2%:
  // 5000^0.8 × 4.333^0.7 / (1900 × √2) = 910.28 × 2.7911 / 2687.0 = 0.9455 h, and Tc = L / 0.6.
  const us = await call("hydro.syntheticalc", { params: { type: "SCS", unit: "si" }, args: { l: 5000, slope: 2, cn: 75 } });
  near(us.LagTime, 0.9455, 0.0005, "lag");
  near(us.TimeConc, 0.9455 / 0.6, 0.001, "time of concentration");
  near(us.MaxRetention, 10 / 3, 1e-9, "retention in inches");
  const metric = await call("hydro.syntheticalc", { params: { type: "SCS", unit: "m" }, args: { l: 5000 * 0.3048, slope: 2, cn: 75 } });
  near(metric.LagTime, us.LagTime, 1e-9, "lag of the same basin in metres");
  near(metric.MaxRetention, 25400 / 75 - 254, 1e-9, "retention in mm");

  // Kerby by hand: 500 ft of overland flow, N = 0.4, 2%: 0.828 × 200^0.467 × 0.02^−0.235 = 24.65 min.
  // Kirpich by hand: 2,000 ft of channel at 1%: 0.0078 × 2000^0.77 × 0.01^−0.385 = 15.99 min.
  const kk = await call("hydro.syntheticalc", { params: { type: "kerby-kirpich", unit: "si" }, args: { l: 2000, slope: 1, N: 0.4, overlandLength: 500, overlandSlope: 2 } });
  near(kk.OverlandTime * 60, 24.65, 0.03, "Kerby overland time, minutes");
  near(kk.ChannelTime * 60, 15.99, 0.03, "Kirpich channel time, minutes");
  near(kk.TimeConc, (24.65 + 15.99) / 60, 0.001, "time of concentration");
  const kkMetric = await call("hydro.syntheticalc", { params: { type: "kerby-kirpich", unit: "m" }, args: { l: 2000 * 0.3048, slope: 1, N: 0.4, overlandLength: 500 * 0.3048, overlandSlope: 2 } });
  near(kkMetric.TimeConc, kk.TimeConc, 0.002 * kk.TimeConc, "the same basin in metres");
  // The overland time depends on the flow length, which HydroLang's dropped.
  const longer = await call("hydro.syntheticalc", { params: { type: "kerby-kirpich", unit: "si" }, args: { l: 2000, slope: 1, N: 0.4, overlandLength: 1000, overlandSlope: 2 } });
  near(longer.OverlandTime / kk.OverlandTime, 2 ** 0.467, 1e-9, "twice the overland length");

  const kerby = await call("hydro.syntheticalc", { params: { type: "kerby", unit: "si" }, args: { l: 500, slope: 2, manning: 0.4 } });
  near(kerby.TimeConc * 60, 24.65, 0.03, "Kerby alone, minutes");
  const kerbyMetric = await call("hydro.syntheticalc", { params: { type: "kerby", unit: "m" }, args: { l: 500 * 0.3048, slope: 2, manning: 0.4 } });
  near(kerbyMetric.TimeConc, kerby.TimeConc, 0.002 * kerby.TimeConc, "Kerby for the same slope in metres");
  assert.match(await refused("hydro.syntheticalc", { params: { type: "SCS", unit: "metric" }, args: { l: 1, slope: 1, cn: 70 } }), /unit must be 'si'/);
});

test("dimunithydro returns numbers, and unithydrocons makes a unit hydrograph that holds one unit of runoff (C, and A: by hand)", async () => {
  const [ratios, flows] = await call("hydro.dimunithydro", { params: { timeStep: 0.5, numhours: 3 }, args: { type: "lp3", lambda: 2, tpeak: 1 } });
  assert.deepEqual(ratios, [0, 0.5, 1, 1.5, 2, 2.5, 3]);
  assert.ok(flows.every((v: unknown) => typeof v === "number"), `flow ratios as numbers: ${JSON.stringify(flows)}`);
  // (1/λ)(1.5 t)^λ exp(−1.5 t^λ) at t = 1, λ = 2: 0.5 × 2.25 × e^−1.5 = 0.251.
  near(flows[2], 0.251, 0.0005, "lp3 at the peak time");
  // The NRCS gamma shape peaks at 1 where t = tp.
  const [, gamma] = await call("hydro.dimunithydro", { params: { timeStep: 0.5, numhours: 3 }, args: { type: "gamma", prf: 484 } });
  assert.equal(gamma[2], 1);
  assert.equal(Math.max(...gamma), 1);

  // 1 mi², hourly flows over a baseflow of 10 ft³/s: direct runoff 0, 100, 200, 100, 0.
  // Its volume is 400 × 3600 ft³ over 5280² ft²: 0.6198 inches. Each ordinate is the flow ÷ 0.6198.
  const us = await call("hydro.unithydrocons", { params: { drainagearea: 1, type: "obs", units: "si" }, args: { baseflow: 10 }, data: [[0, 1, 2, 3, 4], [10, 110, 210, 110, 10]] });
  near(us.totalvol, 0.61983, 0.00001, "runoff depth, inches");
  allNear(us.unithydro[1], [0, 161.33, 322.67, 161.33, 0], 0.01, "unit hydrograph");
  assert.deepEqual(us.unithydro[0], [0, 1, 2, 3, 4]);
  // The property that defines it: its volume is one inch over the basin.
  near(sum(us.unithydro[1]) * 3600, 5280 ** 2 / 12, 1e-6, "volume of the unit hydrograph, ft³");
  // Metric: 5 km², direct runoff 0, 20, 50, 30, 0 m³/s at 2-hour steps is 720,000 m³: 14.4 cm.
  const metric = await call("hydro.unithydrocons", { params: { drainagearea: 5, type: "obs", units: "m" }, data: [[0, 2, 4, 6, 8], [0, 20, 50, 30, 0]] });
  near(metric.totalvol, 14.4, 1e-9, "runoff depth, cm");
  near(sum(metric.unithydro[1]) * 7200, 5e6 * 0.01, 1e-6, "volume of the unit hydrograph, m³");
  // A flow under the baseflow is no runoff.
  const under = await call("hydro.unithydrocons", { params: { drainagearea: 1, type: "obs", units: "si" }, args: { baseflow: 10 }, data: [[0, 1, 2, 3], [5, 110, 210, 8]] });
  assert.deepEqual([under.unithydro[1][0], under.unithydro[1][3]], [0, 0]);
  assert.match(await refused("hydro.unithydrocons", { params: { drainagearea: 1, type: "obs", units: "si" }, data: [[0, 1, 3], [1, 5, 2]] }), /one regular step/);
});

test("detectPrecipEvents ends an event on its last wet value, and analyzeEvent measures lags in real time (A: by hand)", async () => {
  // Threshold 5, two dry values end an event: 6, 9, 0, 7 is one (the single 0 does not end it),
  // and 12, 8 runs to the end of the series, where HydroLang's put its end one past the last value.
  const rain = [0, 6, 9, 0, 7, 0, 0, 0, 12, 8];
  const events = await call("hydro.detectPrecipEvents", { args: { threshold: 5, dryGap: 2 }, data: rain });
  assert.deepEqual(events.map((e: any) => [e.startIndex, e.endIndex, e.precip]), [[1, 4, [6, 9, 0, 7]], [8, 9, [12, 8]]]);
  assert.deepEqual([events[1].startDate, events[1].endDate], ["day8", "day9"]);
  // An event with dry values after it that are too few to close it ends on the wet one.
  assert.deepEqual((await call("hydro.detectPrecipEvents", { args: { threshold: 5 }, data: [0, 6, 0] })).map((e: any) => e.endIndex), [1]);

  // The same series with times, as pairs and as two arrays, and with streamflow beside it.
  const days = rain.map((_, i) => `2024-03-${String(i + 1).padStart(2, "0")}T00:00:00Z`);
  const flow = [1, 1, 5, 9, 4, 2, 1, 1, 3, 6];
  const pairs = await call("hydro.detectPrecipEvents", { args: { threshold: 5 }, data: rain.map((v, i) => [days[i], v]) });
  assert.deepEqual(pairs.map((e: any) => [e.startDate, e.endDate]), [[days[1], days[4]], [days[8], days[9]]]);
  const both = await call("hydro.detectPrecipEvents", { args: { threshold: 5, responseWindow: 3 }, data: [[days, rain], [days, flow]] });
  assert.deepEqual([both[0].streamflowWindow, both[0].streamflowDates], [[1, 5, 9], days.slice(1, 4)]);
  assert.deepEqual(both[1].streamflowWindow, [3, 6]);

  // One event: 12 and 15 on steps 1 and 2, centred at step 1 + 15/27. The flow peaks on step 3:
  // a lag of 1.4444 steps. The baseflow is the 10th percentile, 1; the runoff over steps 1 to 4
  // is 0 + 4 + 8 + 3 = 15 against 27 of rain; the recession runs one step, to the end of the window.
  const event = [{ startIndex: 1, endIndex: 2, precip: [12, 15] }];
  const stream = [1, 1, 5, 9, 4, 2, 1, 6];
  const untimed = await call("hydro.analyzeEvent", { args: { bufferDays: 2 }, data: [event, stream] });
  near(untimed.results[0].lagTimeDays, 3 - (1 + 15 / 27), 1e-9, "lag in steps");
  near(untimed.results[0].runoffRatio, 15 / 27, 1e-12, "runoff ratio");
  assert.deepEqual([untimed.results[0].recessionDurationDays, untimed.results[0].peakFlowDate, untimed.results[0].maxPrecip], [1, "2000-01-04T00:00:00.000Z", 15]);
  assert.equal(untimed.averages.totalEvents, 1);
  // With daily times the lag is the same and the dates are the real ones; HydroLang's gave thousands of days.
  const daily = await call("hydro.analyzeEvent", { args: { bufferDays: 2, streamTimes: days.slice(0, 8) }, data: [event, stream] });
  near(daily.results[0].lagTimeDays, 3 - (1 + 15 / 27), 1e-9, "lag in days");
  assert.equal(daily.results[0].peakFlowDate, "2024-03-04T00:00:00.000Z");
  // With hourly times, as a series with its times, the same steps are 24 times shorter.
  const hourly = await call("hydro.analyzeEvent", { args: { bufferDays: 2 }, data: [event, stream.map((v, i) => [`2024-03-01T${String(i).padStart(2, "0")}:00:00Z`, v])] });
  near(hourly.results[0].lagTimeDays, (3 - (1 + 15 / 27)) / 24, 1e-9, "lag of hourly data, in days");
  near(hourly.results[0].recessionDurationDays, 1 / 24, 1e-12, "recession of hourly data, in days");
});

test("darcysLaw and calculate_tds are the formulas they are named for (A: by hand)", async () => {
  // K = 10 m/day, a gradient of 0.01 and 20 m of saturated thickness: 2 m²/day, in either aquifer.
  const inputs = { data: { hydraulicGradients: [0.01, 0.02], aquiferThickness: [20, 20] } };
  assert.deepEqual(await call("hydro.darcysLaw", { params: { aquiferType: "confined", hydraulicConductivity: 10 }, ...inputs }), [2, 4]);
  assert.deepEqual(await call("hydro.darcysLaw", { params: { aquiferType: "unconfined", hydraulicConductivity: 10 }, ...inputs }), [2, 4]);
  assert.match(await refused("hydro.darcysLaw", { params: { aquiferType: "perched", hydraulicConductivity: 10 }, ...inputs }), /aquiferType must be/);
  // 0.65 × 1,000 µS/cm is 650 mg/L. A raw reading at 30 °C is first brought to 25 °C: ÷ 1.1.
  assert.deepEqual(await call("hydro.calculate_tds", { params: { conductivity_factor: 0.65 }, data: { sensor_reading: [1000, 1200] } }), [650, 780]);
  allNear(await call("hydro.calculate_tds", { params: { conductivity_factor: 0.65 }, data: { sensor_reading: [1000, 1000], temperature: [25, 30] } }), [650, 650 / 1.1], 1e-9, "TDS of raw readings");
});

// ---- interception ----

const interception = (params: Record<string, unknown>, data?: unknown): Promise<any> => call("hydro.rainfallInterceptionModel", data === undefined ? { params } : { params, data });

test("rainfallInterceptionModel: the storm models are their published equations (A: by hand, and as the R package medfate codes two of them)", async () => {
  // Gash and others (1995), as Cui and Jia (2014, eq. 1 to 3) print it and as medfate's
  // interceptionGashDay codes it. S = 1 mm, cover 0.8, E/R = 0.05 per unit canopy:
  // P' = −(1/(0.05 × 0.8)) ln(0.95) = 1.28233 mm. For 20 mm:
  // 0.8 × 1.28233 + 0.8 × 0.05 × (20 − 1.28233) = 1.02586 + 0.74871 = 1.77457. A 1 mm storm loses 0.8.
  const sparse = { model: "gash-sparse", canopyStorageCapacity: 1, canopyCover: 0.8, evaporationRatio: 0.05 };
  allNear(await interception({ ...sparse, totalRainfall: [1, 20] }), [0.8, 1.77457], 0.00001, "sparse Gash");
  // Liu (1997), as medfate's interceptionLiuDay codes it, with the same canopy and E/R = 0.05:
  // 1 × (1 − e^−16) × (1 − 0.05/0.8) + 0.05 × 20 = 0.9375 + 1 = 1.9375.
  near(await interception({ ...sparse, model: "liu", totalRainfall: 20 }), 1.9375, 0.00001, "Liu");

  // Gash (1979), as Schellekens and others (1999, Table 1 and eq. 10) print it. S = 1 mm, p = 0.25,
  // pt = 0.02 (so 0.73 of the rain strikes the canopy), E/R = 0.1, St = 0.1 mm:
  // P' = −(1/0.1) ln(1 − 0.1/0.73) = 1.47324 mm. For 10 mm: 0.73 × 1.47324 + 0.1 × (10 − 1.47324) = 1.92814,
  // and the trunks, which 10 mm fills (St/pt = 5 mm), add 0.1. For 1 mm: 0.73 + 0.02.
  const gash = { model: "gash", canopyStorageCapacity: 1, canopyCover: 0.73, evaporationRatio: 0.1, trunkFraction: 0.02, trunkStorage: 0.1 };
  allNear(await interception({ ...gash, totalRainfall: [1, 10] }), [0.75, 2.02814], 0.00002, "Gash");

  // Merriam (1960) as Kozak and others (2007, eq. 13 to 15) print it. S = 2 mm, 5 mm of rain:
  // 2 (1 − e^−2.5) = 1.83583. With half cover and 0.2 mm/h over 3 h: 0.5 × (1.83583 + 0.6) = 1.21792.
  near(await interception({ model: "merriam", canopyStorageCapacity: 2, totalRainfall: 5 }), 1.83583, 0.00001, "Merriam");
  near(await interception({ model: "merriam", canopyStorageCapacity: 2, totalRainfall: 5, canopyCover: 0.5, evaporationRate: 0.2, duration: 3 }), 1.21792, 0.00001, "Merriam with cover and evaporation");

  // Aston (1979) as LISEM uses it (De Roo and others 1996, eq. 1 and 2). LAI = 3:
  // S = 0.935 + 0.498 × 3 − 0.00575 × 9 = 2.37725 mm, k = 0.138. For 10 mm:
  // 2.37725 × (1 − e^(−1.38/2.37725)) = 2.37725 × (1 − 0.559617) = 1.04690.
  near(await interception({ model: "aston", leafAreaIndex: 3, totalRainfall: 10 }), 1.0469, 0.00005, "Aston");

  assert.match(await refused("hydro.rainfallInterceptionModel", { params: { totalRainfall: 10, canopyStorageCapacity: 1, interceptionCoefficient: 0.5 } }), /model must be 'gash', 'gash-sparse', 'liu', 'merriam', 'aston' or 'rutter'/);
  assert.match(await refused("hydro.rainfallInterceptionModel", { params: { ...gash, evaporationRatio: 0.8, totalRainfall: 10 } }), /never saturates/);
});

test("rainfallInterceptionModel: the models agree where they must, and never lose more than the rain (C)", async () => {
  const storms = [0, 0.2, 0.5, 1, 1.4, 1.5, 2, 5, 10, 25, 60, 150];
  const gash = { model: "gash", canopyStorageCapacity: 1.2, canopyCover: 0.7, evaporationRatio: 0.07, trunkFraction: 0.03, trunkStorage: 0.15 };
  const losses: number[] = await interception({ ...gash, totalRainfall: storms });
  // The loss rises with the rain without a jump where the canopy saturates, and is never more than the rain.
  losses.forEach((loss, i) => {
    assert.ok(loss <= storms[i] + 1e-12, `a ${storms[i]} mm storm lost ${loss} mm`);
    if (i > 0) assert.ok(loss >= losses[i - 1], `the loss fell from ${storms[i - 1]} to ${storms[i]} mm`);
  });
  // Either side of the saturating rainfall, −(1.2/0.07) ln(0.9) = 1.80618 mm, the two branches meet.
  const [below, above]: number[] = await interception({ ...gash, totalRainfall: [1.80617, 1.80619] });
  near(above - below, 0, 0.0001, "the step at the saturating rainfall");

  // The sparse model is the 1979 one with the evaporation per unit canopy: e = cover × the ratio.
  allNear(await interception({ ...gash, model: "gash-sparse", evaporationRatio: 0.1, totalRainfall: storms }), losses, 1e-12, "sparse Gash with 0.07/0.7");
  // With no evaporation during the storm a large storm loses what the canopy and the trunks hold.
  near(await interception({ ...gash, evaporationRatio: 0, totalRainfall: 60 }), 1.2 + 0.15, 1e-12, "storage alone");
  // In a long storm every model with evaporation loses it at the same rate: e per mm of rain.
  for (const model of ["gash", "liu"]) {
    const [a, b]: number[] = await interception({ ...gash, model, trunkFraction: 0, trunkStorage: 0, totalRainfall: [100, 200] });
    near(b - a, 0.07 * 100, 1e-9, `${model}: loss over another 100 mm`);
  }
  // Merriam and Aston fill towards the storage and stay under it.
  const merriam: number[] = await interception({ model: "merriam", canopyStorageCapacity: 1.2, totalRainfall: storms });
  assert.ok(merriam.every((v, i) => v <= Math.min(1.2, storms[i]) + 1e-12 && (i === 0 || v >= merriam[i - 1])), `Merriam: ${merriam}`);
  near(merriam[merriam.length - 1], 1.2, 1e-9, "Merriam in a very large storm");
});

test("rainfallInterceptionModel: Rutter's water balance closes, and gives Gash's loss under Gash's assumptions (C)", async () => {
  // 5 hours at 3 mm/h, then two days to dry, in 10-minute steps; 0.3 mm/h from a wet canopy throughout.
  const rain = [...new Array(30).fill(0.5), ...new Array(288).fill(0)];
  const canopy = { canopyStorageCapacity: 1, canopyCover: 0.75, evaporationRate: 0.3, timestep: 10 };
  const r = await interception({ model: "rutter", ...canopy, trunkFraction: 0.05 }, rain);
  // Every millimetre is throughfall, stemflow, evaporated, or still on the canopy.
  near(r.throughfall + r.stemflow + r.interceptionLoss + r.storageLeft, 15, 1e-9, "water balance");
  near(r.stemflow, 0.05 * 15, 1e-12, "stemflow");
  near(sum(r.throughfallSeries), r.throughfall, 1e-9, "throughfall series");
  assert.equal(r.throughfallSeries.length, rain.length);
  assert.ok(r.interceptionLoss > 1 && r.interceptionLoss < 4, `loss ${r.interceptionLoss}`);

  // Gash's model is Rutter's with a constant rainfall and evaporation rate, a canopy that drains
  // to its capacity at once, and a canopy that dries after the storm. With the drainage made
  // fast, the loss and the little still drying should be Gash's: −(1/0.1) ln(1 − 0.1/0.75) = 1.43101 mm
  // to saturate, and 0.75 × 1.43101 + 0.1 × (15 − 1.43101) = 2.43016 mm lost.
  const fast = await interception({ model: "rutter", ...canopy, drainageRate: 10 }, rain);
  const gash: number = await interception({ model: "gash", canopyStorageCapacity: 1, canopyCover: 0.75, evaporationRatio: 0.1, totalRainfall: 15 });
  near(gash, 2.43016, 0.00002, "Gash by hand");
  near(fast.interceptionLoss + fast.storageLeft, gash, 0.005, "Rutter with fast drainage against Gash");
  assert.ok(fast.storageLeft < 0.001, `the canopy has dried: ${fast.storageLeft} mm left`);
  // With no evaporation nothing is lost: the canopy holds its capacity and the rest comes through.
  const none = await interception({ model: "rutter", ...canopy, evaporationRate: 0, drainageRate: 10 }, rain);
  near(none.interceptionLoss, 0, 1e-12, "loss with no evaporation");
  near(none.storageLeft, 1, 1e-6, "water held with no evaporation");
  assert.match(await refused("hydro.rainfallInterceptionModel", { params: { model: "rutter", canopyStorageCapacity: 1 }, data: rain }), /timestep is required/);
});

test("no listed function is HydroLang's with a known fault", async () => {
  const r: any = await client.callTool({ name: "list_analysis_functions", arguments: { limit: 200 } });
  assert.doesNotMatch(r.content[0].text, /\[known fault\]|\[does not work\]/);
});

// ---- spread, and the tests that give a p-value ----

test("stddev and variance are the sample ones, as R's sd() and var() (A: by hand)", async () => {
  // 2, 4, 4, 4, 5, 5, 7, 9: mean 5, squared deviations 32. Sample: 32/7; population: 32/8.
  const data = [2, 4, 4, 4, 5, 5, 7, 9];
  near(await call("stats.variance", { data }), 32 / 7, 1e-12, "sample variance");
  near(await call("stats.stddev", { data }), Math.sqrt(32 / 7), 1e-12, "sample standard deviation");
  assert.equal(await call("stats.variance", { params: { population: true }, data }), 4);
  assert.equal(await call("stats.stddev", { params: { population: true }, data }), 2);
  assert.match(await refused("stats.stddev", { data: [5] }), /needs at least 2 value/);
  assert.equal(await call("stats.stddev", { params: { population: true }, data: [5] }), 0);
});

test("anova gives R's F and p for the PlantGrowth data (B: summary(aov(weight ~ group, PlantGrowth)))", async () => {
  // R: F value 4.846 on 2 and 27 degrees of freedom, Pr(>F) 0.0159.
  const ctrl = [4.17, 5.58, 5.18, 6.11, 4.5, 4.61, 5.17, 4.53, 5.33, 5.14];
  const trt1 = [4.81, 4.17, 4.41, 3.59, 5.87, 3.83, 6.03, 4.89, 4.32, 4.69];
  const trt2 = [6.31, 5.12, 5.54, 5.5, 5.37, 5.29, 4.92, 6.15, 5.8, 5.26];
  const r = await call("stats.anova", { data: [ctrl, trt1, trt2] });
  near(r.F, 4.846, 0.0005, "F");
  near(r.p, 0.01591, 0.000005, "p");
  assert.deepEqual([r.dfBetween, r.dfWithin], [2, 27]);
});

test("mannWhitney and wilcoxonSignedRank give R's wilcox.test p-values (B: the examples of its help page; A: by hand)", async () => {
  // wilcox.test(x, y, alternative = "g") on R's help-page data: W = 35, p = 0.1272 one-sided,
  // so 0.2544 two-sided; exact, since the samples are small and nothing ties.
  const x = [0.8, 0.83, 1.89, 1.04, 1.45, 1.38, 1.91, 1.64, 0.73, 1.46];
  const y = [1.15, 0.88, 0.9, 0.74, 1.21];
  const u = await call("stats.mannWhitney", { data: { sample1: x, sample2: y } });
  assert.deepEqual([u.U, u.method], [15, "exact"]);
  near(u.p, 0.2544, 0.00005, "exact two-sided p");
  // With ties, the normal approximation with both corrections. By hand for 1, 2, 2, 3 against
  // 2, 3, 4, 5: U = 2.5, σ = √((16/12)(9 − 30/56)) = 3.3594, z = (2.5 − 8 + 0.5)/σ = −1.4884, p = 0.1367.
  const tied = await call("stats.mannWhitney", { data: { sample1: [1, 2, 2, 3], sample2: [2, 3, 4, 5] } });
  near(tied.U, 2.5, 1e-12, "U with ties");
  near(tied.p, 0.1367, 0.0005, "corrected normal p");
  assert.match(tied.method, /normal approximation/);

  // wilcox.test(x, y, paired = TRUE, alternative = "greater") on R's help-page data: V = 40,
  // p = 0.01953 one-sided, so W = 45 − 40 = 5 and 0.03906 two-sided: 10 of the 512 sign patterns have a sum of 5 or less.
  const before = [1.83, 0.5, 1.62, 2.48, 1.68, 1.88, 1.55, 3.06, 1.3];
  const after = [0.878, 0.647, 0.598, 2.05, 1.06, 1.29, 1.06, 3.14, 1.29];
  const w = await call("stats.wilcoxonSignedRank", { data: { sample1: before, sample2: after } });
  assert.deepEqual([w.W, w.n, w.method], [5, 9, "exact"]);
  near(w.p, 20 / 512, 1e-12, "exact two-sided p");
  // A zero difference and ties: differences 1, 2, 2, −1, (0), 3. Ranks 1.5, 3.5, 3.5, 1.5, 5;
  // V = 13.5, W = 1.5, σ = √(5·6·11/24 − 12/48) = √13.5, z = (13.5 − 7.5 − 0.5)/σ = 1.4969, p = 0.1344.
  const zero = await call("stats.wilcoxonSignedRank", { data: { sample1: [2, 3, 4, 1, 5, 6], sample2: [1, 1, 2, 2, 5, 3] } });
  assert.deepEqual([zero.W, zero.n], [1.5, 5]);
  near(zero.p, 0.1344, 0.0005, "corrected normal p");
});

test("andersonDarling uses the sample standard deviation and D'Agostino and Stephens' p (A: by hand, C)", async () => {
  const data = [2.1, 2.9, 3.2, 3.6, 3.8, 4.1, 4.4, 4.9, 5.3, 6.2];
  const r = await call("stats.andersonDarling", { data });
  // A² by hand: standardize with the sample standard deviation, take the normal probabilities
  // through the distribution function, and sum (2i − 1)[ln F_i + ln(1 − F_(n+1−i))].
  const mean = data.reduce((a, b) => a + b, 0) / data.length;
  const sd = Math.sqrt(data.reduce((s, v) => s + (v - mean) ** 2, 0) / (data.length - 1));
  const probs: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: "hydromcp:distribution.evaluate", inputs: { params: { distribution: "normal", parameters: { mean, sd } }, data } } });
  const F: number[] = probs.structuredContent.value;
  const n = data.length;
  const A2 = -n - F.reduce((s, f, i) => s + (2 * i + 1) * (Math.log(f) + Math.log(1 - F[n - 1 - i])), 0) / n;
  near(r.A2, A2, 1e-9, "A²");
  near(r.A2_adj, A2 * (1 + 0.75 / n + 2.25 / n ** 2), 1e-9, "A*");
  // The p for A* between 0.34 and 0.6 is exp(0.9177 − 4.279 A* − 1.38 A*²); Milivojevich's
  // worked example prints 0.276 for A* = 0.450.
  near(Math.exp(0.9177 - 4.279 * 0.45 - 1.38 * 0.45 ** 2), 0.276, 0.0005, "the published p");
  assert.ok(r.p > 0.05 && r.significant === false, `p ${r.p}`);
  // 200 draws from an exponential distribution are not normal.
  const skewed: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: "hydromcp:distribution.sample", inputs: { params: { distribution: "exponential", parameters: { rate: 1 }, n: 200, seed: 4 } } } });
  const draws = skewed.structuredContent.kind === "inline" ? skewed.structuredContent.value : await ctx.store.get(skewed.structuredContent.descriptor.handle);
  const e = await call("stats.andersonDarling", { params: { alpha: 0.01 }, data: draws });
  assert.ok(e.p < 0.001 && e.significant, `p ${e.p}`);
  assert.match(await refused("stats.andersonDarling", { data: [1, 2, 3] }), /at least 8 values/);
});
