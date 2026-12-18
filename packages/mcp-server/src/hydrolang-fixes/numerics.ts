// Numerical helpers for our replacements of HydroLang functions (./stats.ts, ./hydro.ts).

/** A series as HydroLang's functions are given it: plain values, two arrays [times, values],
 *  or [time, value] pairs. `times` is null for plain values, `values` for times alone. */
export function readSeries(data: unknown): { times: any[] | null; values: any[] | null; form: "values" | "pairs" | "columns" | "times" } {
  if (!Array.isArray(data) || data.length === 0) return { times: null, values: [], form: "values" };
  // Records of a time and a value, read as the pairs they are: {time, value}, {date, value}, ...
  const record = (d: unknown) => d !== null && typeof d === "object" && !Array.isArray(d);
  if (record(data[0]) && data.every(record)) {
    const keys = Object.keys(data[0] as object);
    const tk = ["time", "t", "date", "datetime", "dateTime", "timestamp"].find((k) => keys.includes(k));
    const vk = ["value", "v", "val", "y"].find((k) => keys.includes(k));
    if (tk && vk && data.every((d) => tk in d && vk in d)) {
      return { times: data.map((d) => (d as Record<string, unknown>)[tk]), values: data.map((d) => (d as Record<string, unknown>)[vk]), form: "pairs" };
    }
  }
  if (!Array.isArray(data[0])) return { times: null, values: data.slice(), form: "values" };
  const pairs = data.every((d) => Array.isArray(d) && d.length === 2);
  // Two rows of two are either two pairs or two columns: a pair starts with a time, as text.
  const twoColumns = data.length === 2 && Array.isArray(data[1]) && data[0].length === data[1].length;
  if (pairs && (!twoColumns || (typeof data[0][0] === "string" && typeof data[1][0] === "string"))) {
    return { times: data.map((d) => d[0]), values: data.map((d) => d[1]), form: "pairs" };
  }
  if (data.length === 1) return { times: data[0].slice(), values: null, form: "times" };
  return { times: data[0].slice(), values: data[1].slice(), form: "columns" };
}

/** Numbers out of a list, dropping what is not one. */
export const numbers = (xs: unknown): number[] => (Array.isArray(xs) ? xs : [xs]).map(Number).filter((v) => Number.isFinite(v));

/** Solves A x = b by Gaussian elimination with partial pivoting. */
export function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let pivot = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[pivot][c])) pivot = r;
    if (Math.abs(M[pivot][c]) < 1e-12) throw new Error("The system is singular: a regressor is constant or repeats another.");
    [M[c], M[pivot]] = [M[pivot], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let sum = M[r][n];
    for (let k = r + 1; k < n; k++) sum -= M[r][k] * x[k];
    x[r] = sum / M[r][r];
  }
  return x;
}

/** Ordinary least squares with an intercept. X is one row of regressors per observation. */
export function ols(X: number[][], y: number[]): { coefficients: number[]; rss: number; r2: number } {
  const n = y.length;
  if (X.length !== n) throw new Error("X and y must have the same number of observations.");
  const rows = X.map((row) => [1, ...row]);
  const k = rows[0].length;
  if (n < k) throw new Error("There are fewer observations than coefficients.");
  const XtX = Array.from({ length: k }, () => new Array(k).fill(0));
  const Xty = new Array(k).fill(0);
  for (let i = 0; i < n; i++) {
    for (let a = 0; a < k; a++) {
      Xty[a] += rows[i][a] * y[i];
      for (let b = 0; b < k; b++) XtX[a][b] += rows[i][a] * rows[i][b];
    }
  }
  const coefficients = solve(XtX, Xty);
  const mean = y.reduce((s, v) => s + v, 0) / n;
  let rss = 0;
  let tss = 0;
  for (let i = 0; i < n; i++) {
    const fitted = rows[i].reduce((s, v, a) => s + v * coefficients[a], 0);
    rss += (y[i] - fitted) ** 2;
    tss += (y[i] - mean) ** 2;
  }
  return { coefficients, rss, r2: tss > 0 ? 1 - rss / tss : 0 };
}

/** Solves a tridiagonal system (Thomas algorithm): lower[i] x[i-1] + diag[i] x[i] + upper[i] x[i+1] = rhs[i]. */
export function tridiagonal(lower: number[], diag: number[], upper: number[], rhs: number[]): number[] {
  const n = rhs.length;
  const c = new Array(n).fill(0);
  const d = new Array(n).fill(0);
  c[0] = upper[0] / diag[0];
  d[0] = rhs[0] / diag[0];
  for (let i = 1; i < n; i++) {
    const m = diag[i] - lower[i] * c[i - 1];
    c[i] = upper[i] / m;
    d[i] = (rhs[i] - lower[i] * d[i - 1]) / m;
  }
  const x = new Array(n).fill(0);
  x[n - 1] = d[n - 1];
  for (let i = n - 2; i >= 0; i--) x[i] = d[i] - c[i] * x[i + 1];
  return x;
}

/** Kolmogorov's Q(lambda) = 2 Σ (-1)^(j-1) exp(-2 j² lambda²): the two-sided p-value. */
export function kolmogorovQ(lambda: number): number {
  if (lambda < 0.2) return 1;
  let sum = 0;
  let sign = 1;
  let previous = 0;
  for (let j = 1; j <= 100; j++) {
    const term = sign * 2 * Math.exp(-2 * j * j * lambda * lambda);
    sum += term;
    if (Math.abs(term) <= 0.001 * previous || Math.abs(term) <= 1e-10 * sum) return Math.min(1, Math.max(0, sum));
    sign = -sign;
    previous = Math.abs(term);
  }
  return 1;
}

/** ln Γ(x) for x > 0 (Lanczos). */
export function logGamma(x: number): number {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j++) ser += c[j] / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

/** Regularized lower incomplete gamma P(a, x): a series below a + 1, a continued fraction above. */
export function gammaP(a: number, x: number): number {
  if (!(x > 0)) return 0;
  const front = Math.exp(-x + a * Math.log(x) - logGamma(a));
  if (x < a + 1) {
    let sum = 1 / a;
    let term = sum;
    for (let n = 1; n <= 500; n++) {
      term *= x / (a + n);
      sum += term;
      if (Math.abs(term) < Math.abs(sum) * 1e-14) break;
    }
    return sum * front;
  }
  const tiny = 1e-300;
  let b = x + 1 - a;
  let c = 1 / tiny;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= 500; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < tiny) d = tiny;
    c = b + an / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < 1e-14) break;
  }
  return 1 - front * h;
}

/** Regularized incomplete beta I_x(a, b), by Lentz's continued fraction. */
export function incompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  const fraction = (x: number, a: number, b: number): number => {
    const tiny = 1e-300;
    let c = 1;
    let d = 1 - ((a + b) * x) / (a + 1);
    if (Math.abs(d) < tiny) d = tiny;
    d = 1 / d;
    let h = d;
    for (let m = 1; m <= 300; m++) {
      const m2 = 2 * m;
      let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
      d = 1 + aa * d;
      if (Math.abs(d) < tiny) d = tiny;
      c = 1 + aa / c;
      if (Math.abs(c) < tiny) c = tiny;
      d = 1 / d;
      h *= d * c;
      aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
      d = 1 + aa * d;
      if (Math.abs(d) < tiny) d = tiny;
      c = 1 + aa / c;
      if (Math.abs(c) < tiny) c = tiny;
      d = 1 / d;
      const delta = d * c;
      h *= delta;
      if (Math.abs(delta - 1) < 1e-13) break;
    }
    return h;
  };
  return x < (a + 1) / (a + b + 2) ? (front * fraction(x, a, b)) / a : 1 - (front * fraction(1 - x, b, a)) / b;
}

/** Standard normal cumulative probability. */
export const normalCdf = (z: number): number => 0.5 + (z >= 0 ? 0.5 : -0.5) * gammaP(0.5, (z * z) / 2);

/** Two-sided p of Student's t on df degrees of freedom. */
export const tTwoSided = (t: number, df: number): number => incompleteBeta(df / (df + t * t), df / 2, 0.5);

/** The probability that an F variate on (d1, d2) degrees of freedom exceeds f. */
export const fUpper = (f: number, d1: number, d2: number): number => (f > 0 ? incompleteBeta(d2 / (d2 + d1 * f), d2 / 2, d1 / 2) : 1);

/** The chi-square distribution function on k degrees of freedom. */
export const chiSquareCdf = (x: number, k: number): number => gammaP(k / 2, x / 2);

/** In-place radix-2 fast Fourier transform. The length must be a power of two. */
export function fft(re: number[], im: number[]): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const angle = (-2 * Math.PI) / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < size / 2; k++) {
        const cos = Math.cos(angle * k);
        const sin = Math.sin(angle * k);
        const a = start + k;
        const b = a + size / 2;
        const tr = re[b] * cos - im[b] * sin;
        const ti = re[b] * sin + im[b] * cos;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

/** Discrete convolution: out[n] = Σ a[m] b[n - m], of length a.length + b.length - 1. */
export function convolve(a: number[], b: number[]): number[] {
  const out = new Array(Math.max(0, a.length + b.length - 1)).fill(0);
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) out[i + j] += a[i] * b[j];
  return out;
}

/** Day of the year, 1 to 366, of a date read in UTC, so it does not move with the server's time zone. */
export function dayOfYear(date: string | number | Date): number {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) throw new Error(`The date '${String(date)}' could not be read.`);
  return Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86400000);
}

/** Sun geometry of FAO-56 (Allen et al. 1998, eq. 21 to 25 and 34) for a latitude in degrees and a day of year. */
function sun(latitude: number, day: number): { dr: number; delta: number; phi: number; ws: number } {
  const phi = (latitude * Math.PI) / 180;
  const dr = 1 + 0.033 * Math.cos(((2 * Math.PI) / 365) * day);
  const delta = 0.409 * Math.sin(((2 * Math.PI) / 365) * day - 1.39);
  const ws = Math.acos(Math.min(1, Math.max(-1, -Math.tan(phi) * Math.tan(delta))));
  return { dr, delta, phi, ws };
}

/** Extraterrestrial radiation, MJ/m²/day (FAO-56 eq. 21). */
export function extraterrestrialRadiation(latitude: number, day: number): number {
  const { dr, delta, phi, ws } = sun(latitude, day);
  return ((24 * 60) / Math.PI) * 0.082 * dr * (ws * Math.sin(phi) * Math.sin(delta) + Math.cos(phi) * Math.cos(delta) * Math.sin(ws));
}

/** Daylight hours (FAO-56 eq. 34). */
export const daylightHours = (latitude: number, day: number): number => (24 / Math.PI) * sun(latitude, day).ws;

/** The day of the year in the middle of each month, January first. */
export const MID_MONTH_DAY = [15, 46, 74, 105, 135, 166, 196, 227, 258, 288, 319, 349];

/** Saturation vapour pressure, kPa, at a temperature in °C (FAO-56 eq. 11). */
export const saturationVapourPressure = (t: number): number => 0.6108 * Math.exp((17.27 * t) / (t + 237.3));

/** Slope of the saturation vapour pressure curve, kPa/°C (FAO-56 eq. 13). */
export const vapourPressureSlope = (t: number): number => (4098 * saturationVapourPressure(t)) / (t + 237.3) ** 2;

/** Gumbel frequency factor for a return period, by the method of moments (Chow 1951). */
export const gumbelFactor = (T: number): number => -(Math.sqrt(6) / Math.PI) * (0.5772156649 + Math.log(Math.log(T / (T - 1))));
