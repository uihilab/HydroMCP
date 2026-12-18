// Series brought to a longer step: hourly forcing to days, say. Shared by hydromcp:nn.train's
// args.aggregate (./nn.ts) and the gateway's series.resample (./series.ts).
//
// A bin runs from its start to the next one's, [start, start + step), and is labelled by its
// start, as a daily value dated at midnight is the day that begins then. A value counts in the
// bin its time falls in. A bin short of any value it should hold, a missing one or a missing
// time, is missing: a day's total of 23 hours is not the day's.

export const HOWS = ["sum", "mean", "min", "max"] as const;
export type How = (typeof HOWS)[number];

export interface Resampled {
  /** The bins' starts, in milliseconds, one step apart. */
  times: number[];
  values: (number | null)[];
  /** Bins left missing for a value short. */
  incomplete: number;
}

/**
 * `values` one `fromStepMs` apart from `firstMs` (null where missing) brought to `toStepMs`, a
 * whole multiple of it, with bins whose starts are `originMs` plus a whole number of steps.
 */
export function resample(firstMs: number, fromStepMs: number, values: (number | null)[], toStepMs: number, how: How, originMs: number): Resampled {
  const per = toStepMs / fromStepMs;
  const binOf = (t: number) => Math.floor((t - originMs) / toStepMs);
  const lastMs = firstMs + (values.length - 1) * fromStepMs;
  const firstBin = binOf(firstMs);
  const bins = binOf(lastMs) - firstBin + 1;
  const sums = new Array<number>(bins).fill(0);
  const counts = new Array<number>(bins).fill(0);
  const lows = new Array<number>(bins).fill(Infinity);
  const highs = new Array<number>(bins).fill(-Infinity);
  values.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) return;
    const b = binOf(firstMs + i * fromStepMs) - firstBin;
    sums[b] += v;
    counts[b]++;
    if (v < lows[b]) lows[b] = v;
    if (v > highs[b]) highs[b] = v;
  });
  let incomplete = 0;
  const out = sums.map((sum, b) => {
    if (counts[b] < per) {
      incomplete++;
      return null;
    }
    return how === "sum" ? sum : how === "mean" ? sum / per : how === "min" ? lows[b] : highs[b];
  });
  return { times: Array.from({ length: bins }, (_, b) => originMs + (firstBin + b) * toStepMs), values: out, incomplete };
}

/** The usual step of a series: the most common gap between its times, in milliseconds. */
export function usualStep(times: number[]): number | null {
  const gaps = new Map<number, number>();
  for (let i = 1; i < times.length; i++) {
    const d = times[i] - times[i - 1];
    if (d > 0) gaps.set(d, (gaps.get(d) ?? 0) + 1);
  }
  let best: number | null = null;
  let most = 0;
  for (const [d, n] of gaps) if (n > most || (n === most && best !== null && d < best)) [best, most] = [d, n];
  return best;
}

/** The same, to calendar months or years (UTC): a bin from the first of a month, or of a year,
 *  to the next, labelled by its first day; a bin short of a value it should hold is missing. */
export function resampleCalendar(firstMs: number, fromStepMs: number, values: (number | null)[], unit: "month" | "year", how: How): Resampled {
  const startOf = (t: number) => {
    const d = new Date(t);
    return unit === "year" ? Date.UTC(d.getUTCFullYear(), 0, 1) : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  };
  const next = (t: number) => {
    const d = new Date(t);
    return unit === "year" ? Date.UTC(d.getUTCFullYear() + 1, 0, 1) : Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  };
  const bins = new Map<number, { sum: number; n: number; low: number; high: number }>();
  values.forEach((v, i) => {
    const b = startOf(firstMs + i * fromStepMs);
    const cur = bins.get(b) ?? { sum: 0, n: 0, low: Infinity, high: -Infinity };
    if (v !== null && Number.isFinite(v)) {
      cur.sum += v;
      cur.n++;
      if (v < cur.low) cur.low = v;
      if (v > cur.high) cur.high = v;
    }
    bins.set(b, cur);
  });
  const times: number[] = [];
  const out: (number | null)[] = [];
  let incomplete = 0;
  const lastMs = firstMs + (values.length - 1) * fromStepMs;
  for (let b = startOf(firstMs); b <= lastMs; b = next(b)) {
    const cur = bins.get(b);
    const per = Math.round((next(b) - b) / fromStepMs);
    times.push(b);
    if (!cur || cur.n < per) {
      incomplete++;
      out.push(null);
      continue;
    }
    out.push(how === "sum" ? cur.sum : how === "mean" ? cur.sum / per : how === "min" ? cur.low : cur.high);
  }
  return { times, values: out, incomplete };
}
