// What the series functions share: putting a result back in the layout its input came in, and
// describing a series derived from a stored one.

import { deriveMeta, type HandleDescriptor, type PutMeta } from "@hydromcp/workspace-store";
import { coverageOf, stepSeconds } from "../lib/temporal.ts";
import { outcome, type Outcome } from "../gateway/outcome.ts";
import { readSeries } from "./numerics.ts";

/** New values in the layout the series was given in: plain values, [time, value] pairs, or
 *  two arrays [times, values]. */
export function relaid(series: ReturnType<typeof readSeries>, values: unknown[]): unknown {
  if (series.form === "pairs" && series.times) return series.times.map((t, i) => [t, values[i]]);
  if (series.form === "columns" && series.times) return [series.times, values];
  return values;
}

/** How to store a series made from a stored one: what it measures, its units and its time
 *  axis carry over, and its completeness is counted again. `changes` are what the function
 *  made different: its method, or units the values no longer have. Undefined when the input
 *  was not a stored series, which leaves the result to the function's declared kind. */
export function seriesMeta(parent: HandleDescriptor | undefined, values: unknown[], changes: Partial<PutMeta> = {}): Partial<PutMeta> | undefined {
  if (!parent || parent.kind !== "timeseries") return undefined;
  const present = values.filter((v) => typeof v === "number" && Number.isFinite(v)).length;
  return deriveMeta(parent, {
    kind: "timeseries",
    forceHandle: true,
    coverage: coverageOf(parent.temporal, present),
    nodata: { sentinel: null, count: values.length - present },
    ...changes,
  });
}

// ---- a series in, a series out, for the hydro functions ----

/** A series as a function is sent it: its values by position, null where one is missing, its
 *  times when it has any, the layout it came in, and the stored series it was read from. */
export interface SeriesIn {
  values: (number | null)[];
  times: unknown[] | null;
  form: "values" | "pairs" | "columns" | "times";
  parent?: HandleDescriptor;
}

export function seriesIn(data: unknown, parent?: HandleDescriptor): SeriesIn {
  const s = readSeries(data);
  const values = (s.values ?? []).map((v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v)));
  return { values, times: s.form === "values" ? null : s.times, form: s.form, parent };
}

/** The values of a series for a method that carries each step into the next, which a missing
 *  value would break. */
export function noGaps(s: SeriesIn, name: string): number[] {
  const missing = s.values.filter((v) => v === null).length;
  if (missing) {
    throw new Error(`${name}: the series has ${missing} missing value(s), and the method carries each step into the next. Fill them first (hydrolang:analyze.stats.gapremoval).`);
  }
  return s.values as number[];
}

/** A result on the times of `input` (or on `times`, when it runs longer): in the layout the
 *  input came in, and, when the input was a stored series, stored as a series derived from it
 *  with `changes` (what it measures, its units, its step, the method). */
export function seriesResult(
  input: SeriesIn,
  values: (number | null)[],
  o: { note: string; changes?: Partial<PutMeta>; times?: unknown[]; parents?: HandleDescriptor[]; structured?: Record<string, unknown> }
): Outcome | (number | null)[] {
  const times = o.times ?? input.times;
  if (!times) return values;
  const laid = input.form === "columns" ? [times, values] : times.map((t, i) => [t, values[i]]);
  const parents = o.parents ?? (input.parent ? [input.parent] : []);
  let meta: Partial<PutMeta> | undefined;
  if (parents.length && parents.every((p) => p.kind === "timeseries")) {
    const { temporal: change, ...rest } = o.changes ?? {};
    const step = change?.step ?? parents[0].temporal?.step;
    const temporal = step ? { start: String(times[0]), end: String(times[times.length - 1]), step } : undefined;
    const present = values.filter((v) => typeof v === "number" && Number.isFinite(v)).length;
    meta = deriveMeta(parents, {
      kind: "timeseries",
      forceHandle: true,
      ...(temporal ? { temporal, coverage: coverageOf(temporal, present) } : {}),
      nodata: { sentinel: null, count: values.length - present },
      ...rest,
    });
  }
  return outcome(laid, { note: o.note, meta, structured: o.structured });
}

/** `count` more times after the last of `times`, at the step of the series: its stored step
 *  when there is one (months and years by the calendar), or the spacing of its last two times. */
export function timesAfter(times: unknown[], count: number, step?: string): unknown[] {
  const last = times[times.length - 1];
  const numeric = typeof last === "number";
  const at = (t: unknown): number => (numeric ? Number(t) : parseTime(t));
  const calendar = step ? /^P(?:(\d+)Y)?(?:(\d+)M)?$/.exec(step) : null;
  const months = calendar && (calendar[1] || calendar[2]) ? Number(calendar[1] ?? 0) * 12 + Number(calendar[2] ?? 0) : 0;
  const seconds = step && !months ? stepSeconds(step) : null;
  const spacing = seconds ? seconds * 1000 : times.length > 1 ? at(last) - at(times[times.length - 2]) : NaN;
  if (!months && !(spacing > 0)) throw new Error("The series has no time step to continue it by.");
  // Written as the series writes its times: a date alone stays a date alone.
  const written = (ms: number): unknown => formatLike(ms, last);
  const out: unknown[] = [];
  for (let k = 1; k <= count; k++) {
    if (numeric) out.push(Number(last) + k * spacing);
    else if (months) {
      const d = new Date(at(last));
      d.setUTCMonth(d.getUTCMonth() + k * months);
      out.push(written(d.getTime()));
    } else out.push(written(at(last) + k * spacing));
  }
  return out;
}

/** Several series on one time axis: every time any of them has, in order, and each series'
 *  value there or null. Times are matched as instants, so "2024-06-01" and
 *  "2024-06-01T00:00:00Z" are the same time. */
export function joinOnTime(series: SeriesIn[]): { times: unknown[]; columns: (number | null)[][] } {
  const instant = (t: unknown): number => parseTime(t);
  const label = new Map<number, unknown>();
  const columns = series.map((s) => {
    const at = new Map<number, number | null>();
    (s.times ?? []).forEach((t, i) => {
      const ms = instant(t);
      if (!Number.isFinite(ms)) throw new Error(`A time could not be read: ${String(t)}.`);
      if (!label.has(ms)) label.set(ms, t);
      at.set(ms, s.values[i]);
    });
    return at;
  });
  const order = [...label.keys()].sort((a, b) => a - b);
  return { times: order.map((ms) => label.get(ms)), columns: columns.map((at) => order.map((ms) => at.get(ms) ?? null)) };
}

/** An ISO-8601 duration for a step in minutes: P1D, PT6H, PT15M. */
export function stepOfMinutes(minutes: number): string {
  if (minutes % 1440 === 0) return `P${minutes / 1440}D`;
  if (minutes % 60 === 0) return `PT${minutes / 60}H`;
  return `PT${minutes}M`;
}

// ---- times written the way the series writes them ----

const ZONE = /(Z|[+-]\d{2}:?\d{2})$/i;

/** A time as milliseconds since 1970. Text with no zone is read as UTC, so the server's own
 *  time zone never moves it; a number is taken as milliseconds. */
export function parseTime(t: unknown): number {
  if (typeof t === "number") return t;
  const s = String(t).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(`${s}T00:00:00Z`);
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) return Date.parse(`${s.replace(" ", "T")}Z`);
  return Date.parse(s);
}

/** A time written as `like` writes its times: a date alone, a time with no zone, or a time in
 *  the same zone. A number stays a number. */
export function formatLike(ms: number, like: unknown): unknown {
  if (typeof like === "number") return ms;
  const s = String(like).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(ms).toISOString().slice(0, 10);
  const seconds = /\d{2}:\d{2}:\d{2}/.test(s);
  const separator = /^\d{4}-\d{2}-\d{2} /.test(s) ? " " : "T";
  const zone = ZONE.exec(s);
  const written = (iso: string, suffix: string): string => `${iso.slice(0, 10)}${separator}${iso.slice(11, seconds ? 19 : 16)}${suffix}`;
  if (!zone) return written(new Date(ms).toISOString(), "");
  if (zone[1].toUpperCase() === "Z") return s.includes(".") ? new Date(ms).toISOString() : written(new Date(ms).toISOString(), "Z");
  const digits = zone[1].slice(1).replace(":", "");
  const offset = (zone[1][0] === "-" ? -1 : 1) * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) * 60000;
  return written(new Date(ms + offset).toISOString(), zone[1]);
}
