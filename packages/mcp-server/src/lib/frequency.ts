// Flood-frequency fits for a series of annual maxima. HydroLang ships
// distribution PDFs but no quantile fits, so they are composed here:
//   gumbel       EV1 by method of moments
//   lognormal    two-parameter, by moments of ln(x)
//   logpearson3  Pearson III on log10(x) with the station skew (Bulletin 17B
//                style moments; no regional skew, low-outlier test or EMA)
//   gev          generalized extreme value by L-moments (Hosking 1990); its
//                method-of-moments fit is unstable at the skews floods have
// Moments use the sample (n-1) forms; HydroLang's stddev divides by n.

export const DISTRIBUTIONS = ["gumbel", "lognormal", "logpearson3", "gev"] as const;
export type Distribution = (typeof DISTRIBUTIONS)[number];

/** Fewest annual maxima each fit accepts: skew needs a longer record. */
export const MIN_YEARS: Record<Distribution, number> = { gumbel: 5, lognormal: 5, logpearson3: 10, gev: 10 };

export const METHOD: Record<Distribution, string> = {
  gumbel: "method of moments",
  lognormal: "moments of ln(x)",
  logpearson3: "moments of log10(x), station skew",
  gev: "L-moments",
};

const EULER = 0.5772156649;

export interface Fit {
  distribution: Distribution;
  method: string;
  n: number;
  params: Record<string, number>;
  /** Quantile at non-exceedance probability F. */
  quantile(F: number): number;
}

export interface Moments {
  mean: number;
  sd: number;
  skew: number;
}

/** Sample mean, standard deviation (n-1) and skew coefficient (Bulletin 17). */
export function moments(xs: number[]): Moments {
  const n = xs.length;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  let m2 = 0;
  let m3 = 0;
  for (const x of xs) {
    const d = x - mean;
    m2 += d * d;
    m3 += d * d * d;
  }
  const sd = Math.sqrt(m2 / (n - 1));
  const skew = n > 2 && sd > 0 ? (n * m3) / ((n - 1) * (n - 2) * sd ** 3) : 0;
  return { mean, sd, skew };
}

/** Why a series can't take this fit, or null when it can. */
export function unfit(dist: Distribution, xs: number[]): string | null {
  if (xs.length < MIN_YEARS[dist]) {
    const alt = dist === "gumbel" || dist === "lognormal" ? "" : " Use gumbel or lognormal for a shorter record.";
    return `${dist} needs at least ${MIN_YEARS[dist]} annual maxima; got ${xs.length}.${alt}`;
  }
  if ((dist === "lognormal" || dist === "logpearson3") && xs.some((x) => x <= 0)) {
    const zeros = xs.filter((x) => x <= 0).length;
    return (
      `${dist} takes logs, and ${zeros} of the annual maxima are zero or negative (a stream that ` +
      `goes dry). Use gumbel or gev, or drop those years and say so.`
    );
  }
  if (moments(xs).sd === 0) return "All annual maxima are equal, so no distribution can be fit.";
  return null;
}

export function fit(dist: Distribution, xs: number[]): Fit {
  const n = xs.length;
  const base = { distribution: dist, method: METHOD[dist], n };
  switch (dist) {
    case "gumbel": {
      const { mean, sd } = moments(xs);
      const beta = (sd * Math.sqrt(6)) / Math.PI;
      const mu = mean - EULER * beta;
      return {
        ...base,
        params: { mean, sd, location: mu, scale: beta },
        quantile: (F) => mu - beta * Math.log(-Math.log(F)),
      };
    }
    case "lognormal": {
      const { mean, sd } = moments(xs.map(Math.log));
      return {
        ...base,
        params: { mean_ln: mean, sd_ln: sd },
        quantile: (F) => Math.exp(mean + normalInv(F) * sd),
      };
    }
    case "logpearson3": {
      const { mean, sd, skew } = moments(xs.map(Math.log10));
      return {
        ...base,
        params: { mean_log10: mean, sd_log10: sd, skew_log10: skew },
        quantile: (F) => 10 ** (mean + pearson3K(F, skew) * sd),
      };
    }
    case "gev": {
      const { l1, l2, t3 } = lMoments(xs);
      const k = gevShape(t3);
      if (Math.abs(k) < 1e-6) {
        const alpha = l2 / Math.LN2;
        const xi = l1 - EULER * alpha;
        return {
          ...base,
          params: { location: xi, scale: alpha, shape: 0, l_skew: t3 },
          quantile: (F) => xi - alpha * Math.log(-Math.log(F)),
        };
      }
      const g = Math.exp(lnGamma(1 + k));
      const alpha = (l2 * k) / ((1 - 2 ** -k) * g);
      const xi = l1 - (alpha * (1 - g)) / k;
      return {
        ...base,
        params: { location: xi, scale: alpha, shape: k, l_skew: t3 },
        quantile: (F) => xi + (alpha * (1 - (-Math.log(F)) ** k)) / k,
      };
    }
  }
}

/** GEV shape k (Hosking's sign: k < 0 is the heavy upper tail) whose L-skewness is t3, i.e.
 *  the root of t3 = 2(1 - 3^-k)/(1 - 2^-k) - 3. Hosking's (1990) quadratic approximation
 *  alone is off by up to ~1e-3 in k (0.15% at T=500 on the Bulletin 17B example), so it
 *  only seeds Newton's method; the result agrees with R's lmom::pelgev. */
export function gevShape(t3: number): number {
  const c = 2 / (3 + t3) - Math.LN2 / Math.log(3);
  let k = 7.859 * c + 2.9554 * c * c;
  // expm1 keeps the ratio finite and accurate as k -> 0 (where it tends to ln3 / ln2).
  const t3Of = (x: number) => (Math.abs(x) < 1e-9 ? 2 * Math.log(3) / Math.LN2 - 3 : (2 * Math.expm1(-x * Math.log(3))) / Math.expm1(-x * Math.LN2) - 3);
  for (let i = 0; i < 25; i++) {
    const h = 1e-6;
    const slope = (t3Of(k + h) - t3Of(k - h)) / (2 * h);
    const step = (t3Of(k) - t3) / slope;
    k -= step;
    if (Math.abs(step) < 1e-12) break;
  }
  return k;
}

/** First three sample L-moments and the L-skewness, from probability-weighted moments. */
export function lMoments(xs: number[]): { l1: number; l2: number; t3: number } {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  for (let j = 0; j < n; j++) {
    b0 += s[j];
    b1 += (j / (n - 1)) * s[j];
    b2 += ((j * (j - 1)) / ((n - 1) * (n - 2))) * s[j];
  }
  b0 /= n;
  b1 /= n;
  b2 /= n;
  const l2 = 2 * b1 - b0;
  const l3 = 6 * b2 - 6 * b1 + b0;
  return { l1: b0, l2, t3: l3 / l2 };
}

/** Pearson III frequency factor: standardized quantile at probability F for skew G. */
export function pearson3K(F: number, G: number): number {
  const z = normalInv(F);
  if (Math.abs(G) < 1e-6) return z;
  const alpha = 4 / (G * G);
  // Wilson-Hilferty is accurate to well under 0.1% of K for small skews,
  // where the exact gamma inverse also converges slowly.
  if (alpha > 100) return (2 / G) * ((1 + (G * z) / 6 - (G * G) / 36) ** 3 - 1);
  const r = Math.sqrt(alpha);
  return G > 0 ? (gammaPInv(F, alpha) - alpha) / r : -(gammaPInv(1 - F, alpha) - alpha) / r;
}

/** Inverse standard normal CDF (Acklam; relative error below 1.2e-9). */
export function normalInv(p: number): number {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - lo) return -normalInv(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** ln Γ(x) for x > 0: shift up to x ≥ 10, then Stirling's series. */
export function lnGamma(x: number): number {
  let shift = 0;
  while (x < 10) {
    shift += Math.log(x);
    x += 1;
  }
  const r = 1 / (x * x);
  const series = (1 / x) * (1 / 12 - r * (1 / 360 - r * (1 / 1260 - r * (1 / 1680 - r / 1188))));
  return (x - 0.5) * Math.log(x) - x + 0.5 * Math.log(2 * Math.PI) + series - shift;
}

/** Regularized lower incomplete gamma P(a, x). */
export function gammaP(a: number, x: number): number {
  if (x <= 0) return 0;
  const gln = lnGamma(a);
  if (x < a + 1) {
    let ap = a;
    let del = 1 / a;
    let sum = del;
    for (let i = 0; i < 10000; i++) {
      ap += 1;
      del *= x / ap;
      sum += del;
      if (Math.abs(del) < Math.abs(sum) * 1e-15) break;
    }
    return sum * Math.exp(-x + a * Math.log(x) - gln);
  }
  // Continued fraction for Q(a, x), modified Lentz.
  const tiny = 1e-300;
  let b = x + 1 - a;
  let c = 1 / tiny;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 10000; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < tiny) d = tiny;
    c = b + an / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-15) break;
  }
  return 1 - Math.exp(-x + a * Math.log(x) - gln) * h;
}

/** x with P(a, x) = p (Numerical Recipes' invgammp: an initial guess, then Halley steps). */
export function gammaPInv(p: number, a: number): number {
  if (p <= 0) return 0;
  if (p >= 1) return Math.max(100, a + 100 * Math.sqrt(a));
  const a1 = a - 1;
  const gln = lnGamma(a);
  const lna1 = a > 1 ? Math.log(a1) : 0;
  const afac = a > 1 ? Math.exp(a1 * (lna1 - 1) - gln) : 0;
  let x: number;
  if (a > 1) {
    const pp = p < 0.5 ? p : 1 - p;
    const t = Math.sqrt(-2 * Math.log(pp));
    let z = (2.30753 + t * 0.27061) / (1 + t * (0.99229 + t * 0.04481)) - t;
    if (p < 0.5) z = -z;
    x = Math.max(1e-3, a * (1 - 1 / (9 * a) - z / (3 * Math.sqrt(a))) ** 3);
  } else {
    const t = 1 - a * (0.253 + a * 0.12);
    x = p < t ? (p / t) ** (1 / a) : 1 - Math.log(1 - (p - t) / (1 - t));
  }
  for (let j = 0; j < 100; j++) {
    if (x <= 0) return 0;
    const err = gammaP(a, x) - p;
    const t = a > 1 ? afac * Math.exp(-(x - a1) + a1 * (Math.log(x) - lna1)) : Math.exp(-x + a1 * Math.log(x) - gln);
    const u = err / t;
    const step = u / (1 - 0.5 * Math.min(1, u * ((a - 1) / x - 1)));
    x -= step;
    if (x <= 0) x = 0.5 * (x + step);
    if (Math.abs(step) < 1e-12 * x) break;
  }
  return x;
}
