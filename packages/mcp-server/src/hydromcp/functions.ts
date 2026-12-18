// The analysis functions that are this server's own: ones HydroLang has no counterpart
// for. They are listed, described and called through the gateway like HydroLang's,
// under the `hydromcp:` prefix, and take the same { params, args, data } argument.
//
// A function is pure: it is handed its inputs, with the stored data already in the place of
// each handle and the descriptor of each stored input beside it, and returns its value with
// how it should be stored. It touches neither the store nor the session.

import { deriveMeta } from "@hydromcp/workspace-store";
import { outcome } from "../gateway/outcome.ts";
import type { FnField, FnInput, GatewayResult, InvokeContext } from "../gateway/types.ts";
import type { Call } from "../hydrolang-fixes/index.ts";
import { readSeries } from "../hydrolang-fixes/numerics.ts";
import { DISTRIBUTIONS, fit, unfit, type Distribution } from "../lib/frequency.ts";
import { seeded, seedFrom } from "../lib/random.ts";
import { DISTRIBUTION_LIST, DISTRIBUTIONS as EVALUATED, distributionOf } from "./distributions.ts";
import { yearOf } from "../lib/temporal.ts";
import { toValues } from "../lib/tool-io.ts";
import { fitsInMemory } from "../lib/memory.ts";
import { hydroStats } from "../runtime.ts";
import { NOAHMP } from "./noahmp.ts";
import { NN_PREDICT, NN_TRAIN } from "./nn.ts";
import { NOAA_LSTM } from "./noaa-lstm.ts";
import { SERIES_JOIN, SERIES_RESAMPLE } from "./series.ts";
import { ADDED_FUNCTIONS } from "./added.ts";
import type { OwnFunction } from "./types.ts";

export type { OwnFunction, FunctionCase } from "./types.ts";

/** Every distribution's parameter names: distribution.evaluate and .sample read them beside `parameters` too. */
const PARAMETER_NAMES = [...new Set(Object.values(EVALUATED).flatMap((d) => Object.keys(d.parameters)))];

const f = (name: string, type: string, description: string, o: { default?: string; units?: string } = {}): FnField => ({
  name,
  type,
  required: o.default === undefined,
  ...(o.default !== undefined ? { default: o.default } : {}),
  ...(o.units ? { units: o.units } : {}),
  description,
});

const LABEL: Record<Distribution, string> = { gumbel: "Gumbel/EV1", lognormal: "Lognormal", logpearson3: "Log-Pearson III", gev: "GEV" };
const round = (v: number, d = 3): number => Number(v.toFixed(d));
/** To 10 significant figures: decimal places turned small values into 0, and 6 figures cut a
 *  flood of 1884.6727 to 1884.67, outside what R gives. */
const sig = (v: number): number => (Number.isFinite(v) ? Number(v.toPrecision(10)) : v);

/** The value a fraction of the way through a sorted list, between its neighbours. */
function sortedQuantile(sorted: number[], q: number): number {
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  return lo + 1 < sorted.length ? sorted[lo] + (at - lo) * (sorted[lo + 1] - sorted[lo]) : sorted[lo];
}

const SEED_FIELD = f("seed", "number", "A whole number that makes the random draws repeatable.", { default: "one is chosen and stated in the reply" });

const BUILT_IN_FUNCTIONS: OwnFunction[] = [
  {
    name: "series.annualExtrema",
    topic: "Statistics & Frequency",
    summary: "Reduces a series to one value per year: the annual maximum, for flood frequency, or the annual minimum, for low flow.",
    inputs: [
      {
        name: "params",
        role: "config",
        type: "Object",
        required: false,
        fields: [
          f("stat", "string", "'max' or 'min'.", { default: "'max'" }),
          f("waterYear", "boolean", "Group by USGS water year, October 1 to September 30, named for the year it ends in.", { default: "false" }),
        ],
      },
      { name: "data", role: "data", type: "Array", required: true, description: "A series with times: a stored timeseries named by handle, or [time, value] pairs." },
    ],
    output: {
      kind: "[time, value][] | stored series",
      description: "[year, value] pairs, in year order. The number of values each year had comes with the reply, as byPeriod, and is stored with a stored result as coverage.byPeriod.",
    },
    limits:
      "The largest or smallest single value of each year, not of a several-day mean. A year with little data still gives a value: the reply names years with fewer than 30 values. The year is read from the date as written, with no time-zone shift.",
    example: { params: { stat: "max" }, data: [["2021-03-01", 410], ["2021-06-15", 980], ["2022-04-02", 650], ["2022-09-30", 300]] },
    run({ params, data } = {}, context) {
      const stat = params?.stat ?? "max";
      if (stat !== "max" && stat !== "min") throw new Error("annualExtrema: stat must be 'max' or 'min'.");
      const waterYear = params?.waterYear === true || params?.waterYear === "true";
      const series = readSeries(data);
      if (!series.times || !series.values) throw new Error("annualExtrema: needs a series with times: a stored timeseries, or [time, value] pairs.");

      const best = new Map<number, number>();
      // How many values each year gave. A year known from a fortnight of data yields an
      // "annual maximum" that ranks beside a full year's and biases a fit built on it, so the
      // count travels with the result for whoever fits it to screen on.
      const perYear = new Map<number, number>();
      series.values.forEach((raw, i) => {
        const v = raw === null || raw === undefined ? NaN : Number(raw);
        if (!Number.isFinite(v)) return;
        // A number is a time in milliseconds; a year alone is text.
        const t = series.times![i];
        const y = yearOf(typeof t === "number" ? new Date(t).toISOString() : String(t), waterYear);
        if (y == null) return;
        perYear.set(y, (perYear.get(y) ?? 0) + 1);
        const current = best.get(y);
        if (current === undefined || (stat === "max" ? v > current : v < current)) best.set(y, v);
      });
      if (best.size === 0) throw new Error("No datable finite values to reduce.");

      const years = [...best.keys()].sort((a, b) => a - b);
      const value = years.map((y) => [String(y), best.get(y)!]);
      const byPeriod = Object.fromEntries(years.map((y) => [String(y), perYear.get(y)!]));
      const temporal = { start: String(years[0]), end: String(years[years.length - 1]), step: "P1Y" };
      const coverage = { expected: years.length, present: years.length, fraction: 1, byPeriod };
      const parent = context.handles.data;
      const thin = years.filter((y) => perYear.get(y)! < 30);
      const caveat = thin.length
        ? ` ${thin.length} year(s) had fewer than 30 values (${thin.slice(0, 6).map((y) => `${y}:${perYear.get(y)}`).join(", ")}${thin.length > 6 ? ", …" : ""}); see coverage.byPeriod before fitting.`
        : "";
      // The method names the statistic, so a frequency fit of the result knows it has minima.
      const method = `annual ${stat === "max" ? "maximum" : "minimum"}${waterYear ? ", water year" : ""}`;
      return outcome(value, {
        // A series sent inline has no descriptor to say what it measures, which a stored timeseries must.
        meta: parent ? deriveMeta(parent, { kind: "timeseries", temporal, coverage, method, forceHandle: true }) : { kind: "table" },
        note: `Annual ${stat} over ${years.length} ${waterYear ? "water " : ""}years (${years[0]}–${years[years.length - 1]}).${caveat}`,
        structured: { byPeriod },
      });
    },
  },

  {
    name: "frequency.analysis",
    topic: "Statistics & Frequency",
    summary:
      "Flood or low-flow frequency analysis: fits a distribution to annual maxima (or minima) and gives its quantile at each return period, such as the 100-year flood, beside the empirical quantile.",
    inputs: [
      {
        name: "params",
        role: "config",
        type: "Object",
        required: false,
        fields: [
          f(
            "distribution",
            "string",
            "'gumbel' (EV1, by moments), 'lognormal' (moments of ln x), 'logpearson3' (log-Pearson III with the station skew, as in USGS Bulletin 17B) or 'gev' (by L-moments).",
            { default: "'gumbel'" }
          ),
          f("returnPeriods", "Array<number>", "Return periods to estimate, each above 1.", { default: "[2, 5, 10, 25, 50, 100]", units: "years" }),
          f(
            "extreme",
            "string",
            "'max' for annual maxima: the T-year value is exceeded once in T years. 'min' for annual minima (low flow): the T-year value is not reached once in T years, and only 'lognormal' and 'logpearson3' fit minima.",
            { default: "'max', or 'min' for a stored series of annual minima" }
          ),
          f("units", "string", "A label for the reply.", { default: "the stored series' units" }),
          f("confidence", "number", "Adds lower and upper limits to each quantile at this level, such as 0.9, by bootstrap.", { default: "no limits" }),
          f("samples", "number", "Bootstrap resamples behind the limits.", { default: "1000" }),
          SEED_FIELD,
        ],
      },
      {
        name: "data",
        role: "data",
        type: "Array",
        required: true,
        description: "One value a year, the annual maxima or minima: plain numbers, [year, value] pairs, or the handle of a stored series such as the result of hydromcp:series.annualExtrema. A stored series at any step but a year is refused.",
      },
    ],
    output: {
      kind: "{fit: {...}, quantiles: {returnPeriod: number, exceedanceProb: number, estimate: number, empirical: number | null, lower?: number, upper?: number}[], extreme: string, units?: string | null, confidence?: {...}}",
      description:
        "{fit: the distribution, its method, n and its parameters; quantiles: one {returnPeriod, exceedanceProb, estimate, empirical} per return period, with lower and upper when confidence is asked for; extreme; units; confidence: the level, samples and seed used}. exceedanceProb is the yearly chance of passing the estimate: above it for maxima, below it for minima. empirical is the sample quantile of the record at the same probability, by linear interpolation (R's default, type 7), not a plotting position. Values to 10 significant figures.",
    },
    limits:
      "gumbel and lognormal need 5 years, logpearson3 and gev 10; the two log fits need positive values. logpearson3 has no regional skew, low-outlier test or expected-moments fit, which Bulletin 17C adds. A return period beyond twice the record rests on the fitted tail, and the empirical quantile cannot exceed the largest value. Moments use n − 1. The limits come from refitting the record resampled with replacement, and are the percentiles of the refitted quantiles: they show sampling uncertainty for the distribution chosen, not the uncertainty of choosing it, and are not Bulletin 17B's analytical limits.",
    example: { params: { distribution: "gumbel", returnPeriods: [2, 10, 100] }, data: [612, 840, 1050, 760, 930, 1120, 680, 990, 870, 1210, 720, 800] },
    async run({ params, data } = {}, context) {
      const parent = context.handles.data;
      // A daily series fitted as if each value were a year's maximum gave a "100-year flood"
      // from 899 days, with no warning (found by an independent review, 2026-10-06).
      if (parent?.kind === "timeseries" && parent.temporal?.step && parent.temporal.step !== "P1Y") {
        throw new Error(`frequency.analysis: the stored series is at a step of ${parent.temporal.step}, and a frequency analysis takes one value a year. Reduce it first with hydromcp:series.annualExtrema.`);
      }
      const fromMinima = /minimum/.test(parent?.method ?? "");
      const extreme = params?.extreme ?? (fromMinima ? "min" : "max");
      if (extreme !== "max" && extreme !== "min") throw new Error("frequency.analysis: extreme must be 'max' or 'min'.");
      const distribution: Distribution = params?.distribution ?? (extreme === "min" ? "logpearson3" : "gumbel");
      if (!DISTRIBUTIONS.includes(distribution)) throw new Error(`frequency.analysis: distribution must be one of ${DISTRIBUTIONS.join(", ")}.`);
      if (extreme === "min" && distribution !== "lognormal" && distribution !== "logpearson3") {
        throw new Error(`frequency.analysis: ${distribution} is a distribution of maxima; for annual minima use 'lognormal' or 'logpearson3'.`);
      }
      const sent = params?.returnPeriods ?? [2, 5, 10, 25, 50, 100];
      const returnPeriods: number[] = (Array.isArray(sent) ? sent : [sent]).map(Number);
      if (!returnPeriods.length || returnPeriods.some((T) => !(T > 1))) throw new Error("frequency.analysis: every return period must be a number of years above 1.");
      const peaks = toValues(data).filter((v) => Number.isFinite(v));
      // The probability below the T-year value: 1 − 1/T for maxima, 1/T for minima.
      const below = (T: number): number => (extreme === "max" ? 1 - 1 / T : 1 / T);
      const why = unfit(distribution, peaks);
      if (why) throw new Error(why);

      const stats = await hydroStats();
      const fitted = fit(distribution, peaks);
      const quantiles = returnPeriods
        .sort((a, b) => a - b)
        .map((T) => {
          const F = below(T);
          return {
            returnPeriod: T,
            exceedanceProb: round(1 / T, 4),
            estimate: sig(fitted.quantile(F)),
            empirical: sig(stats.quantile({ params: { q: F }, data: peaks })),
          };
        });

      // How far the estimate could move with another sample of the same length: the record is
      // resampled with replacement, refitted, and the quantiles of the refits are ranked.
      let confidence: { level: number; method: string; samples: number; seed: number } | undefined;
      if (params?.confidence !== undefined && params?.confidence !== null) {
        const level = Number(params.confidence);
        if (!(level > 0 && level < 1)) throw new Error("frequency.analysis: confidence must be between 0 and 1, such as 0.9.");
        // The number is the caller's (until 2026-10-15 it had to be 100 to 20,000): 2 or more,
        // the fewest with an interval between them, and as many as the memory holds.
        const samples = params?.samples === undefined ? 1000 : Number(params.samples);
        if (!(Number.isInteger(samples) && samples >= 2)) throw new Error("frequency.analysis: samples must be a whole number of 2 or more.");
        fitsInMemory(samples * returnPeriods.length * 16, `frequency.analysis with ${samples} samples`, "ask for fewer samples");
        const seed = seedFrom(params?.seed);
        const random = seeded(seed);
        const refits: number[][] = quantiles.map(() => []);
        for (let b = 0; b < samples; b++) {
          const resample = peaks.map(() => peaks[Math.floor(random() * peaks.length)]);
          if (unfit(distribution, resample)) continue; // every value the same
          const refit = fit(distribution, resample);
          quantiles.forEach((q, i) => refits[i].push(refit.quantile(below(q.returnPeriod))));
        }
        quantiles.forEach((q: any, i) => {
          const sorted = refits[i].filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
          q.lower = sig(sortedQuantile(sorted, (1 - level) / 2));
          q.upper = sig(sortedQuantile(sorted, (1 + level) / 2));
        });
        confidence = { level, method: "bootstrap: the record resampled with replacement and refitted", samples: refits[0]?.length ?? 0, seed };
      }

      const units: string | undefined = params?.units ?? parent?.units ?? undefined;
      const parameters = Object.fromEntries(Object.entries(fitted.params).map(([k, v]) => [k, sig(v)]));
      const u = units ? ` ${units}` : "";
      const name = LABEL[fitted.distribution];
      const beyond = quantiles.filter((q) => q.returnPeriod > 2 * peaks.length).map((q) => q.returnPeriod);
      const note =
        `${name} fit (${fitted.method}) to ${peaks.length} annual ${extreme === "max" ? "maxima" : "minima"}${extreme === "min" && params?.extreme === undefined ? " (the stored series is of annual minima)" : ""}. ${Object.entries(parameters).map(([k, v]) => `${k}=${v}`).join(", ")}.\n` +
        quantiles
          .map((q: any) => `  T=${q.returnPeriod}yr (p=${q.exceedanceProb}): ${name} ${q.estimate}${u}${confidence ? ` (${q.lower} to ${q.upper})` : ""} | empirical ${q.empirical}${u}`)
          .join("\n") +
        (confidence ? `\n${confidence.level * 100}% limits by bootstrap: ${confidence.samples} resamples, seed ${confidence.seed}.` : "") +
        (beyond.length
          ? `\nT=${beyond.join(", ")}yr is more than twice the ${peaks.length}-year record, so those estimates rest on the fitted tail, and the empirical column can't go past the record's ${extreme === "max" ? "largest" : "smallest"} value.`
          : "");
      return outcome(
        { fit: { distribution: fitted.distribution, method: fitted.method, n: fitted.n, ...parameters }, quantiles, extreme, units, ...(confidence ? { confidence } : {}) },
        { note, meta: { kind: "table" } }
      );
    },
  },

  {
    name: "distribution.evaluate",
    topic: "Statistics & Frequency",
    summary: "Evaluates a probability distribution: its density, its cumulative probability, or its quantile, at one value or many.",
    inputs: [
      {
        name: "params",
        role: "config",
        type: "Object",
        required: true,
        // distributionOf reads the parameters beside `parameters` too.
        alsoReads: PARAMETER_NAMES,
        fields: [
          f("distribution", "string", `The distribution, with the parameters it takes: ${DISTRIBUTION_LIST}.`),
          f("parameters", "Object", "The distribution's parameters, by the names above."),
          f(
            "what",
            "string",
            "'cdf': the probability of a value at or below each one given. 'pdf': the density there, or the probability of that whole number for a discrete distribution. 'quantile': the value with each cumulative probability given.",
            { default: "'cdf'" }
          ),
        ],
      },
      {
        name: "data",
        role: "data",
        type: "number|Array<number>",
        required: true,
        description: "The values to evaluate at; for 'quantile', probabilities from 0 to 1. One number, plain numbers, or the handle of a stored series.",
      },
    ],
    output: { kind: "number | string | null | (number | string | null)[]", description: "One result per value given: a number for one value, an array for several; null for a missing value. A quantile that is infinite is the text 'Infinity' or '-Infinity'." },
    limits:
      "gumbel, lognormal, logpearson3 and gev take the parameters hydromcp:frequency.analysis reports, so a fit can be evaluated as it is; gev's shape is below 0 for the heavy upper tail. pearson3 and logpearson3 are bounded on one side, at mean − 2 sd ÷ skew. geometric counts the trial of the first success, from 1. A quantile at 0 or 1 is the end of the distribution's range.",
    example: { params: { distribution: "normal", parameters: { mean: 0, sd: 1 }, what: "cdf" }, data: [0, 1.96] },
    run({ params, data } = {}) {
      const { distribution, p } = distributionOf(params?.distribution, params?.parameters, params);
      const what = params?.what ?? "cdf";
      if (!["pdf", "cdf", "quantile"].includes(what)) throw new Error("distribution.evaluate: what must be 'pdf', 'cdf' or 'quantile'.");
      const single = typeof data === "number";
      const values = single ? [data as number] : toValues(data);
      if (!values.length) throw new Error("distribution.evaluate: no values to evaluate at.");
      const results = values.map((v) => {
        if (!Number.isFinite(v)) return null;
        if (what === "pdf") return distribution.density(v, p);
        if (what === "cdf") return distribution.cumulative(v, p);
        if (v < 0 || v > 1) throw new Error(`distribution.evaluate: a quantile is asked for at a probability from 0 to 1, not ${v}.`);
        // At 0 and 1 the quantile is the end of the range. An infinite one is sent as text:
        // JSON has no infinity, and it would arrive as null, which here means no value.
        const x = distribution.quantile(v, p);
        return Number.isFinite(x) ? x : x > 0 ? "Infinity" : "-Infinity";
      });
      return outcome(single ? results[0] : results, { meta: { kind: "table" } });
    },
  },

  {
    name: "distribution.sample",
    topic: "Statistics & Frequency",
    summary: "Draws random numbers from a probability distribution, repeatably from a seed.",
    inputs: [
      {
        name: "params",
        role: "config",
        type: "Object",
        required: true,
        alsoReads: PARAMETER_NAMES,
        fields: [
          f("distribution", "string", `The distribution, with the parameters it takes: ${DISTRIBUTION_LIST}.`),
          f("parameters", "Object", "The distribution's parameters, by the names above."),
          f("n", "number", "How many numbers to draw, 1 or more."),
          SEED_FIELD,
        ],
      },
    ],
    output: { kind: "number[]", description: "n draws, in the order drawn." },
    limits: "The same seed, distribution, parameters and n give the same draws. Parameter names are those of hydromcp:distribution.evaluate.",
    example: { params: { distribution: "gamma", parameters: { shape: 2, scale: 5 }, n: 5, seed: 42 } },
    run({ params } = {}) {
      const { distribution, p } = distributionOf(params?.distribution, params?.parameters, params, { n: "the number of draws" });
      const n = Number(params?.n);
      // How many is the caller's (until 2026-10-15 at most 1,000,000, and fewer for a large
      // binomial or Poisson): as many as the memory holds. A discrete quantile is found by
      // stepping through the outcomes, so a binomial with a large n or a Poisson with a large
      // rate takes that much longer per draw.
      if (!Number.isInteger(n) || n < 1) throw new Error("distribution.sample: n must be a whole number of 1 or more.");
      fitsInMemory(n * 16, `distribution.sample of ${n} draws`, "draw fewer");
      const seed = seedFrom(params?.seed);
      const random = seeded(seed);
      // By inversion: the quantile of a uniform draw. A draw of exactly 0 has no quantile.
      const draws = Array.from({ length: n }, () => distribution.quantile(random() || 2 ** -33, p));
      return outcome(draws, {
        meta: { kind: "table" },
        note: `${n} draw(s) with seed ${seed}; send params.seed: ${seed} to repeat them.`,
        structured: { seed },
      });
    },
  },

  NOAHMP,
  NOAA_LSTM,
  NN_TRAIN,
  NN_PREDICT,
  SERIES_RESAMPLE,
  SERIES_JOIN,
];

/** This server's own functions: the ones above, then each one added as a file in functions/
 *  (added.ts). */
export const OWN_FUNCTIONS: OwnFunction[] = [...BUILT_IN_FUNCTIONS, ...ADDED_FUNCTIONS];

// A function in functions/ may not take the name of one above.
for (const fn of ADDED_FUNCTIONS) {
  if (BUILT_IN_FUNCTIONS.some((b) => b.name === fn.name)) throw new Error(`hydromcp/functions/: '${fn.name}' is already a function in functions.ts.`);
}
