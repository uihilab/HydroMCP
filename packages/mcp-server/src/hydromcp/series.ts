// hydromcp:series.resample and series.join: a series brought to a longer step, and several
// joined end to end. What a daily model needs of hourly forcing fetched a year a call: the hours
// made days, and the years made one record (the run on real basins).
//
// Both take stored series by handle, or [time, value] pairs, and give a stored series that says
// what it came from. Nothing is converted: a sum is of the values as they are given.

import { deriveMeta, type HandleDescriptor } from "@hydromcp/workspace-store";
import { outcome } from "../gateway/outcome.ts";
import type { FnField, GatewayResult, InvokeContext } from "../gateway/types.ts";
import type { Call } from "../hydrolang-fixes/index.ts";
import { readSeries } from "../hydrolang-fixes/numerics.ts";
import { UNKNOWN_UNITS } from "../lib/describe.ts";
import type { OwnFunction } from "./functions.ts";
import { duration, iso, timeOf } from "./noahmp.ts";
import { HOWS, resample, resampleCalendar, usualStep, type How } from "./series-tools.ts";

const f = (name: string, type: string, description: string, o: { default?: string; units?: string } = {}): FnField => ({
  name,
  type,
  required: o.default === undefined,
  ...(o.default !== undefined ? { default: o.default } : {}),
  ...(o.units ? { units: o.units } : {}),
  description,
});
const given = (v: unknown): boolean => v !== undefined && v !== null && v !== "";

/** One series as times in milliseconds, in order, and values, null where missing. */
function timed(fail: (m: string) => Error, what: string, data: unknown): { times: number[]; values: (number | null)[] } {
  const r = readSeries(data);
  if (r.form === "values" || !r.times || !r.values) throw fail(`${what} must be a series with times: a stored timeseries named by handle, or [time, value] pairs`);
  const times = r.times.map(timeOf);
  const bad = times.findIndex((t) => !Number.isFinite(t));
  if (bad >= 0) throw fail(`${what} has a time that is not one (${JSON.stringify(r.times[bad])})`);
  const back = times.findIndex((t, i) => i > 0 && t <= times[i - 1]);
  if (back >= 0) throw fail(`${what} is not in time order: ${iso(times[back - 1])} is followed by ${iso(times[back])}`);
  const values = r.values.map((v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v)));
  return { times, values };
}

/** A step: ISO 8601 (PT1H, P1D, P3D, P1M, P1Y) or seconds. Months and years are the calendar's. */
function stepOf(fail: (m: string) => Error, v: unknown): { ms: number } | { unit: "month" | "year" } {
  if (typeof v === "number" && v > 0) return { ms: v * 1000 };
  const text = String(v ?? "").trim().toUpperCase();
  if (text === "P1M") return { unit: "month" };
  if (text === "P1Y") return { unit: "year" };
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(text);
  if (m && text !== "P" && text !== "PT" && (m[1] || m[2] || m[3] || m[4])) {
    const ms = (((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 60 + Number(m[4] ?? 0)) * 1000;
    if (ms > 0) return { ms };
  }
  throw fail(`params.step must be a step such as 'PT1H', 'P1D', 'P1M' or 'P1Y', or seconds (got ${JSON.stringify(v)})`);
}

async function runResample({ params = {}, data }: Call, context: InvokeContext): Promise<GatewayResult> {
  const fail = (m: string) => new Error(`series.resample: ${m}`);
  if (!given(params.step)) throw fail("params.step is required: the step to bring the series to, such as 'P1D'");
  const to = stepOf(fail, params.step);
  const how = (given(params.how) ? String(params.how) : "mean") as How;
  if (!HOWS.includes(how)) throw fail(`params.how must be one of ${HOWS.join(", ")} (got ${JSON.stringify(params.how)})`);
  const stamp = given(params.stamp) ? String(params.stamp) : "start";
  if (stamp !== "start" && stamp !== "end") throw fail(`params.stamp must be 'start' or 'end' (got ${JSON.stringify(params.stamp)})`);
  const s = timed(fail, "data", data);
  if (s.times.length < 2) throw fail(`data has ${s.times.length} value(s): a step needs two or more`);
  const from = usualStep(s.times)!;
  // A value stamped at the end of the time it covers counts in the step that time began in.
  const shift = stamp === "end" ? from : 0;
  const off = s.times.findIndex((t) => (t - s.times[0]) % from !== 0);
  if (off >= 0) throw fail(`data is mostly ${duration(from / 1000)} apart, and ${iso(s.times[off])} is not on that step from ${iso(s.times[0])}: put it on one step first (hydrolang:analyze.stats.gapfiller)`);
  // On one grid, a missing time a missing value.
  const grid: (number | null)[] = new Array((s.times[s.times.length - 1] - s.times[0]) / from + 1).fill(null);
  s.times.forEach((t, i) => (grid[(t - s.times[0]) / from] = s.values[i]));
  const first = s.times[0] - shift;
  let r;
  if ("unit" in to) r = resampleCalendar(first, from, grid, to.unit, how);
  else {
    if (to.ms <= from || to.ms % from !== 0) throw fail(`params.step, ${duration(to.ms / 1000)}, must be a whole number of the series' step, ${duration(from / 1000)}, and longer`);
    // Steps of a day or more start at midnight UTC; shorter ones at whole multiples from it.
    r = resample(first, from, grid, to.ms, how, 0);
  }
  const step = "unit" in to ? (to.unit === "month" ? "P1M" : "P1Y") : duration(to.ms / 1000);
  const pairs = r.times.map((t, i): [string, number | null] => [iso(t), r.values[i]]);
  const parent = context.handles.data as HandleDescriptor | undefined;
  const temporal = { start: pairs[0][0], end: pairs[pairs.length - 1][0], step };
  const method = `${how} of ${duration(from / 1000)} values to ${step} (hydromcp:series.resample)`;
  const note =
    `${pairs.length} value(s), each the ${how} of the ${duration(from / 1000)} values ${stamp === "end" ? "covering" : "from its time to the next"} ${step === "P1M" ? "month" : step === "P1Y" ? "year" : step}, stamped at its start, ${pairs[0][0]} to ${pairs[pairs.length - 1][0]}.` +
    (r.incomplete ? ` ${r.incomplete} step(s) short of a value they should hold are missing: a partial total is not the step's.` : "") +
    (how === "sum" ? " A sum of the values as they are: of depths a total, of a rate not one." : "");
  return outcome(pairs, {
    meta: parent ? deriveMeta(parent, { kind: "timeseries", temporal, method, forceHandle: true, nodata: r.incomplete ? { sentinel: null, count: r.incomplete } : undefined }) : { kind: "table" },
    note,
    structured: { from: duration(from / 1000), to: step, how, stamp, incomplete: r.incomplete },
  });
}

async function runJoin({ data }: Call, context: InvokeContext): Promise<GatewayResult> {
  const fail = (m: string) => new Error(`series.join: ${m}`);
  if (!Array.isArray(data) || data.length < 2) throw fail("data must be a list of two or more series, each a stored timeseries named by handle or [time, value] pairs");
  const all = data.map((d, k) => timed(fail, `data[${k}]`, d));
  const at = new Map<number, number | null>();
  let overlap = 0;
  let differ = 0;
  all.forEach((s) =>
    s.times.forEach((t, i) => {
      if (at.has(t)) {
        overlap++;
        const was = at.get(t);
        if (was !== s.values[i] && !(was === null && s.values[i] === null)) differ++;
        // The first series to have a time keeps it.
        return;
      }
      at.set(t, s.values[i]);
    })
  );
  const times = [...at.keys()].sort((a, b) => a - b);
  const pairs = times.map((t): [string, number | null] => [iso(t), at.get(t)!]);
  const step = usualStep(times);
  const breaks: [number, number][] = [];
  if (step) for (let i = 1; i < times.length; i++) if (times[i] - times[i - 1] > step) breaks.push([times[i - 1], times[i]]);
  const longest = breaks.reduce<[number, number] | null>((a, b) => (!a || b[1] - b[0] > a[1] - a[0] ? b : a), null);
  const steps = new Set(all.map((s) => usualStep(s.times)).filter((v): v is number => v !== null));

  const parents = data.map((_, k) => context.handles[`data.${k}`] as HandleDescriptor | undefined);
  const stored = parents.filter((p): p is HandleDescriptor => !!p);
  const units = new Set(stored.map((p) => p.units ?? UNKNOWN_UNITS));
  const notes = [
    ...(overlap ? [`${overlap} time(s) were in more than one series: the first series given keeps each${differ ? `, and at ${differ} the values differed` : ""}.`] : []),
    ...(breaks.length && longest ? [`The joined series has ${breaks.length} break(s) between its times, the longest from ${iso(longest[0])} to ${iso(longest[1])}: they are left as they are.`] : []),
    ...(steps.size > 1 ? [`The series are on different steps (${[...steps].map((s) => duration(s / 1000)).join(", ")}): joined as given.`] : []),
    ...(units.size > 1 ? [`The series are in different units (${[...units].join(", ")}): joined as given, and the result's units are unknown.`] : []),
  ];
  const temporal = { start: pairs[0][0], end: pairs[pairs.length - 1][0], step: step ? duration(step / 1000) : "irregular" };
  const method = `${data.length} series joined end to end (hydromcp:series.join)`;
  const meta =
    stored.length === data.length
      ? deriveMeta(stored, { kind: "timeseries", temporal, method, forceHandle: true, ...(units.size > 1 ? { units: UNKNOWN_UNITS } : {}), ...(new Set(stored.map((p) => p.standard_name)).size > 1 ? { standard_name: "unknown:joined" } : {}) })
      : { kind: "table" as const };
  return outcome(pairs, {
    meta,
    note: `${pairs.length} value(s) from ${data.length} series, ${pairs[0][0]} to ${pairs[pairs.length - 1][0]}.${notes.length ? ` ${notes.join(" ")}` : ""}`,
    structured: { series: data.length, overlap, differ, breaks: breaks.length },
  });
}

export const SERIES_RESAMPLE: OwnFunction = {
  name: "series.resample",
  topic: "Statistics & Frequency",
  summary: "Brings a series to a longer step: hourly to daily, daily to monthly or yearly, by the sum, mean, minimum or maximum of the values in each step.",
  inputs: [
    {
      name: "params",
      role: "config",
      type: "Object",
      required: true,
      fields: [
        f("step", "string", "The step to bring the series to: 'PT3H', 'P1D', 'P7D', or 'P1M' and 'P1Y' for calendar months and years (UTC), or seconds. A whole number of the series' own step."),
        f("how", "string", "'sum' (a total, as of rain), 'mean', 'min' or 'max'.", { default: "'mean'" }),
        f("stamp", "string", "What a value's time is in the series given: 'start' of the time it covers, or its 'end' (as AORC's hours are). The result's are the start of each step.", { default: "'start'" }),
      ],
    },
    { name: "data", role: "data", type: "Array", required: true, description: "A series with times on one step: a stored timeseries named by handle, or [time, value] pairs." },
  ],
  output: {
    kind: "[time, value][] | stored series",
    description: "A stored series at the new step, each value stamped at its step's start, saying what it came from and how.",
  },
  limits:
    "Steps of a day or more start at midnight UTC. A step short of any value it should hold, a missing value or a missing time, is missing: a day of 23 hours has no total. Nothing is converted: a sum of a rate is not a total.",
  example: { params: { step: "P1D", how: "sum" }, data: [["2024-06-01T00:00:00Z", 0.2], ["2024-06-01T12:00:00Z", 1.4], ["2024-06-02T00:00:00Z", 0], ["2024-06-02T12:00:00Z", 3.1]] },
  run: runResample,
};

export const SERIES_JOIN: OwnFunction = {
  name: "series.join",
  topic: "Statistics & Frequency",
  summary: "Joins series end to end into one: years of a record fetched a year at a time, or two records of the same thing over different periods.",
  inputs: [
    { name: "data", role: "data", type: "Array", required: true, description: "Two or more series, in order of preference where they share a time: each a stored timeseries named by handle, or [time, value] pairs." },
  ],
  output: {
    kind: "[time, value][] | stored series",
    description: "A stored series of every time in any of them, in time order, saying what it came from.",
  },
  limits: "Where two series have a time, the first given keeps it, and the reply counts them. Breaks between the series are left as they are. Series of other steps or units are joined as given and said.",
  example: { data: [[["2024-06-01", 1.2], ["2024-06-02", 0.4]], [["2024-06-03", 2.5], ["2024-06-04", 0]]] },
  run: runJoin,
};
