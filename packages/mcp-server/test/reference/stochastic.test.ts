// Random draws and probability distributions on the gateway, against
// answers from outside the code:
//   A  values any table of the distribution gives, and Bulletin 17B's frequency factors and
//      confidence limits
//   C  properties that must hold: the same seed gives the same draws, a quantile undoes a
//      cumulative probability, a large sample has the distribution's mean and variance
// Every call goes through invoke_analysis_function, as a client's would.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext } from "../../src/context.ts";
import { createServer } from "../../src/server.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const load = (rel: string): any => JSON.parse(readFileSync(join(here, rel), "utf8"));

let ctx: ServerContext;
let client: Client;
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "stoch-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "stochastic-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

async function reply(id: string, inputs: Record<string, unknown>): Promise<any> {
  const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs } });
  assert.ok(!r.isError, `${id}: ${r.content?.[0]?.text}`);
  return r;
}
async function call(id: string, inputs: Record<string, unknown>): Promise<any> {
  const s = (await reply(id, inputs)).structuredContent;
  return s.kind === "inline" ? s.value : await ctx.store.get(s.descriptor.handle);
}
async function refused(id: string, inputs: Record<string, unknown>): Promise<string> {
  const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs } });
  assert.equal(r.isError, true, `${id} should have been refused`);
  return r.content[0].text;
}
const evaluate = (distribution: string, parameters: Record<string, number>, what: string, data: unknown): Promise<any> =>
  call("hydromcp:distribution.evaluate", { params: { distribution, parameters, what }, data });
const near = (got: number, want: number, tolerance: number, what: string): void =>
  assert.ok(Math.abs(got - want) <= tolerance, `${what}: got ${got}, want ${want} ± ${tolerance}`);

// ---- distribution.evaluate ----

test("distribution.evaluate gives the tabulated values of each distribution (A)", async () => {
  const cases: [string, Record<string, number>, string, number, number][] = [
    // Standard normal: 97.5% lies below 1.96.
    ["normal", { mean: 0, sd: 1 }, "cdf", 1.96, 0.975002],
    ["normal", { mean: 0, sd: 1 }, "quantile", 0.975, 1.959964],
    ["normal", { mean: 10, sd: 2 }, "pdf", 10, 0.199471],
    ["lognormal", { mean_ln: 2, sd_ln: 0.5 }, "quantile", 0.5, Math.exp(2)],
    ["lognormal", { mean_ln: 0, sd_ln: 1 }, "cdf", 1, 0.5],
    // Gamma with shape 2: 1 − 3e⁻² below 2.
    ["gamma", { shape: 2, scale: 1 }, "cdf", 2, 1 - 3 * Math.exp(-2)],
    ["gamma", { shape: 2, scale: 1 }, "pdf", 2, 2 * Math.exp(-2)],
    // Chi-square on 1 degree of freedom is gamma(½, 2): its 95% point is 3.841.
    ["gamma", { shape: 0.5, scale: 2 }, "quantile", 0.95, 3.841459],
    ["exponential", { rate: 0.5 }, "cdf", 2, 1 - Math.exp(-1)],
    ["exponential", { rate: 0.5 }, "quantile", 0.5, 2 * Math.LN2],
    ["uniform", { min: 2, max: 6 }, "cdf", 3, 0.25],
    ["weibull", { shape: 2, scale: 3 }, "cdf", 3, 1 - Math.exp(-1)],
    ["beta", { alpha: 2, beta: 2 }, "pdf", 0.5, 1.5],
    ["beta", { alpha: 2, beta: 2 }, "cdf", 0.25, 0.15625],
    // Gumbel: e⁻¹ of the probability lies below the location.
    ["gumbel", { location: 10, scale: 3 }, "cdf", 10, Math.exp(-1)],
    ["gumbel", { location: 10, scale: 3 }, "quantile", 0.99, 10 - 3 * Math.log(-Math.log(0.99))],
    // GEV, heavy tail (Hosking k = −0.2): F(1) = exp(−1.2⁻⁵).
    ["gev", { location: 0, scale: 1, shape: -0.2 }, "cdf", 1, Math.exp(-(1.2 ** -5))],
    ["gev", { location: 0, scale: 1, shape: -0.2 }, "pdf", 1, 1.2 ** -6 * Math.exp(-(1.2 ** -5))],
    ["bernoulli", { p: 0.3 }, "pdf", 1, 0.3],
    ["binomial", { n: 4, p: 0.5 }, "pdf", 2, 0.375],
    ["binomial", { n: 4, p: 0.5 }, "cdf", 2, 0.6875],
    ["geometric", { p: 0.5 }, "pdf", 3, 0.125],
    ["poisson", { rate: 2 }, "pdf", 0, Math.exp(-2)],
    ["poisson", { rate: 2 }, "cdf", 2, 5 * Math.exp(-2)],
  ];
  for (const [distribution, parameters, what, at, want] of cases) {
    near(await evaluate(distribution, parameters, what, at), want, 2e-6, `${distribution} ${what} at ${at}`);
  }
});

test("distribution.evaluate: a quantile undoes a cumulative probability, and GEV with shape 0 is Gumbel (C)", async () => {
  const continuous: [string, Record<string, number>][] = [
    ["normal", { mean: 5, sd: 2 }], ["lognormal", { mean_ln: 1, sd_ln: 0.4 }], ["gamma", { shape: 3.5, scale: 2 }], ["exponential", { rate: 0.2 }],
    ["uniform", { min: -1, max: 4 }], ["weibull", { shape: 1.5, scale: 10 }], ["beta", { alpha: 2, beta: 5 }], ["gumbel", { location: 100, scale: 25 }],
    ["gev", { location: 100, scale: 25, shape: -0.15 }], ["gev", { location: 100, scale: 25, shape: 0.2 }],
    // Pearson III on both sides of the skew of 0.2 where its computation changes, and both signs.
    ["pearson3", { mean: 50, sd: 10, skew: 0.7 }], ["pearson3", { mean: 50, sd: 10, skew: -1.4 }], ["pearson3", { mean: 50, sd: 10, skew: 0.1 }],
    ["pearson3", { mean: 50, sd: 10, skew: -0.15 }], ["logpearson3", { mean_log10: 3.4, sd_log10: 0.25, skew_log10: 0.7 }],
    ["logpearson3", { mean_log10: 3.4, sd_log10: 0.25, skew_log10: -0.1 }],
  ];
  const probabilities = [0.01, 0.1, 0.5, 0.9, 0.99, 0.999];
  for (const [distribution, parameters] of continuous) {
    const values: number[] = await evaluate(distribution, parameters, "quantile", probabilities);
    for (let i = 1; i < values.length; i++) assert.ok(values[i] > values[i - 1], `${distribution}: the quantiles do not rise`);
    const back: number[] = await evaluate(distribution, parameters, "cdf", values);
    back.forEach((p, i) => near(p, probabilities[i], 1e-7, `${distribution} cdf(quantile(${probabilities[i]}))`));
  }
  const gumbel = await evaluate("gumbel", { location: 100, scale: 25 }, "quantile", probabilities);
  assert.deepEqual(await evaluate("gev", { location: 100, scale: 25, shape: 0 }, "quantile", probabilities), gumbel);
  // At 0 and 1 a quantile is the end of the range.
  // An infinite end is text: JSON has no infinity, and null means no value.
  const [none, all] = ["-Infinity", "Infinity"];
  const ends: [string, Record<string, number>, (number | string)[]][] = [
    ["normal", { mean: 0, sd: 1 }, [none, all]], ["gamma", { shape: 2, scale: 5 }, [0, all]], ["beta", { alpha: 2, beta: 2 }, [0, 1]],
    ["uniform", { min: 2, max: 6 }, [2, 6]], ["gev", { location: 0, scale: 1, shape: 0.2 }, [none, 5]], ["poisson", { rate: 2 }, [0, all]],
    ["binomial", { n: 4, p: 0.5 }, [0, 4]], ["pearson3", { mean: 0, sd: 1, skew: 0.5 }, [-4, all]], ["pearson3", { mean: 0, sd: 1, skew: -0.5 }, [none, 4]],
  ];
  for (const [distribution, parameters, want] of ends) assert.deepEqual(await evaluate(distribution, parameters, "quantile", [0, 1]), want, `${distribution}: the ends of its range`);
  // What a client receives is what JSON carries.
  assert.deepEqual(JSON.parse(JSON.stringify(await evaluate("gumbel", { location: 0, scale: 1 }, "quantile", [0, 0.5, 1]))), [none, -Math.log(Math.LN2), all]);
  // A discrete quantile is the smallest outcome whose cumulative probability reaches it.
  assert.deepEqual(await evaluate("binomial", { n: 4, p: 0.5 }, "quantile", [0.3, 0.6875, 0.7]), [1, 2, 3]);
  assert.deepEqual(await evaluate("poisson", { rate: 2 }, "quantile", [0.1, 0.5, 0.9]), [0, 2, 4]);
  assert.deepEqual(await evaluate("geometric", { p: 0.5 }, "quantile", [0.5, 0.75, 0.76]), [1, 2, 3]);
});

test("distribution.evaluate takes the parameters a frequency fit reports (C)", async () => {
  const peaks = [612, 840, 1050, 760, 930, 1120, 680, 990, 870, 1210, 720, 800];
  for (const distribution of ["gumbel", "lognormal", "logpearson3", "gev"]) {
    const fitted = await call("hydromcp:frequency.analysis", { params: { distribution, returnPeriods: [100] }, data: peaks });
    const { distribution: name, method, n, mean, sd, l_skew, ...parameters } = fitted.fit;
    // The fit reports its parameters to 4 decimals, which moves a quantile computed from log10
    // moments by up to 0.1%, and one from the others by less.
    const tolerance = (distribution === "logpearson3" ? 0.001 : 0.0002) * fitted.quantiles[0].estimate + 0.5;
    near(await evaluate(name, parameters, "quantile", 0.99), fitted.quantiles[0].estimate, tolerance, `${distribution}: the 100-year value from the fit's parameters`);
    // The whole fit can be handed over, and 99% of the probability lies below its 100-year value.
    near(await call("hydromcp:distribution.evaluate", { params: { distribution: name, parameters: fitted.fit }, data: fitted.quantiles[0].estimate }), 0.99, 0.0005, `${distribution}: cdf at the 100-year value`);
  }
});

// Bulletin 17B, Appendix 3, as printed in its Table 12-3: the standardized Pearson III value at
// each exceedance probability, for a skew of 0.7.
test("distribution.evaluate gives Bulletin 17B's Pearson III frequency factors (A)", async () => {
  const ref = load("expected/frequency-fishkill-creek-17b.json").frequencyFactors;
  const standard = { mean: 0, sd: 1, skew: ref.skew };
  for (const [exceedance, k] of Object.entries(ref.byExceedanceProbability) as [string, number][]) {
    near(await evaluate("pearson3", standard, "quantile", 1 - Number(exceedance)), k, ref.tolerance, `K at an exceedance probability of ${exceedance}`);
    near(await evaluate("pearson3", standard, "cdf", k), 1 - Number(exceedance), 1e-6, `the probability below K = ${k}`);
    // A negative skew is the same curve reversed: the appendix's rows for −0.7 are these, negated.
    near(await evaluate("pearson3", { ...standard, skew: -ref.skew }, "quantile", Number(exceedance)), -k, ref.tolerance, `K for a skew of −${ref.skew}`);
  }
  // Log-Pearson III is Pearson III of log10 x: with the bulletin's moments, 10^(mean + K sd).
  const lp3 = { mean_log10: 3.3684, sd_log10: 0.2456, skew_log10: 0.7 };
  near(await evaluate("logpearson3", lp3, "quantile", 0.99), 10 ** (3.3684 + 2.82359 * 0.2456), 0.5, "the 100-year flow of Example 1");
  // With no skew both are the normal and the lognormal.
  near(await evaluate("pearson3", { mean: 5, sd: 2, skew: 0 }, "cdf", 7), await evaluate("normal", { mean: 5, sd: 2 }, "cdf", 7), 1e-12, "no skew");
  // The density is the slope of the cumulative probability.
  for (const skew of [0.7, -0.7, 0.1]) {
    const p = { mean_log10: 3.4, sd_log10: 0.25, skew_log10: skew };
    const [lo, hi]: number[] = await evaluate("logpearson3", p, "cdf", [2999.5, 3000.5]);
    near(await evaluate("logpearson3", p, "pdf", 3000), hi - lo, 1e-9, `log-Pearson III density at a skew of ${skew}`);
  }
});

// Callers also write the parameters beside the distribution's name. That is taken; it is not described.
test("distribution functions take parameters written beside the distribution's name", async () => {
  const nested = await evaluate("gamma", { shape: 2, scale: 5 }, "quantile", [0.1, 0.9]);
  assert.deepEqual(await call("hydromcp:distribution.evaluate", { params: { distribution: "gamma", shape: 2, scale: 5, what: "quantile" }, data: [0.1, 0.9] }), nested);
  // One inside wins over one beside.
  assert.deepEqual(await call("hydromcp:distribution.evaluate", { params: { distribution: "gamma", parameters: { shape: 2 }, shape: 9, scale: 5, what: "quantile" }, data: [0.1, 0.9] }), nested);
  const draws = await call("hydromcp:distribution.sample", { params: { distribution: "gamma", parameters: { shape: 2, scale: 5 }, n: 4, seed: 5 } });
  assert.deepEqual(await call("hydromcp:distribution.sample", { params: { distribution: "gamma", shape: 2, scale: 5, n: 4, seed: 5 } }), draws);
  // n beside the name is the number of draws, so binomial's n has to go inside.
  assert.match(await refused("hydromcp:distribution.sample", { params: { distribution: "binomial", p: 0.5, n: 10 } }), /binomial needs n inside parameters: beside it, n is the number of draws/);
  const coins: number[] = await call("hydromcp:distribution.sample", { params: { distribution: "binomial", parameters: { n: 10 }, p: 0.5, n: 6, seed: 5 } });
  assert.ok(coins.length === 6 && coins.every((v) => Number.isInteger(v) && v >= 0 && v <= 10));
  const d: any = await client.callTool({ name: "describe_analysis_function", arguments: { id: "hydromcp:distribution.evaluate" } });
  assert.doesNotMatch(d.content[0].text, /beside/);
});

test("distribution.evaluate says what is wrong with a call", async () => {
  assert.match(await refused("hydromcp:distribution.evaluate", { params: { distribution: "normal", parameters: { mean: 0 } }, data: 1 }), /needs the parameters mean, sd; sd is missing/);
  assert.match(await refused("hydromcp:distribution.evaluate", { params: { distribution: "pareto", parameters: {} }, data: 1 }), /distribution must be one of normal, lognormal, gamma/);
  assert.match(await refused("hydromcp:distribution.evaluate", { params: { distribution: "normal", parameters: [0, 1] }, data: 1 }), /parameters must be an object: mean, sd/);
  assert.match(await refused("hydromcp:distribution.evaluate", { params: { distribution: "gamma", parameters: { shape: -1, scale: 1 } }, data: 1 }), /shape must be above 0/);
  assert.match(await refused("hydromcp:distribution.evaluate", { params: { distribution: "normal", parameters: { mean: 0, sd: 1 }, what: "quantile" }, data: 1.5 }), /probability from 0 to 1/);
});

// ---- distribution.sample and seeds ----

test("distribution.sample repeats from a seed and has the distribution's mean and variance (C)", async () => {
  const params = { distribution: "gamma", parameters: { shape: 2, scale: 5 }, n: 5, seed: 42 };
  const first: number[] = await call("hydromcp:distribution.sample", { params });
  assert.deepEqual(await call("hydromcp:distribution.sample", { params }), first);
  assert.notDeepEqual(await call("hydromcp:distribution.sample", { params: { ...params, seed: 43 } }), first);
  // With no seed one is chosen, and the reply says which: sending it back gives the same draws.
  const unseeded = await reply("hydromcp:distribution.sample", { params: { ...params, seed: undefined } });
  const seed = unseeded.structuredContent.seed;
  assert.match(unseeded.content[0].text, new RegExp(`seed ${seed}; send params.seed: ${seed} to repeat`));
  assert.deepEqual(await call("hydromcp:distribution.sample", { params: { ...params, seed } }), unseeded.structuredContent.value);

  // Gamma(2, 5): mean 10, variance 50. Poisson(3): mean and variance 3.
  const stats = (xs: number[]): [number, number] => {
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    return [m, xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length];
  };
  const [gm, gv] = stats(await call("hydromcp:distribution.sample", { params: { ...params, n: 100000, seed: 7 } }));
  near(gm, 10, 0.1, "gamma sample mean");
  near(gv, 50, 1.5, "gamma sample variance");
  const poisson: number[] = await call("hydromcp:distribution.sample", { params: { distribution: "poisson", parameters: { rate: 3 }, n: 100000, seed: 7 } });
  assert.ok(poisson.every((v) => Number.isInteger(v) && v >= 0), "a Poisson draw is not a count");
  const [pm, pv] = stats(poisson);
  near(pm, 3, 0.03, "Poisson sample mean");
  near(pv, 3, 0.06, "Poisson sample variance");

  // Pearson III has the mean, standard deviation and skew it is given, by either computation.
  for (const skew of [0.9, -0.9, 0.15]) {
    const xs: number[] = await call("hydromcp:distribution.sample", { params: { distribution: "pearson3", parameters: { mean: 20, sd: 4, skew }, n: 200000, seed: 7 } });
    const [m, v] = stats(xs);
    near(m, 20, 0.05, `Pearson III sample mean at a skew of ${skew}`);
    near(Math.sqrt(v), 4, 0.05, `Pearson III sample standard deviation at a skew of ${skew}`);
    near(xs.reduce((a, b) => a + (b - m) ** 3, 0) / xs.length / v ** 1.5, skew, 0.03, `Pearson III sample skew at a skew of ${skew}`);
  }
});

// HydroLang's functions call Math.random. The gateway seeds it for the length of the call.
test("every function that draws random numbers takes a seed, and says which it used (C)", async () => {
  const seededCalls: [string, Record<string, any>][] = [
    ["stats.randomWalk", { params: { steps: 5 } }],
    ["stats.poissonProcess", { params: { lambda: 0.5, timeFrame: 20 } }],
    ["stats.runMarkovChainMonteCarlo", { params: { iterations: 10 }, data: { initialState: 0, transitionMatrix: [[0.5, 0.5], [0.2, 0.8]] } }],
    ["stats.bootstrap", { params: { iterations: 100 }, data: [1, 2, 3, 4, 5, 6, 7, 8] }],
    ["stats.multinomialDistribution", { params: { probabilities: [0.2, 0.3, 0.5], n: 3, trials: 10 } }],
    ["stats.runMonteCarlo", { params: { iterations: 5 }, data: [1, 2, 3, 4, 5] }],
    ["stats.generateRandomData", { params: { size: 5 } }],
    ["hydro.stochasticRainfallGeneration", { data: [0, 0, 5, 10, 0, 3] }],
    ["hydro.generateSyntheticValue", { params: { mean: 0, stdDev: 1, distributionType: "normal" } }],
    ["hydro.rainaggr", { params: { type: "disagg", method: "exponential", factor: 3, timestep: 60 }, data: [10, 6] }],
  ];
  for (const [fn, inputs] of seededCalls) {
    const id = `hydrolang:analyze.${fn}`;
    const withSeed = (seed: number) => ({ ...inputs, params: { ...inputs.params, seed } });
    const first = await call(id, withSeed(11));
    assert.deepEqual(await call(id, withSeed(11)), first, `${fn}: the same seed gave different draws`);
    assert.notDeepEqual(await call(id, withSeed(12)), first, `${fn}: another seed gave the same draws`);
    const unseeded = await reply(id, inputs);
    const seed = unseeded.structuredContent.seed;
    assert.ok(Number.isInteger(seed), `${fn}: no seed in the reply`);
    assert.match(unseeded.content[0].text, new RegExp(`seed ${seed}`), `${fn}: the reply does not state its seed`);
    const d: any = await client.callTool({ name: "describe_analysis_function", arguments: { id } });
    assert.match(d.content[0].text, /seed \(number, optional\)/, `${fn}: its description does not name the seed`);
  }
  // A call that draws nothing has no seed to report, and the server's own randomness is untouched.
  const fixed = await reply("hydrolang:analyze.hydro.rainaggr", { params: { type: "disagg", method: "uniform", timestep: 60 }, data: [10, 6] });
  assert.equal(fixed.structuredContent.seed, undefined);
  assert.notEqual(Math.random(), Math.random());
  assert.match(await refused("hydrolang:analyze.stats.randomWalk", { params: { seed: 1.5 } }), /seed must be a whole number/);
});

// ---- confidence limits on flood quantiles ----

test("frequency.analysis gives bootstrap limits that repeat, bracket the estimate and widen with the return period (C)", async () => {
  const peaks: number[] = load("data/iowa-river-05454500-peaks-1903-1958.json").peaks.map((p: [number, number]) => p[1]);
  for (const distribution of ["gumbel", "lognormal", "logpearson3", "gev"]) {
    const params = { distribution, returnPeriods: [2, 10, 100], confidence: 0.9, seed: 3 };
    const r = await call("hydromcp:frequency.analysis", { params, data: peaks });
    assert.deepEqual(r.confidence, { level: 0.9, method: "bootstrap: the record resampled with replacement and refitted", samples: 1000, seed: 3 });
    const rows: any[] = r.quantiles;
    for (const q of rows) assert.ok(q.lower < q.estimate && q.estimate < q.upper, `${distribution} T=${q.returnPeriod}: ${q.lower} < ${q.estimate} < ${q.upper}`);
    const relative = rows.map((q) => (q.upper - q.lower) / q.estimate);
    assert.ok(relative[2] > relative[0], `${distribution}: the 100-year limits are not wider than the 2-year ones`);
    assert.deepEqual((await call("hydromcp:frequency.analysis", { params, data: peaks })).quantiles, rows);
    // A wider level is a wider interval; without `confidence` there are no limits.
    const wide = (await call("hydromcp:frequency.analysis", { params: { ...params, confidence: 0.99 }, data: peaks })).quantiles;
    assert.ok(wide[2].upper > rows[2].upper && wide[2].lower < rows[2].lower);
    const plain = await call("hydromcp:frequency.analysis", { params: { distribution, returnPeriods: [100] }, data: peaks });
    assert.ok(!("lower" in plain.quantiles[0]) && plain.confidence === undefined);
  }
});

// Bulletin 17B computes its limits analytically, around a curve with a weighted skew; a
// bootstrap of the station-skew fit is another method. They should tell the same story: the
// two intervals overlap at every return period, and their upper limits lie close.
test("frequency.analysis bootstrap limits agree in size with Bulletin 17B's for its Example 1 (A, as a range)", async () => {
  const ref = load("expected/frequency-fishkill-creek-17b.json");
  const peaks: number[] = load(ref.input).peaks.map((p: [number, number]) => p[1]);
  const r = await call("hydromcp:frequency.analysis", { params: { distribution: "logpearson3", returnPeriods: [2, 10, 100], confidence: 0.9, seed: 1 }, data: peaks });
  for (const q of r.quantiles) {
    const [lo, hi] = ref.quantileRanges[`T${q.returnPeriod}`];
    assert.ok(q.lower < hi && q.upper > lo, `T=${q.returnPeriod}: ${q.lower} to ${q.upper} does not overlap the bulletin's ${lo} to ${hi}`);
    assert.ok(Math.abs(q.upper - hi) / hi < 0.15, `T=${q.returnPeriod}: upper limit ${q.upper}, bulletin ${hi}`);
  }
});
