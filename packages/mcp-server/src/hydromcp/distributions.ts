// Probability distributions for hydromcp:distribution.evaluate and .sample: for each, its
// density (or probability, for the discrete ones), cumulative probability and quantile.
//
// Parameter names follow what hydromcp:frequency.analysis reports for the distributions it
// fits (gumbel, lognormal, logpearson3, gev), so a fit's parameters can be passed here as they are.

import { incompleteBeta } from "../hydrolang-fixes/numerics.ts";
import { gammaP, gammaPInv, lnGamma, normalInv, pearson3K } from "../lib/frequency.ts";

type P = Record<string, number>;

export interface Distribution {
  /** The parameters it needs, with what each is. */
  parameters: Record<string, string>;
  /** Whole-number outcomes: `density` is then a probability. */
  discrete?: true;
  /** What is wrong with the parameters, or null. */
  problem(p: P): string | null;
  density(x: number, p: P): number;
  cumulative(x: number, p: P): number;
  /** The value with cumulative probability q; at 0 and 1, the end of the range. */
  quantile(q: number, p: P): number;
}

/** Standard normal cumulative probability, through the incomplete gamma function. */
const phi = (z: number): number => 0.5 + (z >= 0 ? 0.5 : -0.5) * gammaP(0.5, (z * z) / 2);
const above = (name: string, v: number, floor = 0): string | null => (v > floor ? null : `${name} must be above ${floor}`);
const probability = (name: string, v: number): string | null => (v >= 0 && v <= 1 ? null : `${name} must be from 0 to 1`);
const first = (...problems: (string | null)[]): string | null => problems.find((x) => x !== null) ?? null;
/** The smallest whole number, from `from` up, whose cumulative probability reaches q. A step
 *  that falls short of q only by rounding, as 0.6874999999999996 does of 0.6875, has reached it. */
function search(q: number, from: number, to: number, cumulative: (k: number) => number): number {
  for (let k = from; k < to; k++) if (cumulative(k) >= q - 1e-12) return k;
  return to;
}

// Pearson III by its moments, as flood frequency states it: a gamma distribution shifted, and
// reversed for a negative skew. This is the standardized one, of k = (x − mean) / sd with skew g.
// Its cumulative probability and density go the two ways pearson3K goes for the quantile (the
// gamma distribution; under a skew of 0.2, Wilson and Hilferty's normal approximation), so that
// a quantile is the one hydromcp:frequency.analysis reports and undoes the cumulative probability.
function pearson3(k: number, g: number): { cumulative: number; density: number } {
  const normal = (z: number): number => Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
  if (Math.abs(g) < 1e-6) return { cumulative: phi(k), density: normal(k) };
  // Beyond the bound at −2/g: below it for a positive skew, above it for a negative one.
  const beyond = { cumulative: g > 0 ? 0 : 1, density: 0 };
  const alpha = 4 / (g * g);
  if (alpha > 100) {
    const t = 1 + (g * k) / 2;
    if (t <= 0) return beyond;
    const z = (6 / g) * (Math.cbrt(t) - 1 + (g * g) / 36);
    return { cumulative: phi(z), density: normal(z) * t ** (-2 / 3) };
  }
  const r = Math.sqrt(alpha);
  const u = g > 0 ? alpha + r * k : alpha - r * k;
  if (u <= 0) return beyond;
  const below = gammaP(alpha, u);
  return { cumulative: g > 0 ? below : 1 - below, density: r * Math.exp((alpha - 1) * Math.log(u) - u - lnGamma(alpha)) };
}
function pearson3Quantile(q: number, g: number): number {
  if (q <= 0) return g > 1e-6 ? -2 / g : -Infinity;
  if (q >= 1) return g < -1e-6 ? -2 / g : Infinity;
  return pearson3K(q, g);
}

export const DISTRIBUTIONS: Record<string, Distribution> = {
  normal: {
    parameters: { mean: "the mean", sd: "the standard deviation, above 0" },
    problem: (p) => above("sd", p.sd),
    density: (x, p) => Math.exp(-0.5 * ((x - p.mean) / p.sd) ** 2) / (p.sd * Math.sqrt(2 * Math.PI)),
    cumulative: (x, p) => phi((x - p.mean) / p.sd),
    quantile: (q, p) => p.mean + p.sd * normalInv(q),
  },
  lognormal: {
    parameters: { mean_ln: "the mean of ln x", sd_ln: "the standard deviation of ln x, above 0" },
    problem: (p) => above("sd_ln", p.sd_ln),
    density: (x, p) => (x > 0 ? Math.exp(-0.5 * ((Math.log(x) - p.mean_ln) / p.sd_ln) ** 2) / (x * p.sd_ln * Math.sqrt(2 * Math.PI)) : 0),
    cumulative: (x, p) => (x > 0 ? phi((Math.log(x) - p.mean_ln) / p.sd_ln) : 0),
    quantile: (q, p) => Math.exp(p.mean_ln + p.sd_ln * normalInv(q)),
  },
  gamma: {
    parameters: { shape: "the shape, above 0", scale: "the scale, above 0" },
    problem: (p) => first(above("shape", p.shape), above("scale", p.scale)),
    density: (x, p) =>
      x > 0 ? Math.exp((p.shape - 1) * Math.log(x) - x / p.scale - p.shape * Math.log(p.scale) - lnGamma(p.shape)) : x === 0 && p.shape === 1 ? 1 / p.scale : 0,
    cumulative: (x, p) => (x > 0 ? gammaP(p.shape, x / p.scale) : 0),
    quantile: (q, p) => (q >= 1 ? Infinity : p.scale * gammaPInv(q, p.shape)),
  },
  exponential: {
    parameters: { rate: "the rate, above 0; the mean is 1 ÷ rate" },
    problem: (p) => above("rate", p.rate),
    density: (x, p) => (x >= 0 ? p.rate * Math.exp(-p.rate * x) : 0),
    cumulative: (x, p) => (x >= 0 ? 1 - Math.exp(-p.rate * x) : 0),
    quantile: (q, p) => -Math.log(1 - q) / p.rate,
  },
  uniform: {
    parameters: { min: "the lower bound", max: "the upper bound, above min" },
    problem: (p) => (p.max > p.min ? null : "max must be above min"),
    density: (x, p) => (x >= p.min && x <= p.max ? 1 / (p.max - p.min) : 0),
    cumulative: (x, p) => Math.min(1, Math.max(0, (x - p.min) / (p.max - p.min))),
    quantile: (q, p) => p.min + q * (p.max - p.min),
  },
  weibull: {
    parameters: { shape: "the shape, above 0", scale: "the scale, above 0" },
    problem: (p) => first(above("shape", p.shape), above("scale", p.scale)),
    density: (x, p) => (x > 0 ? (p.shape / p.scale) * (x / p.scale) ** (p.shape - 1) * Math.exp(-((x / p.scale) ** p.shape)) : 0),
    cumulative: (x, p) => (x > 0 ? 1 - Math.exp(-((x / p.scale) ** p.shape)) : 0),
    quantile: (q, p) => p.scale * (-Math.log(1 - q)) ** (1 / p.shape),
  },
  beta: {
    parameters: { alpha: "the first shape, above 0", beta: "the second shape, above 0" },
    problem: (p) => first(above("alpha", p.alpha), above("beta", p.beta)),
    density: (x, p) =>
      x > 0 && x < 1 ? Math.exp((p.alpha - 1) * Math.log(x) + (p.beta - 1) * Math.log(1 - x) + lnGamma(p.alpha + p.beta) - lnGamma(p.alpha) - lnGamma(p.beta)) : 0,
    cumulative: (x, p) => incompleteBeta(x, p.alpha, p.beta),
    quantile: (q, p) => {
      if (q <= 0 || q >= 1) return q <= 0 ? 0 : 1;
      let lo = 0;
      let hi = 1;
      for (let i = 0; i < 100; i++) {
        const mid = (lo + hi) / 2;
        if (incompleteBeta(mid, p.alpha, p.beta) < q) lo = mid;
        else hi = mid;
      }
      return (lo + hi) / 2;
    },
  },
  gumbel: {
    parameters: { location: "the location (the mode)", scale: "the scale, above 0" },
    problem: (p) => above("scale", p.scale),
    density: (x, p) => {
      const z = (x - p.location) / p.scale;
      return Math.exp(-(z + Math.exp(-z))) / p.scale;
    },
    cumulative: (x, p) => Math.exp(-Math.exp(-(x - p.location) / p.scale)),
    quantile: (q, p) => p.location - p.scale * Math.log(-Math.log(q)),
  },
  // Hosking's form: F(x) = exp(−(1 − k (x − ξ)/α)^(1/k)), with k below 0 for the heavy upper tail.
  gev: {
    parameters: { location: "the location", scale: "the scale, above 0", shape: "Hosking's k: below 0 for the heavy upper tail, 0 for Gumbel, above 0 for a bounded one" },
    problem: (p) => above("scale", p.scale),
    density: (x, p) => {
      if (Math.abs(p.shape) < 1e-9) return DISTRIBUTIONS.gumbel.density(x, p);
      const t = 1 - (p.shape * (x - p.location)) / p.scale;
      return t > 0 ? (t ** (1 / p.shape - 1) * Math.exp(-(t ** (1 / p.shape)))) / p.scale : 0;
    },
    cumulative: (x, p) => {
      if (Math.abs(p.shape) < 1e-9) return DISTRIBUTIONS.gumbel.cumulative(x, p);
      const t = 1 - (p.shape * (x - p.location)) / p.scale;
      // Beyond the bound: below it for a heavy tail, above it for a bounded one.
      return t > 0 ? Math.exp(-(t ** (1 / p.shape))) : p.shape < 0 ? 0 : 1;
    },
    quantile: (q, p) => (Math.abs(p.shape) < 1e-9 ? DISTRIBUTIONS.gumbel.quantile(q, p) : p.location + (p.scale * (1 - (-Math.log(q)) ** p.shape)) / p.shape),
  },
  pearson3: {
    parameters: { mean: "the mean", sd: "the standard deviation, above 0", skew: "the skew coefficient; 0 is the normal distribution" },
    problem: (p) => above("sd", p.sd),
    density: (x, p) => pearson3((x - p.mean) / p.sd, p.skew).density / p.sd,
    cumulative: (x, p) => pearson3((x - p.mean) / p.sd, p.skew).cumulative,
    quantile: (q, p) => p.mean + p.sd * pearson3Quantile(q, p.skew),
  },
  // Pearson III on log10 x, as hydromcp:frequency.analysis fits it.
  logpearson3: {
    parameters: { mean_log10: "the mean of log10 x", sd_log10: "the standard deviation of log10 x, above 0", skew_log10: "the skew coefficient of log10 x" },
    problem: (p) => above("sd_log10", p.sd_log10),
    density: (x, p) => (x > 0 ? pearson3((Math.log10(x) - p.mean_log10) / p.sd_log10, p.skew_log10).density / (p.sd_log10 * x * Math.LN10) : 0),
    cumulative: (x, p) => (x > 0 ? pearson3((Math.log10(x) - p.mean_log10) / p.sd_log10, p.skew_log10).cumulative : 0),
    quantile: (q, p) => 10 ** (p.mean_log10 + p.sd_log10 * pearson3Quantile(q, p.skew_log10)),
  },
  bernoulli: {
    parameters: { p: "the probability of 1" },
    discrete: true,
    problem: (p) => probability("p", p.p),
    density: (x, p) => (x === 1 ? p.p : x === 0 ? 1 - p.p : 0),
    cumulative: (x, p) => (x < 0 ? 0 : x < 1 ? 1 - p.p : 1),
    quantile: (q, p) => (q <= 1 - p.p ? 0 : 1),
  },
  binomial: {
    parameters: { n: "the number of trials, a whole number", p: "the probability of success in one trial" },
    discrete: true,
    // Any n is the caller's (until 2026-10-15 at most 1,000,000).
    problem: (p) => first(Number.isInteger(p.n) && p.n >= 1 ? null : "n must be a whole number of 1 or more", probability("p", p.p)),
    density: (x, p) => {
      if (!Number.isInteger(x) || x < 0 || x > p.n) return 0;
      if (p.p === 0 || p.p === 1) return x === p.n * p.p ? 1 : 0;
      return Math.exp(lnGamma(p.n + 1) - lnGamma(x + 1) - lnGamma(p.n - x + 1) + x * Math.log(p.p) + (p.n - x) * Math.log(1 - p.p));
    },
    cumulative: (x, p) => {
      const k = Math.floor(x);
      if (k < 0) return 0;
      if (k >= p.n) return 1;
      return incompleteBeta(1 - p.p, p.n - k, k + 1);
    },
    quantile: (q, p) => search(q, 0, p.n, (k) => DISTRIBUTIONS.binomial.cumulative(k, p)),
  },
  // The trial on which the first success comes: 1, 2, 3, ...
  geometric: {
    parameters: { p: "the probability of success in one trial, above 0" },
    discrete: true,
    problem: (p) => (p.p > 0 && p.p <= 1 ? null : "p must be above 0 and at most 1"),
    density: (x, p) => (Number.isInteger(x) && x >= 1 ? (1 - p.p) ** (x - 1) * p.p : 0),
    cumulative: (x, p) => (x < 1 ? 0 : 1 - (1 - p.p) ** Math.floor(x)),
    quantile: (q, p) => (p.p === 1 ? 1 : Math.max(1, Math.ceil(Math.log(1 - q) / Math.log(1 - p.p) - 1e-12))),
  },
  poisson: {
    parameters: { rate: "the mean number of events, above 0" },
    discrete: true,
    // Any rate is the caller's (until 2026-10-15 at most 1,000,000).
    problem: (p) => above("rate", p.rate),
    density: (x, p) => (Number.isInteger(x) && x >= 0 ? Math.exp(x * Math.log(p.rate) - p.rate - lnGamma(x + 1)) : 0),
    cumulative: (x, p) => (x < 0 ? 0 : 1 - gammaP(Math.floor(x) + 1, p.rate)),
    quantile: (q, p) => (q >= 1 ? Infinity : search(q, 0, Math.ceil(p.rate + 40 * Math.sqrt(p.rate) + 60), (k) => DISTRIBUTIONS.poisson.cumulative(k, p))),
  },
};

/** The distribution a caller named and its parameters as numbers, or an error that says what is wrong.
 *  A parameter that is not in `parameters` is taken from `beside`, the params it sits in, where
 *  callers also write them; not one of `taken`, a name that means something else there. */
export function distributionOf(
  name: unknown,
  parameters: unknown,
  beside: Record<string, unknown> = {},
  taken: Record<string, string> = {}
): { distribution: Distribution; p: P } {
  const distribution = typeof name === "string" ? DISTRIBUTIONS[name] : undefined;
  if (!distribution) throw new Error(`distribution must be one of ${Object.keys(DISTRIBUTIONS).join(", ")}.`);
  const names = Object.keys(distribution.parameters);
  const nested = parameters;
  if (nested !== undefined && (nested === null || typeof nested !== "object" || Array.isArray(nested))) throw new Error(`parameters must be an object: ${names.join(", ")}.`);
  const p: P = {};
  for (const key of names) {
    const inside = (nested as Record<string, unknown> | undefined)?.[key];
    if (inside === undefined && key in taken) throw new Error(`${name} needs ${key} inside parameters: beside it, ${key} is ${taken[key]}.`);
    const given = inside ?? beside[key];
    const v = Number(given);
    if (given === undefined || given === null || !Number.isFinite(v)) {
      throw new Error(`${name} needs the parameters ${names.join(", ")}; ${key} is missing or not a number.`);
    }
    p[key] = v;
  }
  const problem = distribution.problem(p);
  if (problem) throw new Error(`${name}: ${problem}.`);
  return { distribution, p };
}

/** What each distribution is called and takes, for a description. */
export const DISTRIBUTION_LIST = Object.entries(DISTRIBUTIONS)
  .map(([name, d]) => `${name} {${Object.keys(d.parameters).join(", ")}}`)
  .join("; ");
