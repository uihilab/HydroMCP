// When a datatype's data is: the span of its record or forecast, written as
// fixed ISO dates or as offsets from today ("-P5D" about five days ago, "+P16D" sixteen
// days ahead, "now"), because forecasts and rolling archives move. One notation for the
// definitions, find_datasource's `period` input, and the check retrieve_data makes
// on a request's dates before sending it.

import type { DatatypeDef, ParamDef } from "../sources/types.ts";

const DAY = 86_400_000;

/** A datatype's span. `start` omitted: no network-wide bound worth stating. */
export interface Period {
  start?: string;
  end: string;
  /** The most time one request may cover (ISO-8601 duration), when the vendor caps it. */
  maxSpan?: string;
}

/** An interval in epoch ms; either side may be open. */
export interface Window {
  start: number | null;
  end: number | null;
}

const REL = /^([+-])P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?)?$/i;

/** An ISO-8601 duration in ms (months 30 days, years 365), or null. */
export function durationMs(iso: string): number | null {
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(iso.trim());
  if (!m || m.slice(1).every((x) => x === undefined)) return null;
  const [y, mo, w, d, h, mi, s] = m.slice(1).map((x) => Number(x ?? 0));
  return ((((y * 365 + mo * 30 + w * 7 + d) * 24 + h) * 60 + mi) * 60 + s) * 1000;
}

/** Whether a bound moves with today ("now", "-P5D"). */
export const isRelative = (bound: string): boolean => bound === "now" || REL.test(bound);

/** A bound as epoch ms: "now", an offset from now, or an ISO date/year/month. `endOf`
 *  takes the last instant of a date-only value (an end date includes its whole day). */
export function boundMs(bound: string, now = Date.now(), endOf = false): number | null {
  const b = bound.trim();
  if (b === "now") return now;
  const rel = REL.exec(b);
  if (rel) {
    const ms = durationMs(`P${b.slice(2)}`);
    return ms === null ? null : rel[1] === "-" ? now - ms : now + ms;
  }
  return dateMs(b, endOf);
}

/** An ISO or compact date (YYYY, YYYY-MM, YYYY-MM-DD, YYYYMMDD[HH[MM[SS]]], datetimes) as
 *  epoch ms, or null. */
export function dateMs(text: string, endOf = false): number | null {
  const t = text.trim().replace(/UTC$/i, "Z");
  // A calendar date that doesn't exist (month 13, 30 February) is no date, not a rollover.
  const ymd = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(t);
  if (ymd && /^\d{4}(-\d{2}-\d{2}|\d{4})/.test(t) && !realDate(+ymd[1], +ymd[2], +ymd[3])) return null;
  let m = /^(\d{4})$/.exec(t);
  if (m) return endOf ? Date.UTC(+m[1] + 1, 0, 1) - 1 : Date.UTC(+m[1], 0, 1);
  m = /^(\d{4})-(\d{2})$/.exec(t);
  if (m) return endOf ? Date.UTC(+m[1], +m[2], 1) - 1 : Date.UTC(+m[1], +m[2] - 1, 1);
  m = /^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?$/.exec(t);
  if (m) {
    const [y, mo, d, h, mi, s] = m.slice(1).map((x) => (x === undefined ? undefined : Number(x)));
    if (mo! < 1 || mo! > 12 || d! < 1 || d! > 31) return null;
    if (h === undefined) return Date.UTC(y!, mo! - 1, d!) + (endOf ? DAY - 1 : 0);
    return Date.UTC(y!, mo! - 1, d!, h, mi ?? 0, s ?? 0);
  }
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]) + (endOf ? DAY - 1 : 0);
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}(:\d{2}){0,2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i.test(t)) {
    const ms = Date.parse(/Z|[+-]\d{2}:?\d{2}$/i.test(t) ? t.replace(" ", "T") : `${t.replace(" ", "T")}Z`);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

/** Whether year-month-day is a date on the calendar. */
export function realDate(y: number, mo: number, d: number): boolean {
  if (mo < 1 || mo > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/** The first date-like token in a value that isn't a real calendar date ("2024-13-01",
 *  "2024-02-30", "20240230"), with why; null when there's none. */
export function impossibleDate(value: unknown): string | null {
  for (const v of Array.isArray(value) ? value : [value]) {
    for (const tok of String(v).match(/\b\d{4}-\d{2}-\d{2}\b|\b\d{8}\b/g) ?? []) {
      const [y, mo, d] = tok.includes("-") ? tok.split("-").map(Number) : [+tok.slice(0, 4), +tok.slice(4, 6), +tok.slice(6, 8)];
      // Eight digits that aren't a plausible date (a site number) are left alone.
      if (!tok.includes("-") && (y < 1700 || y > 2200)) continue;
      if (mo < 1 || mo > 12) return `${tok} has no month ${mo}`;
      if (!realDate(y, mo, d)) return `${tok}: ${new Date(Date.UTC(y, mo - 1, 1)).toLocaleString("en-US", { month: "long", timeZone: "UTC" })} ${y} has ${new Date(Date.UTC(y, mo, 0)).getUTCDate()} days`;
    }
  }
  return null;
}

/** A span as the tools show it: "1940-01-01 → ~5 days ago", "now → 16 days ahead". */
export function formatPeriod(p: Period): string {
  return `${p.start ? formatBound(p.start) : "(varies)"} → ${formatBound(p.end)}${p.maxSpan ? `; at most ${formatDuration(p.maxSpan)} per request` : ""}`;
}

export function formatBound(bound: string): string {
  if (bound === "now") return "now";
  const rel = REL.exec(bound);
  if (!rel) return bound;
  const text = formatDuration(`P${bound.slice(2)}`);
  return rel[1] === "-" ? `~${text} ago` : `${text} ahead`;
}

/** "P3M" → "3 months", "P1Y6M" → "1 year 6 months". */
export function formatDuration(iso: string): string {
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/i.exec(iso);
  if (!m) return iso;
  const units = ["year", "month", "week", "day", "hour", "minute"];
  const parts = m.slice(1).flatMap((x, i) => (x && Number(x) ? [`${Number(x)} ${units[i]}${Number(x) === 1 ? "" : "s"}`] : []));
  return parts.join(" ") || iso;
}

/** A period as an interval in ms (open start when not stated). */
export function periodWindow(p: Period, now = Date.now()): Window {
  return { start: p.start ? boundMs(p.start, now) : null, end: boundMs(p.end, now, true) };
}

/**
 * What find_datasource's `period` input asks for: an ISO date, month or year ("2020" is the
 * whole year), or an interval "start/end" whose sides are dates, "now", offsets ("-P30D",
 * "+P7D") or ".." (open). Null when it can't be read.
 */
export function parseWanted(text: string, now = Date.now()): Window | null {
  const t = text.trim();
  const sides = t.includes("/") ? t.split("/") : [t, t];
  if (sides.length !== 2) return null;
  const side = (s: string, endOf: boolean) => (s.trim() === ".." || s.trim() === "" ? null : boundMs(s, now, endOf));
  const start = side(sides[0], false);
  const end = side(sides[1], true);
  const unreadable = (s: string, v: number | null) => v === null && s.trim() !== ".." && s.trim() !== "";
  if (unreadable(sides[0], start) || unreadable(sides[1], end)) return null;
  if (start !== null && end !== null && start > end) return null;
  return { start, end };
}

/** Tolerance at each end of a span (periodSlack). */
export interface Slack {
  start: number;
  end: number;
}

/**
 * How a period relates to an asked window: covers it, overlaps part of it, or misses it.
 * Touching only within the tolerance counts as a miss unless the ask is short (a day or two
 * near a moving edge): "data to now" doesn't answer "the next 3 days".
 */
export function relation(p: Window, want: Window, slack: number | Slack = 0): "covers" | "part" | "miss" {
  const sl = typeof slack === "number" ? { start: slack, end: slack } : slack;
  const ps = p.start ?? -Infinity;
  const pe = p.end ?? Infinity;
  const ws = want.start ?? -Infinity;
  const we = want.end ?? Infinity;
  if (we < ps - sl.start || ws > pe + sl.end) return "miss";
  const realOverlap = Math.min(pe, we) - Math.max(ps, ws) > 0;
  if (!realOverlap && we - ws > 2 * DAY) return "miss";
  return ws >= ps - sl.start && we <= pe + sl.end ? "covers" : "part";
}

// --- A request's own dates -------------------------------------------------------------------

type TimeRole = NonNullable<ParamDef["time"]>;

/** Param names that carry a request's time, by role. A definition can override with
 *  ParamDef.time (or `time: "none"` for a name here that isn't a date). */
const ROLES: Record<string, TimeRole> = Object.fromEntries([
  ...["startDT", "startdate", "startDate", "start_date", "start", "starttime", "start_time", "dateFrom", "fechaIniStr",
    "activityStartDateLower", "startDateLo", "from_date", "date_debut", "startDt"].map((n) => [n, "start"]),
  ...["endDT", "enddate", "endDate", "end_date", "end", "endtime", "end_time", "dateTo", "fechaFinStr",
    "activityStartDateUpper", "startDateHi", "to_date", "date_fin", "endDt"].map((n) => [n, "end"]),
  ...["time", "datetime", "date", "fecha", "observation_date", "year", "timeRange"].map((n) => [n, "instant"]),
  ["period", "duration"],
]) as Record<string, TimeRole>;

export function timeRole(p: ParamDef): TimeRole | null {
  if (p.time) return p.time === "none" ? null : p.time;
  return ROLES[p.name] ?? null;
}

/** Every date in a value, in order: ISO dates/datetimes, compact YYYYMMDD[hhmmss], years. */
function datesIn(value: unknown): { ms: number; text: string }[] {
  const texts = (Array.isArray(value) ? value : [value]).map((v) => String(v));
  const out: { ms: number; text: string }[] = [];
  for (const t of texts) {
    const tokens = t.match(/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}(?::\d{2}){0,2}(?:\.\d+)?(?:Z|UTC|[+-]\d{2}:?\d{2})?)?|\b\d{8}(?:\d{2}){0,3}\b|\b\d{4}-\d{2}\b|\b(?:1[89]|20)\d{2}\b/gi) ?? [];
    for (const tok of tokens) {
      const ms = dateMs(tok);
      if (ms !== null) out.push({ ms, text: tok });
    }
  }
  return out;
}

/** The window a request's params ask for, or null when its dates can't be read. A side the
 *  request leaves out stays open (vendors default it differently); a `period` duration
 *  (P7D) is the last that long. */
export function requestedWindow(dt: DatatypeDef, params: Record<string, unknown>, now = Date.now()): Window | null {
  let start: number | null = null;
  let end: number | null = null;
  let seen = false;
  for (const p of dt.params) {
    const role = timeRole(p);
    const v = params[p.name];
    if (!role || v === undefined || v === null || v === "") continue;
    if (role === "duration") {
      const ms = durationMs(String(v));
      if (ms === null) continue;
      start = now - ms;
      end = now;
      seen = true;
      continue;
    }
    const found = datesIn(v);
    if (!found.length) continue;
    seen = true;
    const lo = Math.min(...found.map((f) => f.ms));
    // The last instant of the latest date given: a date-only end includes its whole day.
    const last = found.reduce((a, b) => (b.ms >= a.ms ? b : a));
    const hi = dateMs(last.text, true) ?? last.ms;
    if (role === "start") start = start === null ? lo : Math.min(start, lo);
    else if (role === "end") end = end === null ? hi : Math.max(end, hi);
    else {
      start = start === null ? lo : Math.min(start, lo);
      end = end === null ? hi : Math.max(end, hi);
    }
  }
  return seen ? { start, end } : null;
}

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Tolerance at each end of a span. A fixed date is exact. A moving one ("~5 days ago",
 *  "16 days ahead") is approximate by the vendor's lag or run timing: a day, or half its
 *  offset, but never more than 3 days (a "~550 days ago" start isn't uncertain by months). */
export function periodSlack(p: Period): Slack {
  const one = (b: string | undefined): number => {
    if (!b || !isRelative(b)) return 0;
    const off = b === "now" ? 0 : durationMs(`P${b.slice(2)}`) ?? 0;
    return Math.min(3 * DAY, Math.max(DAY, 0.5 * off));
  };
  return { start: one(p.start), end: one(p.end) };
}

export type PeriodCheck =
  | { kind: "ok" }
  | { kind: "outside"; message: string }
  | { kind: "partial"; note: string }
  | { kind: "too-long"; message: string };

/**
 * A request's dates against its datatype's period, before anything is sent: entirely
 * outside it is refused, longer than the per-request cap is refused with how to split it,
 * partly outside goes ahead with a note saying what can come back.
 */
export function checkPeriod(source: string, dt: DatatypeDef, params: Record<string, unknown>, now = Date.now()): PeriodCheck {
  const p = dt.period;
  if (!p) return { kind: "ok" };
  const want = requestedWindow(dt, params, now);
  if (!want) return { kind: "ok" };
  const have = periodWindow(p, now);
  const slack = periodSlack(p);
  const asked = `${want.start !== null ? iso(want.start) : "…"} to ${want.end !== null ? iso(want.end) : "…"}`;
  const span = formatPeriod({ ...p, maxSpan: undefined });
  const rel = relation(have, want, slack);
  if (rel === "miss") {
    return {
      kind: "outside",
      message:
        `${source} ${dt.datatype} has data for ${span}; the request asks for ${asked}, entirely outside it. ` +
        `Pick dates inside that span, or find_datasource(variable, period="${asked.replace(" to ", "/")}") for a source that covers them.`,
    };
  }
  const cap = p.maxSpan ? durationMs(p.maxSpan) : null;
  if (cap && want.start !== null && want.end !== null && want.end - want.start > cap + DAY) {
    const parts = Math.ceil((want.end - want.start) / cap);
    return {
      kind: "too-long",
      message:
        `${source} ${dt.datatype} takes at most ${formatDuration(p.maxSpan!)} per request; ${asked} needs ${parts} requests. ` +
        `Split it, e.g. first ${iso(want.start)} to ${iso(Math.min(want.end, want.start + cap - DAY))}.`,
    };
  }
  // Partly outside: only a side the request gives can stick out (an open side is the vendor's default).
  const early = have.start !== null && want.start !== null && want.start < have.start - slack.start;
  const late = have.end !== null && want.end !== null && want.end > have.end + slack.end;
  if (early || late) {
    const from = early ? iso(have.start!) : want.start !== null ? iso(want.start) : "…";
    const to = late ? (isRelative(p.end) ? formatBound(p.end) : iso(have.end!)) : want.end !== null ? iso(want.end) : "…";
    return { kind: "partial", note: `The request asked for ${asked}, but ${source} ${dt.datatype} covers ${span}, so at most ${from} to ${to} can come back.` };
  }
  return { kind: "ok" };
}
