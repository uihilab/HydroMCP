// Time-axis helpers: ISO-8601 duration arithmetic and record completeness.
//
// Artifacts record their timestep as an ISO-8601 duration ("P1D", "PT15M",
// "P1Y"). Tools need to compare two timesteps before aligning series, and to
// say how complete a record is over its own range. Both were previously done by
// counting array entries, which cannot distinguish a full year from a fortnight.

import type { CoverageMeta, TemporalMeta } from "@hydromcp/workspace-store";

const S_PER = { S: 1, M: 60, H: 3600, D: 86400, W: 604800 } as const;
/** Nominal lengths, for comparing and counting only — not calendar arithmetic. */
const S_PER_MONTH = 2629746; // 365.2425 / 12 days
const S_PER_YEAR = 31556952; // 365.2425 days

/**
 * Seconds in an ISO-8601 duration, or null if it isn't one.
 * Months and years use their nominal mean length, so this is for comparing and
 * counting steps, not for adding a month to a date.
 */
export function stepSeconds(iso: string | undefined): number | null {
  if (!iso) return null;
  const m = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
    iso.trim().toUpperCase()
  );
  if (!m || m.slice(1).every((g) => g === undefined)) return null;
  const n = (g: string | undefined) => (g === undefined ? 0 : Number(g));
  return (
    n(m[1]) * S_PER_YEAR +
    n(m[2]) * S_PER_MONTH +
    n(m[3]) * S_PER.W +
    n(m[4]) * S_PER.D +
    n(m[5]) * S_PER.H +
    n(m[6]) * S_PER.M +
    n(m[7]) * S_PER.S
  );
}

/** True when two timesteps are the same to within `tolerance` (default 1%). */
export function sameStep(a: string | undefined, b: string | undefined, tolerance = 0.01): boolean | null {
  const sa = stepSeconds(a);
  const sb = stepSeconds(b);
  if (sa === null || sb === null || sa === 0 || sb === 0) return null;
  return Math.abs(sa - sb) / Math.max(sa, sb) <= tolerance;
}

/** How many points a timestep implies over [start, end] inclusive. */
export function expectedPoints(start: string, end: string, step: string): number | null {
  const s = Date.parse(start);
  const e = Date.parse(end);
  const sec = stepSeconds(step);
  if (!Number.isFinite(s) || !Number.isFinite(e) || sec === null || sec <= 0) return null;
  return Math.floor((e - s) / 1000 / sec) + 1;
}

/** Completeness of a series over its own temporal range. */
export function coverageOf(
  temporal: TemporalMeta | undefined,
  presentCount: number,
  byPeriod?: Record<string, number>
): CoverageMeta | undefined {
  if (!temporal) return undefined;
  const expected = expectedPoints(temporal.start, temporal.end, temporal.step);
  if (expected === null || expected <= 0) return undefined;
  return {
    expected,
    present: presentCount,
    fraction: Number((presentCount / expected).toFixed(4)),
    ...(byPeriod ? { byPeriod } : {}),
  };
}

/**
 * Calendar year, or USGS water year (Oct 1 - Sep 30), of a timestamp.
 *
 * The year and month are read from the string as written, because that is the
 * local calendar date the observation belongs to. Converting to UTC first moved
 * every NWIS instantaneous reading after about 19:00 local on September 30 into
 * the following water year — a flood peaking that evening was filed under the
 * wrong year, which changes the annual maximum series a frequency fit is built on.
 *
 * Falls back to UTC parsing only for formats without a leading YYYY-MM.
 */
export function yearOf(iso: string, waterYear: boolean): number | null {
  const s = String(iso).trim();

  // A bare year label, as produced by an annual reduction. No month to place it in.
  const bare = /^(\d{4})$/.exec(s);
  if (bare) return Number(bare[1]);

  const ym = /^(\d{4})-(\d{2})/.exec(s);
  if (ym) {
    const y = Number(ym[1]);
    const month = Number(ym[2]); // 1-12
    if (!waterYear) return y;
    return month >= 10 ? y + 1 : y;
  }

  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getUTCFullYear();
  if (!waterYear) return y;
  return d.getUTCMonth() >= 9 ? y + 1 : y;
}

/** Days in a calendar year, or in a water year ending Sep 30 of `year`. */
export function daysInYear(year: number, waterYear: boolean): number {
  const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  if (!waterYear) return isLeap(year) ? 366 : 365;
  // Oct 1 (year-1) through Sep 30 (year): the Feb inside it belongs to `year`.
  return isLeap(year) ? 366 : 365;
}

/** Canonical steps, tried in order when inferring one from timestamps. */
const CANONICAL_STEPS: [string, number][] = [
  ["PT1M", 60],
  ["PT5M", 300],
  ["PT15M", 900],
  ["PT30M", 1800],
  ["PT1H", 3600],
  ["PT3H", 10800],
  ["PT6H", 21600],
  ["PT12H", 43200],
  ["P1D", 86400],
  ["P7D", 604800],
  ["P1M", S_PER_MONTH],
  ["P1Y", S_PER_YEAR],
];

/**
 * Infer a timestep from the timestamps themselves, as an ISO-8601 duration.
 *
 * The generic retriever knows a source's response layout but not its sampling
 * interval, so it recorded an empty step and nothing downstream could align or
 * reduce the series. The median spacing is used rather than the mean so a single
 * gap doesn't move the answer. Returns null when fewer than three timestamps
 * parse as dates (POWER climatology, whose axis is month-of-year, not dates).
 */
export function inferStep(points: readonly (readonly [string, unknown])[]): string | null {
  const times: number[] = [];
  for (const p of points) {
    const label = String(p[0]);
    // Require a 4-digit year up front. Date.parse accepts bare "01".."12" as
    // calendar years, which turned POWER's month-of-year climatology axis into a
    // plausible-looking annual step instead of "this has no date axis".
    if (!/^\d{4}(\D|$)/.test(label)) continue;
    const t = Date.parse(label);
    if (Number.isFinite(t)) times.push(t);
    if (times.length > 500) break; // a head sample settles it
  }
  if (times.length < 3) return null;
  times.sort((a, b) => a - b);

  const diffs: number[] = [];
  for (let i = 1; i < times.length; i++) {
    const d = (times[i] - times[i - 1]) / 1000;
    if (d > 0) diffs.push(d);
  }
  if (diffs.length === 0) return null;
  diffs.sort((a, b) => a - b);
  const median = diffs[Math.floor(diffs.length / 2)];

  for (const [iso, sec] of CANONICAL_STEPS) {
    if (Math.abs(median - sec) / sec <= 0.05) return iso;
  }
  return `PT${Math.round(median)}S`;
}
