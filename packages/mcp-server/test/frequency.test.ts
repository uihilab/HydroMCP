// Flood-frequency fits: the special functions, the Pearson III frequency
// factors against the published table (Bulletin 17B Appendix 3 / Chow et al.
// Table 12.3.1), and each distribution's fit against its defining identities.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fit, gammaP, gammaPInv, lMoments, lnGamma, moments, normalInv, pearson3K, unfit } from "../src/lib/frequency.ts";

const near = (a: number, b: number, tol: number, what: string) =>
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`);

test("normalInv matches the standard normal table", () => {
  near(normalInv(0.5), 0, 1e-9, "median");
  near(normalInv(0.99), 2.326348, 1e-6, "0.99");
  near(normalInv(0.001), -3.090232, 1e-6, "0.001");
});

test("lnGamma and the incomplete gamma round-trip", () => {
  near(lnGamma(5), Math.log(24), 1e-10, "ln 4!");
  near(lnGamma(0.5), Math.log(Math.sqrt(Math.PI)), 1e-10, "ln Γ(1/2)");
  for (const a of [0.3, 1, 2.5, 16, 90]) {
    for (const p of [0.01, 0.5, 0.99, 0.998]) {
      near(gammaP(a, gammaPInv(p, a)), p, 1e-9, `P(${a}, P⁻¹(${p}))`);
    }
  }
});

test("Pearson III frequency factors match the published table", () => {
  // [skew, return period, K]
  const table: [number, number, number][] = [
    [0, 100, 2.326],
    [0.1, 100, 2.4],
    [0.5, 100, 2.686],
    [1.0, 100, 3.022],
    [1.0, 2, -0.164],
    [2.0, 100, 3.605],
    [3.0, 100, 4.051],
    [-1.0, 100, 1.588],
    [-2.0, 100, 0.99],
    [-0.5, 10, 1.216],
  ];
  for (const [G, T, K] of table) near(pearson3K(1 - 1 / T, G), K, 0.0015, `K(G=${G}, T=${T})`);
});

test("sample moments use the n-1 and Bulletin 17 skew forms", () => {
  const m = moments([1, 2, 3, 4, 10]);
  near(m.mean, 4, 1e-12, "mean");
  near(m.sd, Math.sqrt(50 / 4), 1e-12, "sd");
  // n Σd³ / ((n-1)(n-2) s³) with Σd³ = -27-8-1+0+216 = 180
  near(m.skew, (5 * 180) / (4 * 3 * Math.sqrt(12.5) ** 3), 1e-12, "skew");
});

const peaks = [120, 180, 150, 300, 220, 260, 190, 210, 175, 240, 410, 165];

test("gumbel: T=100 is the mean plus K=3.137 standard deviations", () => {
  const f = fit("gumbel", peaks);
  const { mean, sd } = moments(peaks);
  near(f.quantile(0.99), mean + 3.1367 * sd, 0.05, "x100");
});

test("logpearson3 with zero log-skew equals lognormal", () => {
  const sym = [-0.3, -0.2, -0.1, 0, 0.1, 0.2, 0.3, -0.25, 0.25, -0.05, 0.05].map((d) => 10 ** (2 + d));
  near(moments(sym.map(Math.log10)).skew, 0, 1e-9, "log skew");
  for (const F of [0.5, 0.9, 0.99]) {
    near(fit("logpearson3", sym).quantile(F), fit("lognormal", sym).quantile(F), 1e-6, `F=${F}`);
  }
});

test("gev: the fit reproduces the sample L-moments", () => {
  const f = fit("gev", peaks);
  const { l1, l2, t3 } = lMoments(peaks);
  const { location: xi, scale: a, shape: k } = f.params;
  const g = Math.exp(lnGamma(1 + k));
  near(xi + (a * (1 - g)) / k, l1, 1e-9, "λ1");
  near((a * (1 - 2 ** -k) * g) / k, l2, 1e-9, "λ2");
  // Hosking's shape approximation is good to about 1e-3 in L-skew.
  near((2 * (1 - 3 ** -k)) / (1 - 2 ** -k) - 3, t3, 1e-3, "τ3");
});

test("every fit gives quantiles that rise with return period", () => {
  for (const d of ["gumbel", "lognormal", "logpearson3", "gev"] as const) {
    const f = fit(d, peaks);
    const qs = [0.5, 0.8, 0.9, 0.96, 0.98, 0.99].map((F) => f.quantile(F));
    for (let i = 1; i < qs.length; i++) assert.ok(qs[i] > qs[i - 1], `${d} rises at ${i}`);
  }
});

test("unfit explains short records, zero peaks and flat series", () => {
  assert.match(unfit("gev", peaks.slice(0, 8)) ?? "", /at least 10.*gumbel or lognormal/);
  assert.equal(unfit("gumbel", peaks.slice(0, 8)), null);
  assert.match(unfit("logpearson3", [...peaks, 0]) ?? "", /1 of the annual maxima are zero/);
  assert.equal(unfit("gev", [...peaks, 0]), null);
  assert.match(unfit("gumbel", [5, 5, 5, 5, 5]) ?? "", /equal/);
});
