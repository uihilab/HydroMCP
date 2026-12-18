// Our replacements for functions of HydroLang's `analyze.stats` that did not work or did not
// compute what they are named for. The vendored source is not edited: the gateway
// calls these in place of HydroLang's own methods (../gateway/hydrolang-provider.ts). Nothing
// else is rerouted: the sandbox and HydroLang's own methods still reach the originals, so a
// replacement that needs another one calls it by name here.
//
// Each one says what was wrong with the original and what it does now. `this` is HydroLang's
// stats class, for the parts of it that work (`preprocessData`, `mean`, `gapremoval`).

import { chiSquareCdf, fft, fUpper, kolmogorovQ, normalCdf, ols, readSeries, tTwoSided } from "./numerics.ts";
import { formatLike, parseTime, relaid, seriesMeta, stepOfMinutes } from "./series.ts";
import { outcome } from "../gateway/outcome.ts";
import { alignOnTime, toPoints, toValues } from "../lib/tool-io.ts";
import { convertSeries, isKnownUnit, sameDimension } from "../lib/units.ts";
import type { InvokeContext } from "../gateway/types.ts";
import type { Fixes } from "./index.ts";
import { bufferFree, fitsInMemory } from "../lib/memory.ts";

/** A series with times: [time, value] pairs or [times, values], times as text. */
const timed = (x: unknown): boolean => {
  if (!Array.isArray(x) || !x.length) return false;
  const s = readSeries(x);
  return s.form !== "values" && typeof s.times?.[0] === "string";
};

/** Two samples paired: on their times when both are series with times (two stored series
 *  with different dates pair on the dates they share), by position otherwise. */
function paired(a: unknown, b: unknown, fn: string, names: [string, string]): { a: number[]; b: number[] } {
  if (timed(a) && timed(b)) {
    const aligned = alignOnTime(toPoints(a), toPoints(b));
    return { a: aligned.a, b: aligned.b };
  }
  const x = toValues(a);
  const y = toValues(b);
  if (x.length !== y.length) {
    throw new Error(`${fn}: ${names[0]} has ${x.length} values and ${names[1]} ${y.length}; without times they are paired by position and must be the same length.`);
  }
  return { a: x, b: y };
}

/** The predictors and target of a regression, as rows. Series with times (one predictor, a
 *  list of them, and the target) are matched on their times, and a time any of them lacks a
 *  value at is left out; plain arrays are matched by position. */
function regressionRows(X: unknown, y: unknown, fn: string): { X: number[][]; y: number[] } {
  const predictors = timed(X) ? [X] : Array.isArray(X) && X.length && X.every(timed) ? (X as unknown[]) : null;
  if (predictors && timed(y)) {
    const columns = [...predictors, y].map((sr) => {
      const r = readSeries(sr);
      return { times: r.times ?? [], values: (r.values ?? []).map((v) => (v === null || v === undefined || v === "" ? null : Number(v))) };
    });
    const maps = columns.map((c) => new Map(c.times.map((t, i) => [parseTime(t), c.values[i]] as [number, number | null])));
    const times = [...new Set(columns.flatMap((c) => c.times.map((t) => parseTime(t))))].sort((p, q) => p - q);
    const rows = times.map((ms) => maps.map((m) => m.get(ms) ?? null)).filter((row) => row.every((v) => v !== null && Number.isFinite(v))) as number[][];
    if (rows.length < predictors.length + 2) throw new Error(`${fn}: the series share ${rows.length} time(s) with every value present; at least ${predictors.length + 2} are needed.`);
    return { X: rows.map((row) => row.slice(0, -1)), y: rows.map((row) => row[row.length - 1]) };
  }
  if (predictors) throw new Error(`${fn}: X is a series with times and y is not; send y as a series with times too, or both as plain arrays.`);
  const rowsX: number[][] = (X as unknown[]).map((row: unknown) => (Array.isArray(row) ? row : [row]).map((v) => (v === null || v === undefined || v === "" ? NaN : Number(v))));
  return { X: rowsX, y: toValues(y) };
}

export const STATS_FIXES: Fixes = {
  // Replaces stats.datagaps. HydroLang's returned the result of console.log, which is
  // undefined, so the count never reached the caller. This returns the count. A null counts
  // as a gap, since a missing value arrives as null from JSON, and [time, value] pairs are
  // read for their values.
  datagaps({ params, args, data } = {}) {
    const values = readSeries(data).values ?? [];
    let gaps = 0;
    for (const v of values) if (v === undefined || v === null || Number.isNaN(v) || v === false) gaps++;
    return gaps;
  },

  // Replaces stats.gapfiller, which HydroLang marks "Unfinished" and which returned the times
  // it was given. With type 'time' (the default) this puts back the time steps a series
  // lacks, each with a null value, so the series is regular. With type 'data' it fills
  // missing values through stats.gapremoval: ours, since `this` is HydroLang's class and its
  // gapremoval is the faulty one. Two times that fall on the same step are refused, where they
  // overwrote each other, and the times put back are written as the series writes its own.
  gapfiller({ params, args, data } = {}, context) {
    params = params || {};
    const type = params.type || "time";
    if (type === "data") return STATS_FIXES.gapremoval.call(this, { params, args, data }, context);
    if (type !== "time") throw new Error("gapfiller: type must be 'time' or 'data'.");

    // A plain list is a list of times here: there is nothing else to make regular.
    const read = readSeries(data);
    const series = read.form === "values" ? { times: read.values, values: null, form: "times" } : read;
    const times = series.times;
    if (!times || times.length < 2) throw new Error("gapfiller: needs at least two times.");
    const text = typeof times[0] === "string";
    const minutes = times.map((t) => (text ? parseTime(t) / 60000 : Number(t)));
    if (minutes.some((m) => !Number.isFinite(m))) throw new Error("gapfiller: a time could not be read.");

    let step = Number(params.timestep);
    if (!(step > 0)) {
      step = Infinity;
      for (let i = 1; i < minutes.length; i++) {
        const d = minutes[i] - minutes[i - 1];
        if (d > 0 && d < step) step = d;
      }
    }
    if (!Number.isFinite(step)) throw new Error("gapfiller: the times do not advance.");
    const count = Math.round((minutes[minutes.length - 1] - minutes[0]) / step) + 1;
    // As many steps as the memory holds (until 2026-10-15 at most 1,000,000).
    fitsInMemory(count * 64, `gapfiller's regular series of ${count} steps`, "send a shorter series or a longer timestep");

    const at = new Map<number, number>();
    minutes.forEach((m, i) => {
      const k = Math.round((m - minutes[0]) / step);
      if (at.has(k)) throw new Error(`gapfiller: ${String(times[at.get(k)!])} and ${String(times[i])} fall on the same step of ${step} minutes.`);
      at.set(k, i);
    });
    const outTimes: unknown[] = [];
    const outValues: unknown[] = [];
    for (let k = 0; k < count; k++) {
      const i = at.get(k);
      const m = minutes[0] + k * step;
      outTimes.push(i !== undefined ? times[i] : text ? formatLike(m * 60000, times[0]) : m);
      outValues.push(i !== undefined && series.values ? series.values[i] : null);
    }
    if (!series.values) return outTimes;
    const laid = series.form === "pairs" ? outTimes.map((t, i) => [t, outValues[i]]) : [outTimes, outValues];
    // A stored series comes back as a stored series at its regular step.
    const parent = context?.handles.data;
    const temporal = { start: String(outTimes[0]), end: String(outTimes[outTimes.length - 1]), step: stepOfMinutes(step) };
    const meta = text ? seriesMeta(parent, outValues, { temporal }) : undefined;
    return meta ? outcome(laid, { note: `${count - times.length} time step(s) put back, as null, at a step of ${stepOfMinutes(step)}.`, meta }) : laid;
  },

  // Replaces stats.fastFourier. HydroLang's calls TensorFlow.js through a global `tf` that
  // exists only on a page that loaded it, and fails anywhere else. This is a radix-2
  // Cooley-Tukey transform. The series is padded with zeros to the next power of two, as
  // before. The result is one [real, imaginary] pair per frequency.
  fastFourier({ params, args, data } = {}) {
    const read = positional(data).values;
    if (read.some((v) => v === null)) throw new Error("fastFourier: the series has missing values, and leaving them out would move every later value. Fill them first (hydrolang:analyze.stats.gapremoval).");
    const values = read as number[];
    const size = 2 ** Math.ceil(Math.log2(values.length));
    const re = new Array(size).fill(0);
    const im = new Array(size).fill(0);
    values.forEach((v, i) => (re[i] = v));
    fft(re, im);
    return re.map((r, i) => [r, im[i]]);
  },

  // Replaces stats.computeD, which always returned 0: it built its test points with
  // stats.range from the object holding both samples, which gave none. D is the largest gap
  // between the two empirical distribution functions, taken at every sample value, which is
  // exact. The samples may come as { sampleA, sampleB } or as [A, B].
  computeD({ params, args, data } = {}) {
    const sampleA = Array.isArray(data) ? data[0] : data?.sampleA;
    const sampleB = Array.isArray(data) ? data[1] : data?.sampleB;
    if (!Array.isArray(sampleA) || !Array.isArray(sampleB) || !sampleA.length || !sampleB.length) {
      throw new Error("computeD: needs two samples, each with at least one value.");
    }
    const a: number[] = this.preprocessData(sampleA).sort((x: number, y: number) => x - y);
    const b: number[] = this.preprocessData(sampleB).sort((x: number, y: number) => x - y);
    let i = 0;
    let j = 0;
    let d = 0;
    while (i < a.length && j < b.length) {
      const x = Math.min(a[i], b[j]);
      while (i < a.length && a[i] <= x) i++;
      while (j < b.length && b[j] <= x) j++;
      d = Math.max(d, Math.abs(i / a.length - j / b.length));
    }
    return d;
  },

  // Replaces stats.KS_computePValue, which always returned [2, 0]: it handed computeD an
  // array where computeD read an object, so D was 0, and its p was the first term of the
  // Kolmogorov series, which is 2 at D = 0. As R's ks.test does, p is exact when the two
  // sample sizes multiply to under 10,000 and no value ties (Hodges' lattice-path count);
  // otherwise it is the Kolmogorov series with Stephens' (1970) small-sample correction,
  // which understates p for small samples.
  KS_computePValue({ params, args, data } = {}) {
    if (!Array.isArray(data) || data.length !== 2) throw new Error("KS_computePValue: data must be [sampleA, sampleB].");
    const d = STATS_FIXES.computeD.call(this, { data: { sampleA: data[0], sampleB: data[1] } }) as number;
    const a: number[] = this.preprocessData(data[0]);
    const b: number[] = this.preprocessData(data[1]);
    const n = a.length;
    const m = b.length;
    if (n * m < 10000 && new Set([...a, ...b]).size === n + m) return [Math.min(1, Math.max(0, 1 - smirnovBelow(d, n, m))), d];
    const ne = Math.sqrt((n * m) / (n + m));
    return [kolmogorovQ((ne + 0.12 + 0.11 / ne) * d), d];
  },

  // Replaces stats.KS_rejectAtAlpha, which never rejected, since it rests on
  // stats.KS_computePValue. The rule is HydroLang's: reject when p is below alpha.
  KS_rejectAtAlpha({ params, args, data } = {}) {
    const alpha = Number(params?.alpha);
    if (!(alpha > 0 && alpha < 1)) throw new Error("KS_rejectAtAlpha: params.alpha is required, between 0 and 1.");
    const [p] = STATS_FIXES.KS_computePValue.call(this, { data }) as number[];
    return p < alpha;
  },

  // Replaces stats.runSimulation. HydroLang's `const { multiplier } = params || 1` left the
  // multiplier undefined whenever it was not sent, so the result was NaN, and with it every
  // result of stats.runMonteCarlo and stats.runVegas, which call this without one. The
  // documented default of 1 now applies.
  runSimulation({ params, args, data } = {}) {
    const multiplier = params && params.multiplier !== undefined ? Number(params.multiplier) : 1;
    const mean: number = this.mean({ data });
    const sd: number = this.stddev({ data });
    return mean - sd * multiplier + Math.random() * 2 * sd * multiplier;
  },

  // Replaces stats.runMonteCarlo, whose every result was NaN for the reason above. The
  // `callback` HydroLang accepts is a function, which a call through the gateway cannot
  // carry, so it is not read here.
  runMonteCarlo({ params, args, data } = {}) {
    const iterations = params?.iterations === undefined ? 100 : Number(params.iterations);
    return Array.from({ length: iterations }, () => STATS_FIXES.runSimulation.call(this, { data }));
  },

  // Replaces stats.runVegas, as stats.runMonteCarlo above: for each iteration, one draw per
  // array in the data.
  runVegas({ params, args, data } = {}) {
    const iterations = params?.iterations === undefined ? 100 : Number(params.iterations);
    const results: unknown[] = [];
    for (let i = 0; i < iterations; i++) for (const values of data) results.push(STATS_FIXES.runSimulation.call(this, { data: values }));
    return results;
  },

  // Replaces stats.regression, which returned an array of empty arrays: it multiplied
  // matrices with y as a plain array, which stats.multiplyMatrix reads as having no columns.
  // This is ordinary least squares with an intercept, and returns the coefficients as plain
  // numbers, intercept first.
  regression({ params, args, data } = {}) {
    if (!Array.isArray(data?.X) || !Array.isArray(data?.y)) throw new Error("regression: data needs X, one row of predictors for each observation, and y, the observations.");
    const { X, y } = regressionRows(data.X, data.y, "regression");
    const width = X[0]?.length ?? 0;
    if (X.some((row) => row.length !== width)) throw new Error("regression: every row of X needs the same number of predictors.");
    if (X.length !== y.length) throw new Error(`regression: X has ${X.length} rows and y has ${y.length} values; they must match.`);
    const bad = X.findIndex((row, i) => row.some((v) => !Number.isFinite(v)) || !Number.isFinite(y[i]));
    if (bad >= 0) throw new Error(`regression: observation ${bad} has a missing value in X or y. Leave it out of both.`);
    return ols(X, y).coefficients;
  },

  // Replaces stats.multiregression, which rests on stats.regression: one regression per
  // target series in Y.
  multiregression({ params, args, data } = {}) {
    if (!Array.isArray(data?.X) || !Array.isArray(data?.Y)) throw new Error("multiregression: data needs X, one row of predictors for each observation, and Y, a list of target series.");
    return data.Y.map((y: unknown) => STATS_FIXES.regression.call(this, { data: { X: data.X, y } }));
  },

  // Replaces stats.whitesTest, which rested on stats.regression and on a chi-square function
  // that was not one: a six-point example gave a statistic of -9 and a p-value of -134. The
  // squared residuals are regressed on the regressors, their squares and their cross
  // products (White 1980). The statistic is n × R², chi-square on as many degrees of freedom
  // as there are terms. `df` is new in the result.
  whitesTest({ params, args, data } = {}) {
    const errors: number[] = this.preprocessData(data.errors);
    const regressors: number[][] = data.regressors.map((r: unknown) => this.preprocessData(r));
    if (errors.length !== regressors.length) throw new Error(`data.errors has ${errors.length} value(s) and data.regressors ${regressors.length} row(s): one row per error.`);
    const terms = regressors.map((row) => {
      const out = [...row, ...row.map((x) => x * x)];
      for (let i = 0; i < row.length; i++) for (let j = i + 1; j < row.length; j++) out.push(row[i] * row[j]);
      return out;
    });
    const testStatistic = errors.length * ols(terms, errors.map((e) => e * e)).r2;
    const df = terms[0].length;
    return { testStatistic, pValue: 1 - chiSquareCdf(testStatistic, df), df };
  },

  // Replaces stats.breuschPaganTest. The statistic HydroLang codes, (n/2)(ln XR − ln XX / n),
  // is not the Breusch-Pagan statistic, and residuals of constant size came out significant.
  // This is Koenker's (1981) studentized form: the squared residuals are regressed on the
  // regressors, and the statistic is n × R², chi-square on as many degrees of freedom as
  // there are regressors. `df` is new in the result.
  breuschPaganTest({ params, args, data } = {}) {
    const errors: number[] = this.preprocessData(data.errors);
    const regressors: number[][] = data.regressors.map((r: unknown) => this.preprocessData(r));
    if (errors.length !== regressors.length) throw new Error(`data.errors has ${errors.length} value(s) and data.regressors ${regressors.length} row(s): one row per error.`);
    const testStatistic = errors.length * ols(regressors, errors.map((e) => e * e)).r2;
    const df = regressors[0].length;
    return { testStatistic, pValue: 1 - chiSquareCdf(testStatistic, df), df };
  },

  // Replaces stats.goldfeldQuandtTest. HydroLang's divides the largest squared residual of
  // the upper 40% by the smallest of the lower 40% and reads the result against a
  // chi-square, which is not the Goldfeld-Quandt test. This orders the observations by the
  // independent variable, sets the middle fifth aside, fits a line to the residuals of each
  // end and returns F = RSS high ÷ RSS low with its upper-tail F probability. Fitting the
  // residuals gives the same sums of squares as fitting the original y, for a model with
  // this one regressor. `df` is new in the result.
  goldfeldQuandtTest({ params, args, data } = {}) {
    const both = timed(data?.residuals) && timed(data?.independentVar) ? paired(data.residuals, data.independentVar, "goldfeldQuandtTest", ["residuals", "independentVar"]) : null;
    const residuals: number[] = both ? both.a : this.preprocessData(data.residuals);
    const independentVar: number[] = both ? both.b : this.preprocessData(data.independentVar);
    if (residuals.length !== independentVar.length) throw new Error(`data.residuals has ${residuals.length} value(s) and data.independentVar ${independentVar.length}: they pair one to one.`);
    const n = residuals.length;
    const k = Math.floor(n * 0.4);
    if (k < 3) throw new Error("goldfeldQuandtTest: needs at least 8 observations.");
    const order = independentVar.map((_, i) => i).sort((a, b) => independentVar[a] - independentVar[b]);
    const rss = (subset: number[]): number => ols(subset.map((i) => [independentVar[i]]), subset.map((i) => residuals[i])).rss;
    const df = k - 2;
    const testStatistic = rss(order.slice(n - k)) / rss(order.slice(0, k));
    return { testStatistic, pValue: fUpper(testStatistic, df, df), df };
  },

  // Replaces stats.logSeriesDist, which multiplied by −ln(1 − p) where the logarithmic series
  // distribution divides by it, so the probabilities summed to ln(1 − p)² (0.48 at p = 0.5)
  // and not to 1. P(k) = −p^k ÷ (k ln(1 − p)).
  logSeriesDist({ params, args, data } = {}) {
    const probSuccess = Number(params?.probSuccess);
    const trials = Number(args?.trials);
    if (!trials || trials < 1) return 0;
    return -Math.pow(probSuccess, trials) / (trials * Math.log(1 - probSuccess));
  },

  // Replaces stats.multinomialDistribution, whose sampling was not a multinomial draw: the
  // counts of one sample did not add up to any fixed number of trials. Each sample is
  // `trials` independent draws of a category with the given probabilities (1 when not sent),
  // so its counts sum to `trials`. `frequencies` is the total count of each category over
  // all samples; it was one tally object per sample.
  multinomialDistribution({ params, args, data } = {}) {
    const probabilities: number[] = Array.isArray(params?.probabilities) ? params.probabilities.map(Number) : [];
    const n = Number(params?.n);
    const trials = params?.trials === undefined ? 1 : Number(params.trials);
    if (!probabilities.length || probabilities.some((p) => !(p >= 0))) throw new Error("multinomialDistribution: params.probabilities must be a list of numbers of 0 or more.");
    // How many is the caller's (until 2026-10-15 n × trials was at most 10,000,000).
    if (!Number.isInteger(n) || n < 1 || !Number.isInteger(trials) || trials < 1) {
      throw new Error("multinomialDistribution: n and trials must be whole numbers of 1 or more.");
    }
    fitsInMemory(n * probabilities.length * 16, `multinomialDistribution's ${n} samples`, "ask for fewer samples (n)");
    const total = probabilities.reduce((a, b) => a + b, 0);
    if (!(total > 0)) throw new Error("multinomialDistribution: the probabilities must sum to more than 0.");
    const samples: number[][] = [];
    const frequencies = new Array(probabilities.length).fill(0);
    for (let i = 0; i < n; i++) {
      const sample = new Array(probabilities.length).fill(0);
      for (let t = 0; t < trials; t++) {
        let u = Math.random() * total;
        let c = 0;
        while (c < probabilities.length - 1 && u >= probabilities[c]) u -= probabilities[c++];
        sample[c]++;
        frequencies[c]++;
      }
      samples.push(sample);
    }
    return { samples, frequencies };
  },

  // ---- cleaning a series (these took over from the clean_timeseries tool) ----

  // Replaces stats.gapremoval, which read [time, value] pairs wrongly, called the mean of the
  // two neighbours an interpolation, and treated 9999 and -9999 as gaps without being asked.
  // A gap here is a missing value (null, NaN or undefined) or one of `gapValues`, which is
  // empty by default. Methods: 'interpolate' joins the real values either side with a
  // straight line, in time where the series has times and by position otherwise; 'forward'
  // repeats the last real value; 'mean' and 'median' use that statistic of the real values.
  // The series comes back in the layout it was given in. A stored series comes back as a
  // stored series, with the units and time axis of the one it was filled from.
  gapremoval({ params, args, data } = {}, context) {
    const series = readSeries(data);
    const values: unknown[] = series.values ?? [];
    if (!values.length) throw new Error("gapremoval: no values.");
    const extra: unknown[] = Array.isArray(params?.gapValues) ? params.gapValues : [];
    const isGap = (v: unknown): boolean =>
      v === null || v === undefined || (typeof v === "number" && Number.isNaN(v)) || extra.some((g) => g === v || (g !== null && g !== "" && Number(g) === v));
    const method = args?.method ?? "interpolate";
    const real: number[] = values.filter((v) => !isGap(v)).map(Number);
    const gaps = values.length - real.length;
    const out: (number | null)[] = values.map((v) => (isGap(v) ? null : Number(v)));

    if (method === "forward") {
      let last: number | null = null;
      for (let i = 0; i < out.length; i++) {
        if (out[i] === null) out[i] = last;
        else last = out[i];
      }
    } else if (method === "interpolate") {
      // In time when every time can be read, since the gaps of a series need not be evenly spaced.
      const parsed = series.times ? series.times.map((t) => parseTime(t)) : null;
      const x = parsed && parsed.every((t) => Number.isFinite(t)) ? parsed : out.map((_, i) => i);
      const known = out.map((v, i) => (v === null ? -1 : i)).filter((i) => i >= 0);
      let k = 0;
      for (let i = 0; i < out.length && known.length; i++) {
        if (out[i] !== null) continue;
        while (k < known.length && known[k] < i) k++;
        const before = k > 0 ? known[k - 1] : -1;
        const after = k < known.length ? known[k] : -1;
        if (before < 0) out[i] = out[after];
        else if (after < 0) out[i] = out[before];
        else out[i] = out[before]! + ((out[after]! - out[before]!) * (x[i] - x[before])) / (x[after] - x[before]);
      }
    } else if (method === "mean" || method === "median") {
      if (real.length) {
        const sorted = [...real].sort((a, b) => a - b);
        const mid = sorted.length >> 1;
        const fill = method === "mean" ? real.reduce((a, b) => a + b, 0) / real.length : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
        for (let i = 0; i < out.length; i++) if (out[i] === null) out[i] = fill;
      }
    } else {
      throw new Error("gapremoval: method must be 'interpolate', 'forward', 'mean' or 'median'.");
    }

    const left = out.filter((v) => v === null).length;
    const note =
      `Filled ${gaps - left} of ${gaps} gap(s) in ${values.length} values by '${method}'.` +
      (left ? ` ${left} could not be filled: ${method === "forward" ? "nothing comes before a gap at the start" : "the series has no real value"}.` : "");
    return outcome(relaid(series, out), { note, meta: seriesMeta(context?.handles.data, out), structured: { filled: gaps - left, gaps } });
  },

  // Replaces stats.forwardFill, which treated every value that is not above zero as missing,
  // so dry days and a stream at zero flow were overwritten. Only a missing value is filled
  // here. The result keeps HydroLang's shape. stats.gapremoval with method 'forward' does the
  // same and returns a stored series for a stored series.
  forwardFill({ params, args, data } = {}) {
    const series = readSeries(data);
    const replaceIndices: number[] = [];
    let last: number | null = null;
    const filled = (series.values ?? []).map((v, i) => {
      if (v !== null && v !== undefined && !Number.isNaN(Number(v))) return (last = Number(v));
      if (last !== null) replaceIndices.push(i);
      return last;
    });
    return { data: relaid(series, filled), replaceIndices };
  },

  // Replaces stats.interoutliers, which removed every value outside 1.5 interquartile ranges
  // of the quartiles on the raw values. On a skewed record that takes out the real floods: it
  // cut the three largest Iowa River annual peaks. The defaults here are the ones the
  // clean_timeseries tool was tested with: the fences are 3 ranges out, on log10 values when
  // every value is positive, and a value outside is moved to the fence, which keeps the
  // series' times. HydroLang's own behaviour is factor 1.5, scale 'linear', action 'remove'.
  interoutliers({ params, args, data } = {}, context) {
    const series = readSeries(data);
    const values: number[] = (series.values ?? []).map((v) => (v === null || v === undefined ? NaN : Number(v)));
    const q1 = params?.q1 === undefined ? 0.25 : Number(params.q1);
    const q2 = params?.q2 === undefined ? 0.75 : Number(params.q2);
    const factor = params?.factor === undefined ? 3 : Number(params.factor);
    const action = params?.action ?? "clamp";
    const scaleAsked = params?.scale ?? "auto";
    if (!(factor > 0)) throw new Error("interoutliers: factor must be above 0.");
    if (action !== "clamp" && action !== "remove") throw new Error("interoutliers: action must be 'clamp' or 'remove'.");
    if (!["auto", "log", "linear"].includes(scaleAsked)) throw new Error("interoutliers: scale must be 'auto', 'log' or 'linear'.");
    const finite = values.filter((v) => Number.isFinite(v));
    const positive = finite.every((v) => v > 0);
    if (scaleAsked === "log" && !positive) throw new Error("interoutliers: scale 'log' needs every value above 0.");
    const log = scaleAsked === "log" || (scaleAsked === "auto" && positive);
    const scale = log ? "log10" : "linear";
    const unchanged = (why: string) =>
      outcome(relaid(series, values.map((v) => (Number.isFinite(v) ? v : null))), {
        note: `Nothing was changed: ${why}.`,
        meta: seriesMeta(context?.handles.data, values),
        structured: { changed: 0, scale },
      });
    if (finite.length < 4) return unchanged("fewer than 4 values");

    const scaled = finite.map((v) => (log ? Math.log10(v) : v));
    const low: number = this.quantile({ params: { q: q1 }, data: scaled });
    const high: number = this.quantile({ params: { q: q2 }, data: scaled });
    const range = high - low;
    // With no spread to measure (rainfall that is mostly zeros), both fences would sit on one
    // value and every other value would be moved onto it.
    if (!(range > 0)) return unchanged("there is no spread between the quartiles");
    const back = (v: number): number => (log ? 10 ** v : v);
    const fence: [number, number] = [back(low - factor * range), back(high + factor * range)];
    const outside = (v: number): boolean => Number.isFinite(v) && (v < fence[0] || v > fence[1]);
    const changed = values.filter(outside).length;

    if (action === "remove") {
      const keep = values.map((v) => !outside(v));
      const kept = { ...series, times: series.times ? series.times.filter((_, i) => keep[i]) : null, values: values.filter((_, i) => keep[i]) };
      return outcome(relaid(kept, kept.values.map((v) => (Number.isFinite(v) ? v : null))), {
        note: `Removed ${changed} value(s) outside ${fence[0]} to ${fence[1]} (${scale} scale, ${factor} interquartile ranges).`,
        meta: seriesMeta(context?.handles.data, kept.values),
        structured: { changed, scale, fence },
      });
    }
    const clamped = values.map((v) => (!Number.isFinite(v) ? null : v < fence[0] ? fence[0] : v > fence[1] ? fence[1] : v));
    return outcome(relaid(series, clamped), {
      note: `Moved ${changed} value(s) outside ${fence[0]} to ${fence[1]} onto the nearer fence (${scale} scale, ${factor} interquartile ranges).`,
      meta: seriesMeta(context?.handles.data, clamped),
      structured: { changed, scale, fence },
    });
  },

  // ---- scoring a model (this took over from the goodness_of_fit tool) ----

  // Replaces stats.outremove, relisted on 2026-10-06: it is the one function for fixed physical
  // bounds (no negative flow, no stage above a gauge's range), which fences drawn from the data,
  // as in stats.interoutliers, cannot express. HydroLang's set a value outside to 0, which reads
  // as a real value; took the first element of each of several arrays for a header and never
  // checked it; and read [time, value] pairs as columns. Here a value outside becomes null by
  // default, to be filled or looked at; either bound may be left open with null; and the series
  // comes back in the layout it came in, a stored one as a stored series.
  outremove({ params, args, data } = {}, context) {
    const bounds = params?.thresholds === undefined ? [-9999, 9999] : params.thresholds;
    if (!Array.isArray(bounds) || bounds.length !== 2) throw new Error("outremove: thresholds must be [lowest, highest], either of them null for no bound.");
    const low = bounds[0] === null ? -Infinity : Number(bounds[0]);
    const high = bounds[1] === null ? Infinity : Number(bounds[1]);
    if (Number.isNaN(low) || Number.isNaN(high) || low > high) throw new Error("outremove: thresholds must be [lowest, highest], with lowest at most highest.");
    const replaceValue = params?.replaceValue === undefined || params?.replaceValue === null ? null : Number(params.replaceValue);
    const { series, values } = positional(data);
    let replaced = 0;
    const out = values.map((v) => {
      if (v === null || (v >= low && v <= high)) return v;
      replaced++;
      return replaceValue;
    });
    const range = `${Number.isFinite(low) ? low : "−∞"} to ${Number.isFinite(high) ? high : "∞"}`;
    return outcome(relaid(series, out), {
      note: `${replaced} of ${values.length} value(s) outside ${range} set to ${replaceValue}.`,
      meta: seriesMeta(context?.handles.data, out),
      structured: { replaced },
    });
  },

  // Replaces stats.efficiencies, which documented types it did not have and compared values
  // by position only. Scores of modeled against observed: NSE, R² (the squared correlation),
  // Willmott's index of agreement d, RMSE, MAE, MAPE and bias (mean of modeled − observed).
  // `type` picks one, or 'all', which is the default. Two series that both carry times are
  // joined on their times, so a series offset by a day, or an hourly one against a daily one,
  // is not scored as if it lined up. Two stored series also have their time steps and units
  // checked, and the modeled one is converted when the units differ and both are known.
  efficiencies({ params, args, data: given } = {}, context) {
    // {observed, modeled} (or obs/sim and the like) is read as [observed, modeled], and not
    // described: a caller who names the two was refused until 2026-10-14.
    let data = given;
    let at = ["data.0", "data.1"];
    if (given && typeof given === "object" && !Array.isArray(given)) {
      const o = given as Record<string, unknown>;
      const named = (names: string[]) => names.find((n) => o[n] !== undefined && o[n] !== null);
      const ok = named(["observed", "obs", "observations", "measured", "actual"]);
      const mk = named(["modeled", "modelled", "model", "simulated", "sim", "predicted", "forecast"]);
      if (ok && mk) {
        data = [o[ok], o[mk]];
        at = [`data.${ok}`, `data.${mk}`];
      }
    }
    if (!Array.isArray(data) || data.length !== 2) throw new Error("efficiencies: data must be [observed, modeled].");
    const type = params?.type ?? "all";
    const observed = context?.handles[at[0]];
    const modeled = context?.handles[at[1]];
    const timed = (x: unknown): boolean => Array.isArray(x) && x.length > 0 && Array.isArray(x[0]);
    const notes: string[] = [];
    let obs: number[];
    let mod: number[];

    if (timed(data[0]) && timed(data[1])) {
      if (observed && modeled) {
        // A discharge against a stage, or ft3/s against mm, would be scored with a number, not an error.
        if (sameDimension(observed.units, modeled.units) === false) {
          throw new Error(`observed is in ${observed.units} and modeled is in ${modeled.units} — different quantities. Convert one before scoring.`);
        }
        if (observed.standard_name && modeled.standard_name && observed.standard_name !== modeled.standard_name) {
          throw new Error(`observed is ${observed.standard_name} and modeled is ${modeled.standard_name} — these are different quantities.`);
        }
      }
      const aligned = alignOnTime(toPoints(data[0]), toPoints(data[1]), { stepA: observed?.temporal?.step, stepB: modeled?.temporal?.step });
      obs = aligned.a;
      mod = aligned.b;
      if (aligned.droppedA > 0 || aligned.droppedB > 0) {
        notes.push(`Matched ${obs.length} timestamps; dropped ${aligned.droppedA} observed and ${aligned.droppedB} modeled points that had no finite counterpart.`);
      }
      // The same series in ft3/s and in m3/s scored NSE −1.12 with R² exactly 1: a scale error
      // reported as a model result.
      if (observed?.units && modeled?.units && observed.units !== modeled.units) {
        if (!isKnownUnit(observed.units) || !isKnownUnit(modeled.units)) {
          throw new Error(
            `observed is in '${observed.units}' and modeled is in '${modeled.units}', and at least one is not in the unit table, so they cannot be converted. ` +
              "Convert the series yourself: scoring across unconverted units returns a number that reads like a model result and is not one."
          );
        }
        mod = convertSeries(mod, modeled.units, observed.units);
        notes.push(`Converted modeled from ${modeled.units} to ${observed.units} before scoring.`);
      }
    } else {
      const a = toValues(data[0]);
      const b = toValues(data[1]);
      if (a.length !== b.length) {
        throw new Error(`observed (${a.length}) and modeled (${b.length}) must be the same length when they carry no times. Send both with times to have them joined on time instead.`);
      }
      const both = a.map((v, i) => Number.isFinite(v) && Number.isFinite(b[i]));
      obs = a.filter((_, i) => both[i]);
      mod = b.filter((_, i) => both[i]);
      if (obs.length < a.length) notes.push(`Left out ${a.length - obs.length} position(s) where a value was missing.`);
    }
    const n = obs.length;
    if (n < 2) throw new Error("Need at least 2 matched points.");

    const mean = (xs: number[]): number => xs.reduce((s, v) => s + v, 0) / xs.length;
    const [mo, mm] = [mean(obs), mean(mod)];
    let sse = 0, sso = 0, ssm = 0, cross = 0, abs = 0, potential = 0, relative = 0, nonzero = 0;
    for (let i = 0; i < n; i++) {
      const e = mod[i] - obs[i];
      sse += e * e;
      sso += (obs[i] - mo) ** 2;
      ssm += (mod[i] - mm) ** 2;
      cross += (obs[i] - mo) * (mod[i] - mm);
      abs += Math.abs(e);
      potential += (Math.abs(mod[i] - mo) + Math.abs(obs[i] - mo)) ** 2;
      if (obs[i] !== 0) {
        relative += Math.abs(e / obs[i]);
        nonzero++;
      }
    }
    const scores: Record<string, number> = {
      NSE: 1 - sse / sso,
      R2: cross ** 2 / (sso * ssm),
      d: 1 - sse / potential,
      RMSE: Math.sqrt(sse / n),
      MAE: abs / n,
      // Over the points whose observed value is not 0, which have no percentage error.
      MAPE: nonzero ? (relative / nonzero) * 100 : NaN,
      bias: mm - mo,
    };
    const meta = { kind: "table" as const };
    if (type !== "all") {
      const key = ({ determination: "R2", agreement: "d" } as Record<string, string>)[type] ?? type;
      if (!(key in scores)) throw new Error("efficiencies: type must be 'all', 'NSE', 'determination', 'agreement', 'RMSE', 'MAE', 'MAPE' or 'bias'.");
      return outcome(scores[key], { note: [`${key} over ${n} points.`, ...notes].join(" "), meta });
    }
    // Full precision in the result: rounding to decimal places turned the errors of small
    // flows into 0. The note shows four significant figures.
    const shown = Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, Number.isFinite(v) ? Number(v.toPrecision(4)) : null]));
    if (!(sso > 0)) notes.push("The observed values do not vary, so NSE, R² and d are undefined (null).");
    const verdict = shown.NSE === null ? "undefined" : shown.NSE >= 0.5 ? "acceptable (NSE ≥ 0.5)" : "poor (NSE < 0.5)";
    const note =
      `n=${n}: NSE ${shown.NSE} (${verdict}), R² ${shown.R2}, d ${shown.d}, RMSE ${shown.RMSE}, MAE ${shown.MAE}, ` +
      `MAPE ${shown.MAPE}%, bias ${shown.bias}.` +
      (notes.length ? ` ${notes.join(" ")}` : "");
    const exact = Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, Number.isFinite(v) ? v : null]));
    return outcome({ ...exact, n }, { note, meta });
  },
  // ---- functions that ran and gave a wrong number ----

  // Replaces stats.correlation. HydroLang's took n as the length of both datasets together,
  // which is not Pearson's formula and overstated every correlation short of a perfect one
  // (0.94 where r is 0.80). This is Pearson's r, over the positions where both have a value.
  correlation({ params, args, data } = {}) {
    if (!Array.isArray(data?.set1) || !Array.isArray(data?.set2)) throw new Error("correlation: data needs set1 and set2, two arrays.");
    // Two series with times are matched on their times, as stats.efficiencies matches them.
    let a: number[];
    let b: number[];
    if (timed(data.set1) && timed(data.set2)) {
      const aligned = alignOnTime(toPoints(data.set1), toPoints(data.set2));
      a = aligned.a;
      b = aligned.b;
    } else {
      a = toValues(data.set1);
      b = toValues(data.set2);
      if (a.length !== b.length) throw new Error(`correlation: set1 has ${a.length} values and set2 has ${b.length}; without times they are matched by position and must be the same length.`);
    }
    const both = a.map((v, i) => Number.isFinite(v) && Number.isFinite(b[i]));
    const x = a.filter((_, i) => both[i]);
    const y = b.filter((_, i) => both[i]);
    if (x.length < 2) throw new Error("correlation: needs at least 2 positions where both datasets have a value.");
    const mean = (xs: number[]): number => xs.reduce((s, v) => s + v, 0) / xs.length;
    const [mx, my] = [mean(x), mean(y)];
    let sxx = 0, syy = 0, sxy = 0;
    for (let i = 0; i < x.length; i++) {
      sxx += (x[i] - mx) ** 2;
      syy += (y[i] - my) ** 2;
      sxy += (x[i] - mx) * (y[i] - my);
    }
    if (sxx === 0 || syy === 0) throw new Error("correlation: a dataset whose values are all the same has no correlation with anything.");
    return sxy / Math.sqrt(sxx * syy);
  },

  // Replaces stats.kurtosis. HydroLang's put the population standard deviation (÷ n) into the
  // bias-corrected sample formula, which is written for the sample one (÷ n − 1): 2.73 where
  // the sample excess kurtosis is 0.94. This is that formula with the standard deviation it
  // takes, the one spreadsheets call KURT.
  kurtosis({ params, args, data } = {}) {
    const values = numericValues(data, "kurtosis");
    if (values.length < 4) throw new Error("kurtosis: needs at least 4 values.");
    const kurtosis = sampleShape(values).kurtosis;
    if (kurtosis === null) throw new Error("kurtosis: every value is the same.");
    return kurtosis;
  },

  // Replaces stats.basicstats. HydroLang's set every value above 99,998 to 0 before computing
  // anything, which a flood in ft³/s reaches, and its skewness and kurtosis had the fault
  // described under kurtosis. The values are used as they are. Its result was two parallel
  // lists, labels and values; it is one object with named fields. The standard deviation and
  // variance are the sample ones, as stats.stddev's are, unless `population` is true.
  basicstats({ params, args, data } = {}) {
    const all = positional(data).values;
    const values = all.filter((v): v is number => v !== null);
    const n = values.length;
    if (n === 0) throw new Error("basicstats: no values.");
    const sorted = values.slice().sort((a, b) => a - b);
    const sum = values.reduce((t, v) => t + v, 0);
    const whole = params?.population === true || params?.population === "true";
    const variance = n > 1 || whole ? spread(values, whole, "basicstats") : null;
    const shape = sampleShape(values);
    return {
      count: n,
      missing: all.length - n,
      min: sorted[0],
      max: sorted[n - 1],
      sum,
      mean: sum / n,
      median: n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2,
      sd: variance === null ? null : Math.sqrt(variance),
      variance,
      skewness: shape.skewness,
      kurtosis: shape.kurtosis,
    };
  },

  // Replaces stats.MK. HydroLang's corrected the variance of S for tied values only when there
  // were 10 values or fewer, so a longer series with ties (rainfall with its zeros, flows
  // reported to a few digits) got a variance that was too large and a p that was too large
  // with it. The correction is applied at any length (Kendall 1975; Helsel and Hirsch 2002,
  // §12.2). [time, value] pairs are read for their values, and missing values are left out.
  // Sen's slope (Sen 1968), the median of the slopes between every two values, is added: the
  // test says whether there is a trend, the slope how large it is. It is per time step, taken
  // from the positions of the values in the series, so a missing value keeps its place.
  MK({ params, args, data } = {}) {
    const read = positional(data).values.map((v) => (v === null ? NaN : v));
    const at = read.map((v, i) => (Number.isFinite(v) ? i : -1)).filter((i) => i >= 0);
    const x = at.map((i) => read[i]);
    const n = x.length;
    if (n < 3) throw new Error("MK: needs at least 3 values.");
    // Any length is the caller's (until 2026-10-15 at most 50,000, and the slope only to 3,000,
    // which then failed the output check: found by the client tests). The test compares every
    // pair, so its time grows with n²; Sen's slope also holds every pair's slope, and is given
    // when they fit in half the memory free, else null with the reason.
    const pairs = (n * (n - 1)) / 2;
    const slopeFits = pairs * 8 <= bufferFree() / 2;
    const alpha = params?.alpha === undefined ? 0.05 : Number(params.alpha);
    let s = 0;
    for (let i = 0; i < n - 1; i++) for (let j = i + 1; j < n; j++) s += Math.sign(x[j] - x[i]);
    const counts = new Map<number, number>();
    for (const v of x) counts.set(v, (counts.get(v) ?? 0) + 1);
    let tied = 0;
    for (const t of counts.values()) if (t > 1) tied += t * (t - 1) * (2 * t + 5);
    const variance = (n * (n - 1) * (2 * n + 5) - tied) / 18;
    // With every value the same there is no variance and no trend.
    const z = variance > 0 && s !== 0 ? (s - Math.sign(s)) / Math.sqrt(variance) : 0;
    const p = 2 * (1 - normalCdf(Math.abs(z)));
    const result = { S: s, z, p, trend: z > 0 ? "increasing" : z < 0 ? "decreasing" : "no trend", significant: p < alpha, slope: slopeFits ? senSlope(x, at) : null };
    if (slopeFits) return result;
    return outcome(result, {
      note: `Sen's slope was left out: its ${pairs.toExponential(2)} pairwise slopes would need about ${((pairs * 8) / 2 ** 30).toFixed(1)} GB, more than half the memory free. Aggregate the series (annual or monthly values) for a slope.`,
    });
  },

  // Replaces stats.seasonalDecompose. In HydroLang's additive model the residuals for the half
  // period at each end, where the moving average has no trend, were the observed value minus
  // the seasonal one: the trend was left out of them, since null counts as 0 in a subtraction.
  // They are null, as they already were in the multiplicative model. The method is otherwise
  // HydroLang's: a centred moving average for the trend, the mean detrended value of each
  // position in the cycle for the seasonal component. HydroLang's also dropped the missing
  // values first, which moves every later value to another season: a series with gaps is refused.
  seasonalDecompose({ params, args, data } = {}) {
    const read = positional(data).values;
    if (read.some((v) => v === null)) {
      throw new Error("seasonalDecompose: the series has missing values, and leaving them out would shift every season after a gap. Fill them first (hydrolang:analyze.stats.gapremoval).");
    }
    const observed = read as number[];
    const n = observed.length;
    const period = params?.period === undefined ? 12 : Number(params.period);
    const multiplicative = params?.model === "multiplicative";
    if (params?.model !== undefined && !multiplicative && params.model !== "additive") throw new Error("seasonalDecompose: model must be 'additive' or 'multiplicative'.");
    if (!Number.isInteger(period) || period < 2) throw new Error("seasonalDecompose: period must be a whole number of 2 or more.");
    if (n < 2 * period) throw new Error(`seasonalDecompose: ${n} values is less than two cycles of ${period}; there is no seasonal pattern to average.`);

    const half = Math.floor(period / 2);
    const trend: (number | null)[] = new Array(n).fill(null);
    for (let i = half; i < n - half; i++) {
      let sum = 0;
      // An even period has no middle value: the two windows either side of one are averaged.
      if (period % 2 === 0) {
        for (let j = -half; j <= half; j++) sum += observed[i + j] * (j === -half || j === half ? 0.5 : 1);
      } else {
        for (let j = -half; j <= half; j++) sum += observed[i + j];
      }
      trend[i] = sum / period;
    }

    const sums = new Array(period).fill(0);
    const counts = new Array(period).fill(0);
    trend.forEach((t, i) => {
      if (t === null || (multiplicative && t === 0)) return;
      sums[i % period] += multiplicative ? observed[i] / t : observed[i] - t;
      counts[i % period]++;
    });
    const pattern: number[] = sums.map((s, i) => (counts[i] > 0 ? s / counts[i] : 0));
    const centre = pattern.reduce((a, b) => a + b, 0) / period;
    const seasonal = observed.map((_, i) => (multiplicative ? pattern[i % period] / centre : pattern[i % period] - centre));
    const residuals = observed.map((v, i) => {
      const t = trend[i];
      if (t === null) return null;
      if (!multiplicative) return v - t - seasonal[i];
      return t !== 0 && seasonal[i] !== 0 ? v / (t * seasonal[i]) : null;
    });
    return [observed, trend, seasonal, residuals];
  },

  // Replaces stats.tTest. HydroLang's put population variances (÷ n) where Student's t takes
  // sample variances (÷ n − 1), so t was too large by √(n/(n − 1)) for one sample (4.74 where
  // t is 4.24), and it gave no p-value. Sample variances, and the two-sided p. 'two' is the
  // pooled-variance test, as it was; paired samples are matched by position.
  tTest({ params, args, data } = {}) {
    const type = params?.type ?? "one";
    const mu = params?.mu === undefined ? 0 : Number(params.mu);
    const read = (sample: unknown, name: string): number[] => {
      if (!Array.isArray(sample)) throw new Error(`tTest: data.${name} must be an array of numbers.`);
      return toValues(sample);
    };
    const describe = (xs: number[], name: string): { n: number; mean: number; variance: number } => {
      const n = xs.length;
      if (n < 2) throw new Error(`tTest: ${name} needs at least 2 values.`);
      const mean = xs.reduce((s, v) => s + v, 0) / n;
      return { n, mean, variance: xs.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1) };
    };
    const finite = (xs: number[]): number[] => xs.filter((v) => Number.isFinite(v));
    if (params?.type === undefined && data?.sample2 !== undefined) {
      throw new Error("tTest: sample2 was sent with no type. Set type 'two' for independent samples, or 'paired' for samples matched on their times, or by position.");
    }
    const first = read(data?.sample1, "sample1");
    let t: number;
    let df: number;
    if (type === "one") {
      const a = describe(finite(first), "sample1");
      t = (a.mean - mu) / Math.sqrt(a.variance / a.n);
      df = a.n - 1;
    } else if (type === "two") {
      const a = describe(finite(first), "sample1");
      const b = describe(finite(read(data?.sample2, "sample2")), "sample2");
      df = a.n + b.n - 2;
      const pooled = ((a.n - 1) * a.variance + (b.n - 1) * b.variance) / df;
      t = (a.mean - b.mean) / Math.sqrt(pooled * (1 / a.n + 1 / b.n));
    } else if (type === "paired") {
      read(data?.sample2, "sample2");
      const pair = paired(data.sample1, data.sample2, "tTest", ["sample1", "sample2"]);
      const d = describe(finite(pair.a.map((v, i) => v - pair.b[i])), "the paired samples");
      t = d.mean / Math.sqrt(d.variance / d.n);
      df = d.n - 1;
    } else {
      throw new Error("tTest: type must be 'one', 'two' or 'paired'.");
    }
    return { t, df, p: tTwoSided(t, df) };
  },

  // Replaces stats.fTest. HydroLang's F was the ratio of population variances, which is the
  // F ratio only when the samples are the same size (0.107 where it is 0.119), and it gave no
  // p-value. The ratio of sample variances, and the two-sided p.
  fTest({ params, args, data } = {}) {
    const variance = (sample: unknown, name: string): { v: number; df: number } => {
      if (!Array.isArray(sample)) throw new Error(`fTest: data.${name} must be an array of numbers.`);
      const xs = toValues(sample).filter((x) => Number.isFinite(x));
      if (xs.length < 2) throw new Error(`fTest: ${name} needs at least 2 values.`);
      const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
      return { v: xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (xs.length - 1), df: xs.length - 1 };
    };
    const a = variance(data?.sample1, "sample1");
    const b = variance(data?.sample2, "sample2");
    if (b.v === 0) throw new Error("fTest: sample2 has no variance to divide by.");
    const F = a.v / b.v;
    const upper = fUpper(F, a.df, b.df);
    return { F, df1: a.df, df2: b.df, p: Math.min(1, 2 * Math.min(upper, 1 - upper)) };
  },
  // ---- a series in, a series out, on the same times ----
  //
  // HydroLang's versions of the next four dropped the missing values first and returned a
  // shorter list. For a stored series that closed up its gaps, so the values after a gap no
  // longer sat on their dates, and the result came back with no times and no units. Each of
  // these keeps one value per input value, null where it cannot be computed, in the layout the
  // series came in. A stored series comes back as a stored series on the same times.

  // Replaces stats.simpleMovingAverage. The mean of each window of `windowSize` consecutive
  // values, placed on the last value of the window, or on its middle with align 'centre'. A
  // window that is not full, or that holds a missing value, gives null.
  simpleMovingAverage({ params, args, data } = {}, context) {
    const { series, values } = positional(data);
    const size = Number(params?.windowSize);
    if (!Number.isInteger(size) || size < 1 || size > values.length) throw new Error(`simpleMovingAverage: windowSize must be a whole number from 1 to the length of the series (${values.length}).`);
    const align = params?.align ?? "end";
    if (align !== "end" && align !== "centre" && align !== "center") throw new Error("simpleMovingAverage: align must be 'end' or 'center'.");
    if (align !== "end" && size % 2 === 0) throw new Error("simpleMovingAverage: a centered window needs an odd windowSize, so that it has a middle value.");
    const shift = align === "end" ? 0 : (size - 1) / 2;
    const out: (number | null)[] = new Array(values.length).fill(null);
    let sum = 0;
    let missing = 0;
    for (let i = 0; i < values.length; i++) {
      const entering = values[i];
      if (entering === null) missing++;
      else sum += entering;
      if (i >= size) {
        const leaving = values[i - size];
        if (leaving === null) missing--;
        else sum -= leaving;
      }
      if (i >= size - 1 && missing === 0) out[i - shift] = sum / size;
    }
    return seriesOut(series, out, context, `${size}-value moving average`, {
      note: `Moving average over ${size} values, each placed on the ${align === "end" ? "last" : "middle"} value of its window.`,
    });
  },

  // Replaces stats.exponentialMovingAverage: alpha × the value + (1 − alpha) × the previous
  // result. The first value starts the average and is returned as it is, where HydroLang's
  // left it out. A missing value gives null and the average carries on from the last result.
  exponentialMovingAverage({ params, args, data } = {}, context) {
    const { series, values } = positional(data);
    const alpha = Number(params?.alpha);
    if (!(alpha > 0 && alpha <= 1)) throw new Error("exponentialMovingAverage: alpha must be above 0 and at most 1.");
    let last: number | null = null;
    const out = values.map((v) => {
      if (v === null) return null;
      last = last === null ? v : alpha * v + (1 - alpha) * last;
      return last;
    });
    return seriesOut(series, out, context, `exponential moving average, alpha ${alpha}`, { note: `Exponential moving average with alpha ${alpha}.` });
  },

  // Replaces stats.differencing. HydroLang's called the lag `order` and failed on a series
  // with times. Here `lag` is the lag and `order` the number of times the series is
  // differenced (decided with the user, 2026-10-06): order 2 is the difference of the
  // differences.
  differencing({ params, args, data } = {}, context) {
    const { series, values } = positional(data);
    const lag = params?.lag === undefined ? 1 : Number(params.lag);
    const order = params?.order === undefined ? 1 : Number(params.order);
    if (!Number.isInteger(lag) || lag < 1 || !Number.isInteger(order) || order < 1) throw new Error("differencing: lag and order must be whole numbers of 1 or more.");
    if (lag * order >= values.length) throw new Error(`differencing: lag × order must be less than the length of the series (${values.length}).`);
    let out: (number | null)[] = values;
    for (let k = 0; k < order; k++) {
      const before = out;
      out = before.map((v, i) => (i >= lag && v !== null && before[i - lag] !== null ? v - (before[i - lag] as number) : null));
    }
    const what = order === 1 ? `the difference at a lag of ${lag}` : `the order-${order} difference at a lag of ${lag}`;
    return seriesOut(series, out, context, what, { note: `${what[0].toUpperCase()}${what.slice(1)}.` });
  },

  // Replaces stats.standardize: (value − mean) ÷ standard deviation, the sample one (÷ n − 1)
  // unless `population` is true, as stats.stddev's is. HydroLang's used the population one.
  // The result has no units: a stored series comes back as a series of standardized anomalies.
  standardize({ params, args, data } = {}, context) {
    const { series, values } = positional(data);
    const real = values.filter((v): v is number => v !== null);
    if (real.length < 2) throw new Error("standardize: needs at least 2 values.");
    const mean = real.reduce((s, v) => s + v, 0) / real.length;
    const sd = Math.sqrt(spread(real, params?.population, "standardize"));
    if (!(sd > 0)) throw new Error("standardize: every value is the same, so there is no spread to divide by.");
    const out = values.map((v) => (v === null ? null : (v - mean) / sd));
    return seriesOut(series, out, context, "standardized: (value − mean) ÷ standard deviation", {
      note: `Standardized with mean ${Number(mean.toPrecision(6))} and standard deviation ${Number(sd.toPrecision(6))}; the result has no units.`,
      as: "standardized_anomaly",
      structured: { mean, sd },
    });
  },

  // ---- statistics that depend on position, or that are wanted several at a time ----

  // Replaces stats.autoCorrelation. The estimate is HydroLang's, the usual one: the sum of
  // (x_t − mean)(x_t+k − mean) over the sum of (x_t − mean)². HydroLang's dropped the missing
  // values first, which pairs a value with the wrong neighbour after every gap; here a pair
  // with a missing value is left out, the rest stay k steps apart, and each lag is scaled as
  // R's acf(na.action = na.pass) scales it. `lag` may be a list.
  autoCorrelation({ params, args, data } = {}) {
    const { values } = positional(data);
    return lagged(params?.lag, values.length, "autoCorrelation", (lags) => {
      const r = autocorrelations(values, Math.max(...lags));
      return lags.map((k) => r[k]);
    });
  },

  // Replaces stats.partialAutoCorrelation: the Durbin-Levinson recursion on the
  // autocorrelations above, as HydroLang's was. `lag` may be a list; lag 0 is 1.
  partialAutoCorrelation({ params, args, data } = {}) {
    const { values } = positional(data);
    return lagged(params?.lag, values.length, "partialAutoCorrelation", (lags) => {
      const top = Math.max(...lags);
      const r = autocorrelations(values, top);
      const partial: number[] = [1];
      let previous: number[] = [];
      for (let k = 1; k <= top; k++) {
        let num = r[k];
        let den = 1;
        for (let j = 1; j < k; j++) {
          num -= previous[j] * r[k - j];
          den -= previous[j] * r[j];
        }
        const current: number[] = [];
        current[k] = num / den;
        for (let j = 1; j < k; j++) current[j] = previous[j] - current[k] * previous[k - j];
        partial[k] = current[k];
        previous = current;
      }
      return lags.map((k) => partial[k]);
    });
  },

  // Replaces stats.quantile. The method is HydroLang's: linear interpolation between the
  // sorted values, the default of R and NumPy. HydroLang's took one probability, and gave
  // nothing or a wrong value for one outside 0 to 1. `q` may be a list, as a flow-duration
  // curve needs, and one outside 0 to 1 is refused.
  quantile({ params, args, data } = {}) {
    const sorted = positional(data).values.filter((v): v is number => v !== null).sort((a, b) => a - b);
    if (!sorted.length) throw new Error("quantile: no values.");
    const sent = params?.q;
    if (sent === undefined || sent === null) throw new Error("quantile: params.q is required: a probability from 0 to 1, or a list of them.");
    const at = (q: number): number => {
      if (!(q >= 0 && q <= 1)) throw new Error(`quantile: q must be from 0 to 1, not ${q}.`);
      const h = (sorted.length - 1) * q;
      const lo = Math.floor(h);
      return lo + 1 < sorted.length ? sorted[lo] + (h - lo) * (sorted[lo + 1] - sorted[lo]) : sorted[lo];
    };
    return Array.isArray(sent) ? sent.map((q) => at(Number(q))) : at(Number(sent));
  },
  // ---- spread: the sample standard deviation unless asked for the population one ----

  // Replaces stats.stddev and stats.variance. HydroLang's divide by n, the population
  // formula. A record is a sample, and R's sd() and var(), Bulletin 17B and the hydrology
  // texts divide by n − 1; that is the default here, and `population: true` gives HydroLang's.
  stddev({ params, args, data } = {}) {
    return Math.sqrt(spread(numericValues(data, "stddev"), params?.population, "stddev"));
  },
  variance({ params, args, data } = {}) {
    return spread(numericValues(data, "variance"), params?.population, "variance");
  },

  // Replace stats.sum, mean, median, min, max and frequency. HydroLang's sum added the input
  // as given, so numeric text was joined ("1" + "2" = "12") and [time, value] pairs were
  // concatenated; its mean counted a missing value as 0; min and max spread the values into
  // Math.min, which fails beyond about 125,000 values; and median and frequency read two
  // arrays [times, values] with numeric times as the times. Each reads the values of a series,
  // leaves the missing ones out, and refuses an input with none.
  sum({ params, args, data } = {}) {
    return numericValues(data, "sum").reduce((t, v) => t + v, 0);
  },
  mean({ params, args, data } = {}) {
    const values = numericValues(data, "mean");
    return values.reduce((t, v) => t + v, 0) / values.length;
  },
  median({ params, args, data } = {}) {
    const sorted = numericValues(data, "median").sort((p, q) => p - q);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  },
  min({ params, args, data } = {}) {
    let least = Infinity;
    for (const v of numericValues(data, "min")) if (v < least) least = v;
    return least;
  },
  max({ params, args, data } = {}) {
    let most = -Infinity;
    for (const v of numericValues(data, "max")) if (v > most) most = v;
    return most;
  },
  frequency({ params, args, data } = {}) {
    const counts: Record<string, number> = {};
    for (const v of numericValues(data, "frequency")) counts[String(v)] = (counts[String(v)] ?? 0) + 1;
    return counts;
  },

  // Replaces stats.timegaps. HydroLang's read a stored series, which is [time, value] pairs, as
  // a single time and so found no gaps; it never looked at the first or the last time; and for a
  // series with no gaps it returned nothing, which broke the reply. This reads the times of any
  // series and returns one {after, before, minutes, missing} per irregular spacing: the times
  // either side, the spacing, and how many steps of `timestep` are missing. An empty list when
  // the spacing is regular. Text times are dates; plain numbers are minutes, as HydroLang took them.
  timegaps({ params, args, data } = {}) {
    const s = readSeries(data);
    const times = s.form === "values" ? s.values : s.times;
    if (!times || times.length < 2) throw new Error("timegaps: needs at least two times.");
    const minutes = times.map((t) => (typeof t === "number" ? t : parseTime(t) / 60000));
    if (minutes.some((m) => !Number.isFinite(m))) throw new Error("timegaps: a time could not be read.");
    let step = params?.timestep === undefined ? Infinity : Number(params.timestep);
    if (params?.timestep === undefined) for (let i = 1; i < minutes.length; i++) if (minutes[i] - minutes[i - 1] > 0) step = Math.min(step, minutes[i] - minutes[i - 1]);
    if (!(step > 0) || !Number.isFinite(step)) throw new Error("timegaps: timestep must be above 0, in minutes.");
    const gaps: { after: unknown; before: unknown; minutes: number; missing: number }[] = [];
    for (let i = 1; i < minutes.length; i++) {
      const spacing = minutes[i] - minutes[i - 1];
      if (!(spacing > 0)) throw new Error(`timegaps: the times must rise; ${String(times[i])} does not come after ${String(times[i - 1])}.`);
      if (Math.abs(spacing - step) > 1e-6 * step) gaps.push({ after: times[i - 1], before: times[i], minutes: spacing, missing: Math.max(0, Math.round(spacing / step) - 1) });
    }
    return outcome(gaps, { note: `${gaps.length} irregular spacing(s) in ${times.length} times, at a step of ${step} minutes.` });
  },

  // Replaces stats.bootstrap. HydroLang's ran the statistic named by calling its own method of
  // that name, so 'stddev' and 'variance' were the population ones, unlike stats.stddev here,
  // any name was tried, and the number of resamples had no limit. The statistic is one of seven
  // and computed as the gateway's own; the standard error is the sample standard deviation of
  // the resampled statistics; the interval is their percentiles, by linear interpolation.
  bootstrap({ params, args, data } = {}) {
    // How many is the caller's (until 2026-10-15, 10 to 100,000): 2 or more, the fewest with an
    // interval between them, and as many as the memory holds.
    const iterations = params?.iterations === undefined ? 1000 : Number(params.iterations);
    if (!Number.isInteger(iterations) || iterations < 2) throw new Error("bootstrap: iterations must be a whole number of 2 or more.");
    fitsInMemory(iterations * 16, `bootstrap of ${iterations} iterations`, "ask for fewer iterations");
    const name = params?.statistic ?? "mean";
    const statistic = BOOTSTRAP_STATISTICS[name];
    if (!statistic) throw new Error(`bootstrap: statistic must be one of ${Object.keys(BOOTSTRAP_STATISTICS).join(", ")}.`);
    const alpha = params?.alpha === undefined ? 0.05 : Number(params.alpha);
    if (!(alpha > 0 && alpha < 1)) throw new Error("bootstrap: alpha must be between 0 and 1.");
    const values = numericValues(data, "bootstrap");
    if (values.length < 2) throw new Error("bootstrap: needs at least 2 values.");
    const originalStat = statistic(values);
    const resampled: number[] = [];
    const sample = new Array(values.length);
    for (let i = 0; i < iterations; i++) {
      for (let j = 0; j < values.length; j++) sample[j] = values[Math.floor(Math.random() * values.length)];
      resampled.push(statistic(sample));
    }
    const meanResampled = resampled.reduce((t, v) => t + v, 0) / iterations;
    const sorted = resampled.slice().sort((p, q) => p - q);
    const at = (q: number): number => {
      const h = (iterations - 1) * q;
      const lo = Math.floor(h);
      return lo + 1 < iterations ? sorted[lo] + (h - lo) * (sorted[lo + 1] - sorted[lo]) : sorted[lo];
    };
    return { originalStat, meanResampled, bias: meanResampled - originalStat, stdError: Math.sqrt(BOOTSTRAP_STATISTICS.variance(resampled)), ci: [at(alpha / 2), at(1 - alpha / 2)] };
  },

  // Checks in front of stats.poissonProcess, which is HydroLang's: with a rate of 0 or less it
  // returned nothing or grew a list until memory ran out, and it had no limit on its size.
  poissonProcess({ params, args, data } = {}) {
    const lambda = Number(params?.lambda);
    const timeFrame = Number(params?.timeFrame);
    if (!(lambda > 0) || !(timeFrame > 0)) throw new Error("poissonProcess: params.lambda and params.timeFrame are required, both above 0.");
    // As many events as the memory holds (until 2026-10-15 at most 1,000,000). HydroLang's list
    // grows past the mean count: room is asked for twice that.
    fitsInMemory(lambda * timeFrame * 2 * 16, `poissonProcess's about ${Math.round(lambda * timeFrame)} events`, "a lower rate or a shorter timeFrame");
    return this.poissonProcess({ params, args, data });
  },

  // Checks in front of stats.runMarkovChainMonteCarlo, which is HydroLang's: a row of the
  // transition matrix that does not sum to 1 kept the chain where it was, and a state outside
  // the matrix failed with a TypeError.
  runMarkovChainMonteCarlo({ params, args, data } = {}) {
    const matrix = data?.transitionMatrix;
    const states = Array.isArray(matrix) ? matrix.length : 0;
    if (!states || !matrix.every((row: unknown) => Array.isArray(row) && row.length === states && row.every((p) => Number(p) >= 0))) {
      throw new Error("runMarkovChainMonteCarlo: data.transitionMatrix must be square, with probabilities of 0 or more.");
    }
    const off = matrix.findIndex((row: number[]) => Math.abs(row.reduce((t, p) => t + Number(p), 0) - 1) > 1e-6);
    if (off >= 0) throw new Error(`runMarkovChainMonteCarlo: row ${off} of the transition matrix does not sum to 1.`);
    const state = Number(data?.initialState);
    if (!Number.isInteger(state) || state < 0 || state >= states) throw new Error(`runMarkovChainMonteCarlo: data.initialState must be a state from 0 to ${states - 1}.`);
    const iterations = params?.iterations === undefined ? 100 : Number(params.iterations);
    // How many is the caller's (until 2026-10-15 at most 1,000,000), as many as the memory holds.
    if (!Number.isInteger(iterations) || iterations < 1) throw new Error("runMarkovChainMonteCarlo: iterations must be a whole number of 1 or more.");
    fitsInMemory(iterations * 16, `runMarkovChainMonteCarlo of ${iterations} iterations`, "ask for fewer iterations");
    return this.runMarkovChainMonteCarlo({ params, args, data });
  },

  // ---- tests: a p-value, and the one R gives ----

  // Replaces stats.anova: HydroLang's F, and the p-value it did not give.
  anova({ params, args, data } = {}) {
    if (!Array.isArray(data) || data.length < 2) throw new Error("anova: data must be an array of at least 2 samples.");
    const samples = data.map((s: unknown, i: number) => {
      const xs = toValues(s).filter((v) => Number.isFinite(v));
      if (!xs.length) throw new Error(`anova: sample ${i + 1} has no values.`);
      return xs;
    });
    const all = samples.flat();
    const grand = all.reduce((a, b) => a + b, 0) / all.length;
    let between = 0;
    let within = 0;
    for (const xs of samples) {
      const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
      between += xs.length * (mean - grand) ** 2;
      for (const v of xs) within += (v - mean) ** 2;
    }
    const dfBetween = samples.length - 1;
    const dfWithin = all.length - samples.length;
    if (dfWithin < 1) throw new Error("anova: needs more values than samples.");
    const F = between / dfBetween / (within / dfWithin);
    return { F, dfBetween, dfWithin, p: fUpper(F, dfBetween, dfWithin) };
  },

  // Replaces stats.mannWhitney. HydroLang's p was the plain normal approximation, with no
  // correction for ties or continuity, at any sample size. This gives R's wilcox.test: the exact
  // p from the distribution of U when both samples are under 50 and there are no ties, and the
  // normal approximation with both corrections otherwise. Two-sided.
  mannWhitney({ params, args, data } = {}) {
    const x = finite(data?.sample1, "mannWhitney", "sample1");
    const y = finite(data?.sample2, "mannWhitney", "sample2");
    const { ranks, ties } = rank([...x, ...y]);
    const n1 = x.length;
    const n2 = y.length;
    const u1 = ranks.slice(0, n1).reduce((a, b) => a + b, 0) - (n1 * (n1 + 1)) / 2;
    const U = Math.min(u1, n1 * n2 - u1);
    if (n1 < 50 && n2 < 50 && !ties.length) {
      // The ways of choosing n1 of the N ranks with each rank sum, from which U = sum − n1(n1 + 1)/2.
      const counts = subsetSums(n1 + n2, n1);
      const total = counts.reduce((a, b) => a + b, 0);
      const below = (u: number): number => counts.slice(0, u + (n1 * (n1 + 1)) / 2 + 1).reduce((a, b) => a + b, 0) / total;
      return { U, p: Math.min(1, 2 * below(U)), method: "exact" };
    }
    const N = n1 + n2;
    const sigma = Math.sqrt(((n1 * n2) / 12) * (N + 1 - ties.reduce((s, t) => s + t ** 3 - t, 0) / (N * (N - 1))));
    return { U, p: twoSided(u1 - (n1 * n2) / 2, sigma), method: "normal approximation, corrected for ties and continuity" };
  },

  // Replaces stats.wilcoxonSignedRank, for the same reason: R's exact p for under 50 pairs with
  // no ties and no zero differences, the corrected normal approximation otherwise. W is the
  // smaller of the two rank sums, as HydroLang's was. Two series with times are paired on their
  // times, plain arrays by position; a pair with a missing value, or no difference, is left out.
  wilcoxonSignedRank({ params, args, data } = {}) {
    if (!Array.isArray(data?.sample1) || !Array.isArray(data?.sample2)) throw new Error("wilcoxonSignedRank: data needs sample1 and sample2, two arrays.");
    const { a, b } = paired(data.sample1, data.sample2, "wilcoxonSignedRank", ["sample1", "sample2"]);
    const all = a.map((v, i) => v - b[i]).filter((d) => Number.isFinite(d));
    const differences = all.filter((d) => d !== 0);
    const zeros = all.length - differences.length;
    const n = differences.length;
    if (n < 1) throw new Error("wilcoxonSignedRank: no pair has a difference.");
    const { ranks, ties } = rank(differences.map(Math.abs));
    const plus = ranks.reduce((s, r, i) => s + (differences[i] > 0 ? r : 0), 0);
    const W = Math.min(plus, (n * (n + 1)) / 2 - plus);
    if (n < 50 && !ties.length && !zeros) {
      const counts = subsetSums(n, -1);
      const total = 2 ** n;
      return { W, n, p: Math.min(1, (2 * counts.slice(0, W + 1).reduce((s, c) => s + c, 0)) / total), method: "exact" };
    }
    const sigma = Math.sqrt((n * (n + 1) * (2 * n + 1)) / 24 - ties.reduce((s, t) => s + t ** 3 - t, 0) / 48);
    return { W, n, p: twoSided(plus - (n * (n + 1)) / 4, sigma), method: "normal approximation, corrected for ties and continuity" };
  },

  // Replaces stats.andersonDarling. HydroLang's standardized with the population standard
  // deviation, where the test and its p-value formula are for the sample one, and fixed the level
  // at 0.05. The p-value is D'Agostino and Stephens' (1986) for A* = A²(1 + 0.75/n + 2.25/n²),
  // as R's nortest uses, and as HydroLang's had it.
  andersonDarling({ params, args, data } = {}) {
    const x = numericValues(data, "andersonDarling").sort((p, q) => p - q);
    const n = x.length;
    if (n < 8) throw new Error("andersonDarling: needs at least 8 values.");
    const alpha = params?.alpha === undefined ? 0.05 : Number(params.alpha);
    const mean = x.reduce((s, v) => s + v, 0) / n;
    const sd = Math.sqrt(x.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1));
    if (!(sd > 0)) throw new Error("andersonDarling: every value is the same.");
    const cdf = x.map((v) => Math.min(1 - 1e-15, Math.max(1e-15, normalCdf((v - mean) / sd))));
    let sum = 0;
    for (let i = 0; i < n; i++) sum += (2 * i + 1) * (Math.log(cdf[i]) + Math.log(1 - cdf[n - 1 - i]));
    const A2 = -n - sum / n;
    const A2_adj = A2 * (1 + 0.75 / n + 2.25 / (n * n));
    // D'Agostino and Stephens' formula for A* ≥ 0.6 turns back up above A* ≈ 307 and then
    // overflows; R's nortest uses it below 10 and gives 3.7e-24 from there.
    const p =
      A2_adj >= 10
        ? 3.7e-24
        : A2_adj >= 0.6
        ? Math.exp(1.2937 - 5.709 * A2_adj + 0.0186 * A2_adj ** 2)
        : A2_adj >= 0.34
          ? Math.exp(0.9177 - 4.279 * A2_adj - 1.38 * A2_adj ** 2)
          : A2_adj > 0.2
            ? 1 - Math.exp(-8.318 + 42.796 * A2_adj - 59.938 * A2_adj ** 2)
            : 1 - Math.exp(-13.436 + 101.14 * A2_adj - 223.73 * A2_adj ** 2);
    return { A2, A2_adj, p, significant: p < alpha };
  },
};

/** Bias-corrected sample skewness and excess kurtosis (what spreadsheets call SKEW and KURT),
 *  on the sample standard deviation. null where there are too few values, or no spread. */
function sampleShape(values: number[]): { skewness: number | null; kurtosis: number | null } {
  const n = values.length;
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const sd = Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1));
  if (n < 3 || !(sd > 0)) return { skewness: null, kurtosis: null };
  const moment = (k: number): number => values.reduce((s, v) => s + ((v - mean) / sd) ** k, 0);
  return {
    skewness: (n / ((n - 1) * (n - 2))) * moment(3),
    kurtosis: n < 4 ? null : ((n * (n + 1)) / ((n - 1) * (n - 2) * (n - 3))) * moment(4) - (3 * (n - 1) ** 2) / ((n - 2) * (n - 3)),
  };
}

/** The values of a series by position, null where one is missing, so that nothing shifts. */
function positional(data: unknown): { series: ReturnType<typeof readSeries>; values: (number | null)[] } {
  const series = readSeries(data);
  const values = (series.values ?? []).map((v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v)));
  if (!values.length) throw new Error("The series has no values.");
  return { series, values };
}

/** A series made from another, value for value: in the layout it came in, and stored on the
 *  times of a stored one, with what was done to it as its method. `as` names what the result
 *  measures when that is no longer what the series measured, as a z-score of a discharge is
 *  not a discharge; it is unitless. */
function seriesOut(
  series: ReturnType<typeof readSeries>,
  out: (number | null)[],
  context: InvokeContext | undefined,
  method: string,
  o: { note: string; as?: string; structured?: Record<string, unknown> }
): unknown {
  const empty = out.filter((v) => v === null).length;
  return outcome(relaid(series, out), {
    note: `${o.note} ${out.length - empty} of ${out.length} values${empty ? `; ${empty} are null, where the input was missing or there was not enough of it` : ""}.`,
    meta: seriesMeta(context?.handles.data, out, { method, ...(o.as ? { standard_name: o.as, cf_standard_name: undefined, units: "1" } : {}) }),
    structured: { values: out.length - empty, empty, ...o.structured },
  });
}

/** Autocorrelations at lags 0 to `top`, over the pairs that are both there, scaled as R's
 *  acf(na.action = na.pass) scales them: the sum at lag k over its pairs, divided by (pairs + k),
 *  over the variance of the values there are. With no gap this is the usual estimate. Dividing
 *  every lag by the same sum of squares, as this did at first, pulled it towards 0 at a gap. */
function autocorrelations(values: (number | null)[], top: number): number[] {
  const real = values.filter((v): v is number => v !== null);
  const mean = real.reduce((s, v) => s + v, 0) / real.length;
  const variance = real.reduce((s, v) => s + (v - mean) ** 2, 0) / real.length;
  if (!(variance > 0)) throw new Error("Every value is the same, so the series has no autocorrelation.");
  const r: number[] = [];
  for (let k = 0; k <= top; k++) {
    let sum = 0;
    let pairs = 0;
    for (let i = 0; i + k < values.length; i++) {
      const a = values[i];
      const b = values[i + k];
      if (a !== null && b !== null) {
        sum += (a - mean) * (b - mean);
        pairs++;
      }
    }
    r.push(pairs ? sum / (pairs + k) / variance : NaN);
  }
  return r;
}

/** One result for one lag, or a list for a list of lags. */
function lagged(sent: unknown, length: number, name: string, compute: (lags: number[]) => number[]): number | number[] {
  if (sent === undefined || sent === null) throw new Error(`${name}: params.lag is required: a number of steps, or a list of them.`);
  const lags = (Array.isArray(sent) ? sent : [sent]).map(Number);
  if (!lags.length || lags.some((k) => !Number.isInteger(k) || k < 0 || k >= length)) throw new Error(`${name}: a lag must be a whole number from 0 to one less than the length of the series (${length}).`);
  const results = compute(lags);
  return Array.isArray(sent) ? results : results[0];
}

/** The variance: ÷ (n − 1) for a sample, ÷ n for a population. */
function spread(values: number[], population: unknown, name: string): number {
  const n = values.length;
  const whole = population === true || population === "true";
  if (n < (whole ? 1 : 2)) throw new Error(`${name}: needs at least ${whole ? 1 : 2} value(s).`);
  const mean = values.reduce((s, v) => s + v, 0) / n;
  return values.reduce((s, v) => s + (v - mean) ** 2, 0) / (whole ? n : n - 1);
}

/** The finite numbers of a sample, or an error naming it. */
function finite(sample: unknown, fn: string, name: string): number[] {
  if (!Array.isArray(sample)) throw new Error(`${fn}: data.${name} must be an array of numbers.`);
  const xs = toValues(sample).filter((v) => Number.isFinite(v));
  if (!xs.length) throw new Error(`${fn}: ${name} has no values.`);
  return xs;
}

/** Ranks from 1, tied values sharing their mean rank, and the size of each group of ties. */
function rank(values: number[]): { ranks: number[]; ties: number[] } {
  const order = values.map((v, i) => i).sort((p, q) => values[p] - values[q]);
  const ranks = new Array(values.length);
  const ties: number[] = [];
  for (let i = 0; i < order.length; ) {
    let j = i + 1;
    while (j < order.length && values[order[j]] === values[order[i]]) j++;
    for (let k = i; k < j; k++) ranks[order[k]] = (i + 1 + j) / 2;
    if (j - i > 1) ties.push(j - i);
    i = j;
  }
  return { ranks, ties };
}

/** How many ways each sum can be made from the whole numbers 1 to n: from exactly `size` of
 *  them, or from any number of them when `size` is −1. Index = the sum. */
function subsetSums(n: number, size: number): number[] {
  const most = (n * (n + 1)) / 2;
  if (size < 0) {
    const ways = new Array(most + 1).fill(0);
    ways[0] = 1;
    for (let r = 1; r <= n; r++) for (let s = most; s >= r; s--) ways[s] += ways[s - r];
    return ways;
  }
  // ways[c][s]: c of the numbers seen so far, summing to s.
  const ways = Array.from({ length: size + 1 }, () => new Array(most + 1).fill(0));
  ways[0][0] = 1;
  for (let r = 1; r <= n; r++) for (let c = Math.min(size, r); c >= 1; c--) for (let s = most; s >= r; s--) ways[c][s] += ways[c - 1][s - r];
  return ways[size];
}

/** The two-sided p of a statistic's distance from its mean under the normal approximation,
 *  with the continuity correction, as R's wilcox.test computes it. */
function twoSided(distance: number, sigma: number): number {
  if (!(sigma > 0)) return 1;
  const z = (distance - Math.sign(distance) * 0.5) / sigma;
  return Math.min(1, 2 * (1 - normalCdf(Math.abs(z))));
}

/** Sen's slope: the median of (x_j − x_i) / (t_j − t_i) over every pair, all held to find their
 *  median: n(n − 1)/2 numbers of 8 bytes. */
function senSlope(x: number[], t: number[]): number {
  const slopes = new Float64Array((x.length * (x.length - 1)) / 2);
  let k = 0;
  for (let i = 0; i < x.length - 1; i++) for (let j = i + 1; j < x.length; j++) slopes[k++] = (x[j] - x[i]) / (t[j] - t[i]);
  slopes.sort();
  const mid = slopes.length >> 1;
  return slopes.length % 2 ? slopes[mid] : (slopes[mid - 1] + slopes[mid]) / 2;
}

/** The numbers of a series, by value: plain numbers or numeric text, [time, value] pairs, or two
 *  arrays [times, values], with the missing ones left out. An input with none is refused. */
function numericValues(data: unknown, name: string): number[] {
  if (typeof data === "number") return Number.isFinite(data) ? [data] : [];
  const values = positional(data).values.filter((v): v is number => v !== null);
  if (!values.length) throw new Error(`${name}: no values.`);
  return values;
}

/** The statistics stats.bootstrap can resample, as the gateway computes them. */
const BOOTSTRAP_STATISTICS: Record<string, (xs: number[]) => number> = {
  mean: (xs) => xs.reduce((t, v) => t + v, 0) / xs.length,
  median: (xs) => {
    const sorted = xs.slice().sort((p, q) => p - q);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  },
  stddev: (xs) => Math.sqrt(BOOTSTRAP_STATISTICS.variance(xs)),
  variance: (xs) => {
    const mean = xs.reduce((t, v) => t + v, 0) / xs.length;
    return xs.reduce((t, v) => t + (v - mean) ** 2, 0) / (xs.length - 1);
  },
  min: (xs) => xs.reduce((m, v) => (v < m ? v : m), Infinity),
  max: (xs) => xs.reduce((m, v) => (v > m ? v : m), -Infinity),
  sum: (xs) => xs.reduce((t, v) => t + v, 0),
};

/** P(D < d) for the two-sample Kolmogorov-Smirnov statistic of samples of n and m with no
 *  ties: the share of the lattice paths from (0, 0) to (n, m) that stay within d of the
 *  diagonal (Hodges 1958; R's psmirnov2x). */
function smirnovBelow(d: number, n: number, m: number): number {
  if (n > m) [n, m] = [m, n];
  const q = (0.5 + Math.floor(d * n * m - 1e-7)) / (n * m);
  const u = new Array(m + 1);
  for (let j = 0; j <= m; j++) u[j] = j / m > q ? 0 : 1;
  for (let i = 1; i <= n; i++) {
    const w = i / (i + m);
    u[0] = i / n > q ? 0 : w * u[0];
    for (let j = 1; j <= m; j++) u[j] = Math.abs(i / n - j / m) > q ? 0 : w * u[j] + u[j - 1];
  }
  return u[m];
}
