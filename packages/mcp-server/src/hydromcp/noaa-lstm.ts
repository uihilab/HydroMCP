// hydromcp:model.noaaLstm — NOAA's trained LSTM for streamflow (NOAA-OWP/lstm), run on a
// basin's hourly series. The model, with the class that defines its network and
// the weights NOAA trained, is in the geo service's image at a pinned commit, and the service's
// op `model.noaaLstm` runs it on PyTorch. This file is the rest: the function's description,
// the two series read and put on the same hours, what a value's unit has to be, and the flow
// worked out from the depth the model gives.
//
// It is kept apart from hydromcp:nn.train and nn.predict (./nn.ts): those train and run a
// network of the caller's on the caller's series; this runs one NOAA trained, on what NOAA
// trained it on. The call has the same three parts: `data` the forcing, `args` the basin and
// the period, `params` the settings. The forcing is not fetched here.

import { deriveMeta, type HandleDescriptor } from "@hydromcp/workspace-store";
import { outcome } from "../gateway/outcome.ts";
import type { FnField, GatewayResult, InvokeContext } from "../gateway/types.ts";
import { callContainer, containerUrl, opTimeoutMs, type OpResponse } from "../geo/remote.ts";
import type { Call } from "../hydrolang-fixes/index.ts";
import { readSeries } from "../hydrolang-fixes/numerics.ts";
import { UNKNOWN_UNITS } from "../lib/describe.ts";
import { parseUnits } from "../lib/units.ts";
import type { OwnFunction } from "./functions.ts";
import { iso, timeOf } from "./noahmp.ts";

/** The model's step: it was trained on hourly values. */
const STEP = 3600;
/**
 * The forcing: the name the function takes each series by, the model's own name for it, the
 * units the model was trained on, and the units a stored series may carry.
 *
 * `min` and `max` are the widest values weather takes in those units: a series outside them
 * is likely in another unit, and the reply says so; it is run as given. The model checks nothing of what it is given. On NOAA's own sample forcing,
 * whose temperature is in degrees Celsius and which NOAA's test runs as it is, the model gave
 * no runoff at all in 2,384 of 2,400 hours; with the same temperature in kelvin, runoff in
 * every hour.
 */
const FORCING = [
  { field: "precipitation", model: "APCP_surface", what: "the hour's precipitation as a depth", units: "mm", stored: ["mm", "mm/h"], min: 0, max: 360, from: "aorc APCP_surface" },
  { field: "temperature", model: "TMP_2maboveground", what: "air temperature", units: "K", stored: ["K"], min: 170, max: 340, from: "aorc TMP_2maboveground" },
] as const;

export const NOAA_LSTM_DEFAULTS = { device: "auto" };

/** The basins the model was trained on, by CAMELS's own values for the 516 on the list NOAA's
 *  repository ships (data/camels_basin_list_516.txt, camels_topo.txt; the model's scaler is of
 *  515 of them, the one left out, 13235000, inside every range here): a basin outside these
 *  is outside what it learned, and the reply says so. */
const TRAINED = { elevation: [13.84, 3457.46], slope: [0.82221, 255.6884], area: [4.03, 1980.08] } as const;
/** The values the basin's attributes can take at all, in the units the model takes, with room
 *  for the edge of the edge (the Dead Sea's shore is -430 m, Denali 6,190 m): outside, the number
 *  is likely in another unit, and the reply says so. */
const POSSIBLE = { elevation: [-500, 7000], slope: [0, 1000] } as const;
/** Precipitation a year below which no basin in the contiguous US falls (Death Valley has
 *  about 60 mm): a series drier than that over 90 days or more is said to look like another unit. */
const DRIEST_MM_A_YEAR = 30;
/** Below this in its wettest hour (mm), with under DRIEST_MM_A_YEAR, precipitation is taken for
 *  another unit: a rate in mm/s reaches it only in rain of 360 mm an hour. */
const WETTEST_HOUR_MM = 0.1;

const f = (name: string, type: string, description: string, o: { default?: string; units?: string; optional?: boolean } = {}): FnField => ({
  name,
  type,
  required: o.default === undefined && !o.optional,
  ...(o.default !== undefined ? { default: o.default } : {}),
  ...(o.units ? { units: o.units } : {}),
  description,
});

const fail = (message: string): Error => new Error(`model.noaaLstm: ${message}`);
const given = (v: unknown): boolean => v !== undefined && v !== null && v !== "";
const sig = (v: number, digits = 4): number => Number(v.toPrecision(digits));
function number(v: unknown, name: string): number {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw fail(`${name} must be a number (got ${JSON.stringify(v)})`);
  return n;
}

interface Series {
  start: number;
  values: (number | null)[];
}

/** One forcing series on the hours from its first time to its last: a break in it is hours with
 *  no value, which matter only where the model runs (planNoaaLstm). */
function seriesOf(field: string, data: unknown): Series {
  const r = readSeries(data);
  if (r.form === "values" || !r.times || !r.values) throw fail(`data.${field} must be a series with times: a stored timeseries named by handle, or [time, value] pairs`);
  if (r.values.length < 2) throw fail(`data.${field} has ${r.values.length} value(s); the model runs over hours of them`);
  const times = r.times.map(timeOf);
  const bad = times.findIndex((t) => !Number.isFinite(t));
  if (bad >= 0) throw fail(`data.${field} has a time that is not one (${JSON.stringify(r.times[bad])})`);
  const back = times.findIndex((t, i) => i > 0 && t <= times[i - 1]);
  if (back >= 0) throw fail(`data.${field} is not in time order: ${iso(times[back - 1])} is followed by ${iso(times[back])}`);
  const hour = STEP * 1000;
  if (!times.some((t, i) => i > 0 && t - times[i - 1] === hour)) {
    throw fail(`data.${field} is ${(times[1] - times[0]) / 1000} s apart, and the model runs by the hour: it was trained on hourly values. Bring the series to an hourly step first.`);
  }
  const off = times.findIndex((t) => (t - times[0]) % hour !== 0);
  if (off >= 0) throw fail(`data.${field} has a time off its hours: ${iso(times[off])} is not a whole number of hours from ${iso(times[0])}`);
  const values: (number | null)[] = new Array((times[times.length - 1] - times[0]) / hour + 1).fill(null);
  times.forEach((t, i) => {
    const v = r.values![i];
    values[(t - times[0]) / hour] = v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v);
  });
  return { start: times[0], values };
}

/** A stored series whose recorded units are not ones the model takes, or none it knows: run as
 *  given, and said in the reply (the user, 2026-10-14). Nothing is converted. */
function unitsMust(parent: HandleDescriptor | undefined, x: (typeof FORCING)[number], notes: string[]): void {
  if (!parent) return;
  const units = parent.units;
  if (!units || units === UNKNOWN_UNITS || !parseUnits(units)) {
    notes.push(`The stored data.${x.field} carries no units this function knows (${JSON.stringify(units ?? null)}): it was run as ${x.what} in ${x.units}.`);
    return;
  }
  if (!x.stored.some((u) => parseUnits(u) === parseUnits(units))) notes.push(`The stored data.${x.field} is in ${units}, and the model takes ${x.what} in ${x.units}: it was run as given.`);
}

/** The op's names for what the call names, so a refusal of the op's reads in the call's words. */
const renamed = (message: string): string =>
  message.replace(/series\.(precipitation|temperature)/g, "data.$1").replace(/site\./g, "args.").replace(/settings\./g, "params.").replace(/^model\.noaaLstm: /, "");

/** What a run was given: the op's params, and the words for the reply. */
export function planNoaaLstm({ params = {}, args = {}, data }: Call, context: InvokeContext) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw fail("data must hold the two forcing series: precipitation and temperature");
  const notes: string[] = [];
  const series: Record<string, Series> = {};
  for (const x of FORCING) {
    if (!given(data[x.field])) throw fail(`data.${x.field} is required: ${x.what} in ${x.units}, hourly (${x.from})`);
    unitsMust(context.handles[`data.${x.field}`], x, notes);
    series[x.field] = seriesOf(x.field, data[x.field]);
  }
  const { precipitation, temperature } = series;
  const hour = STEP * 1000;
  if ((temperature.start - precipitation.start) % hour !== 0) throw fail(`the two series must fall on the same hours: data.temperature starts ${iso(temperature.start)} and data.precipitation ${iso(precipitation.start)}`);
  let first = Math.max(precipitation.start, temperature.start);
  let last = Math.min(precipitation.start + (precipitation.values.length - 1) * hour, temperature.start + (temperature.values.length - 1) * hour);
  if (last < first) throw fail(`the two series share no hours: one ends ${iso(last)} and the other starts ${iso(first)}`);
  if (precipitation.start !== temperature.start || precipitation.values.length !== temperature.values.length) notes.push(`The two series cover different periods; the run is over the hours they share, from ${iso(first)}.`);

  // The model starts from an empty state at the first hour the series share, whatever hour is
  // asked for: the hours before `start` are run and not reported.
  let start = given(args.start) ? timeOf(args.start) : first;
  if (!Number.isFinite(start)) throw fail(`args.start is not a date and time (${JSON.stringify(args.start)})`);
  if ((start - first) % hour !== 0) {
    const on = first + Math.ceil((start - first) / hour) * hour;
    notes.push(`args.start, ${iso(start)}, falls between the series' hours: the first value is at ${iso(on)}.`);
    start = on;
  }
  // A gap before args.start: the warm-up begins after it, the model's state carried from there.
  let gapBefore: number | undefined;
  for (const x of FORCING) {
    const sr = series[x.field];
    for (let i = 0; i < sr.values.length; i++) {
      const t = sr.start + i * hour;
      if (t >= start) break;
      if (t >= first && sr.values[i] === null && (gapBefore === undefined || t > gapBefore)) gapBefore = t;
    }
  }
  if (gapBefore !== undefined) {
    first = gapBefore + hour;
    notes.push(`The series have no value at ${iso(gapBefore)}, before args.start: the model started after it, at ${iso(first)}.`);
  }
  if (given(args.end)) {
    const end = timeOf(args.end);
    if (!Number.isFinite(end)) throw fail(`args.end is not a date and time (${JSON.stringify(args.end)})`);
    if (end < last) last -= Math.ceil((last - end) / hour) * hour;
  }
  const from = Math.max(0, Math.ceil((start - first) / hour));
  const rows = (last - first) / hour + 1;
  if (from >= rows) throw fail(`no hour of the series is inside the period asked for: they run from ${iso(first)} to ${iso(last)}${given(args.start) ? `, and args.start is ${iso(start)}` : ""}`);

  const sent: Record<string, number[]> = {};
  for (const x of FORCING) {
    const s = series[x.field];
    const values = s.values.slice((first - s.start) / hour, (first - s.start) / hour + rows);
    const gap = values.findIndex((v) => v === null);
    if (gap >= 0) throw fail(`data.${x.field} has no value at ${iso(first + gap * hour)}, a missing value or a break in its hours: the model carries its state from hour to hour and cannot run across a gap. Fill it (hydrolang:analyze.stats.gapfiller for missing hours, then gapremoval) or run a period without it.`);
    // Values no weather has in the model's units: run as given, and said (the user, 2026-10-14).
    const outside = (values as number[]).filter((v) => v < x.min || v > x.max).length;
    if (outside) {
      const out = (values as number[]).findIndex((v) => v < x.min || v > x.max);
      notes.push(
        `data.${x.field} has ${outside} value(s) outside ${x.min} to ${x.max}, the first ${sig(values[out] as number, 6)} at ${iso(first + out * hour)}: the model takes ${x.what} in ${x.units}` +
          (x.field === "temperature" && (values[out] as number) < x.min ? ", and this looks like degrees Celsius or Fahrenheit" : "") +
          ". It was run as given."
      );
    }
    sent[x.field] = values as number[];
  }

  const need = (name: string, what: string): number => {
    if (!given(args[name])) throw fail(`args.${name} is required: ${what}`);
    return number(args[name], `args.${name}`);
  };
  const site = {
    elevation: need("elevation", "the mean elevation of the basin in m (CAMELS's elev_mean, or the mean of nwm static-fields HGT_M over the basin)"),
    slope: need("slope", "the mean slope of the basin in m per km (CAMELS's slope_mean)"),
  };
  const area = given(args.area) ? number(args.area, "args.area") : undefined;
  if (area !== undefined && !(area > 0)) throw fail(`args.area is ${area}, and a basin's area in km2 is above 0`);
  // A value no basin has in the model's units is likely in another; one the trained basins do
  // not reach is outside what the model learned. Either is said, and the model runs.
  const odd: string[] = [];
  const possible = (name: keyof typeof POSSIBLE, value: number, units: string) => {
    const [lo, hi] = POSSIBLE[name];
    if (value < lo || value > hi) odd.push(`args.${name}, ${value}, is outside the ${lo} to ${hi} ${units} any basin's mean is`);
  };
  possible("elevation", site.elevation, "m");
  possible("slope", site.slope, "m/km");
  if (odd.length) notes.push(`${odd.join("; ")}: is it in another unit? It was run as given.`);
  const outside: string[] = [];
  const range = (name: keyof typeof TRAINED, value: number | undefined, units: string, hint = "") => {
    if (value === undefined) return;
    const [lo, hi] = TRAINED[name];
    if (value < lo || value > hi) outside.push(`args.${name}, ${value} ${units}, is outside the ${lo} to ${hi} of the basins it was trained on${hint}`);
  };
  range("elevation", site.elevation, "m");
  range("slope", site.slope, "m/km");
  range("area", area, "km2", " (USGS's drainage areas are in square miles)");
  if (outside.length) notes.push(`${outside.join("; ")}: the model was not trained on such a basin, or the value is in another unit.`);
  // Precipitation drier than anywhere in the contiguous US: another unit (mm/s, m).
  const hours = rows - Math.max(0, Math.ceil((start - first) / hour));
  const rainOver = sent.precipitation.slice(Math.max(0, Math.ceil((start - first) / hour))).reduce((a, v) => a + v, 0);
  // A dry season is dry by its total, and still wet in its storms: a rate in mm/s (or a depth
  // in m) is small in its wettest hour too. Both, or the note fired on dry summers' true data.
  const wettest = Math.max(0, ...sent.precipitation.slice(Math.max(0, Math.ceil((start - first) / hour))));
  if (hours >= 90 * 24 && (rainOver / hours) * 8766 < DRIEST_MM_A_YEAR && wettest < WETTEST_HOUR_MM) {
    notes.push(`data.precipitation comes to ${sig((rainOver / hours) * 8766, 2)} mm a year, drier than anywhere in the contiguous US: the model takes the hour's depth in mm, and a rate in mm/s or a depth in m is far smaller.`);
  }
  const defaulted = [...(given(args.start) ? [] : ["args.start"]), ...(given(args.end) ? [] : ["args.end"]), ...(given(params.device) ? [] : ["params.device"])];
  return {
    op: { series: { start: iso(first), step: STEP, precipitation: sent.precipitation, temperature: sent.temperature }, site, settings: { device: given(params.device) ? String(params.device) : NOAA_LSTM_DEFAULTS.device } },
    first,
    from,
    area,
    notes,
    defaulted,
    parents: [context.handles["data.precipitation"], context.handles["data.temperature"]].filter((p): p is HandleDescriptor => !!p),
    deviceGiven: given(params.device),
  };
}

interface NoaaSummary {
  start: string;
  step: number;
  depth: number[];
  belowZero: number;
  model: { name: string; commit: string; inputs: string[]; target: string; trainedOn: string[]; basins: number; trainStart: string; trainEnd: string; sequence: number; center: Record<string, number>; scale: Record<string, number> };
  run: { device: string; deviceWhy: string; threads: number; torch: string; seconds: number; waited?: number };
}

async function runNoaaLstm(call: Call, context: InvokeContext): Promise<GatewayResult> {
  const plan = planNoaaLstm(call, context);
  let resp: OpResponse;
  try {
    resp = await callContainer("model.noaaLstm", plan.op, {});
  } catch (e) {
    if ((e as Error).name === "AbortError") throw fail(`the geo service at ${containerUrl()} did not answer within the ${Math.round(opTimeoutMs() / 1000)} s this server waits for it (GEO_OP_TIMEOUT_MS), and the run was ended.`);
    throw fail(`the model runs in the geo service, which is not answering at ${containerUrl()} (${(e as Error).message}). Is the container running?`);
  }
  if (resp.error) {
    // An image built before the model was added has no such op.
    if (/unknown op/.test(resp.error.message)) throw fail(`the geo service at ${containerUrl()} does not have this model: its image predates it. Rebuild it (docker compose up -d --build).`);
    throw new Error(renamed(resp.error.message));
  }
  const s = resp.summary as unknown as NoaaSummary;
  const hour = STEP * 1000;
  // NOAA's own arithmetic for the flow: a depth in mm over an hour, on an area in km2, as m3/s.
  const flow = plan.area === undefined ? undefined : plan.area / 3.6;
  const depth = s.depth.slice(plan.from);
  const pairs = depth.map((v, i): [string, number] => [iso(plan.first + (plan.from + i) * hour), flow === undefined ? v : sig(v * flow, 9)]);
  const total = depth.reduce((a, v) => a + v, 0);
  const rain = plan.op.series.precipitation.slice(plan.from).reduce((a, v) => a + v, 0);
  const m = s.model;
  // NOAA's configuration writes its dates day first.
  const day = (text: string): string => String(text).split("/").reverse().join("-");
  const basin = `${m.basins} CAMELS basins, hourly, ${day(m.trainStart)} to ${day(m.trainEnd)}, on ${m.trainedOn.join(", ").replace("aorc_hourly", "AORC forcing")}`;
  const site = plan.op.site;

  const notes = [
    ...plan.notes,
    plan.from
      ? `The model ran from an empty state at ${iso(plan.first)}, ${plan.from} hour(s) before the first value given.`
      : `The model starts from an empty state at the first hour, so the first values are of a cold start: give args.start later than the series begin to leave them out.`,
    `Its state takes months of hours to settle: on NOAA's sample forcing a cold start was still up to 30% off after 1,000 hours, and 1% after 2,000.`,
    ...(s.belowZero ? [`In ${s.belowZero} hour(s) of the run the network gave less than 0, which NOAA's code sets to 0.`] : []),
    ...(total > rain
      ? [`The runoff is more than the precipitation over the hours given: snowmelt or water stored before them can do that over weeks, and over a long period it points at a slope or elevation off CAMELS's footing, or forcing in another unit.`]
      : []),
  ];
  const note =
    `Ran NOAA's LSTM (NOAA-OWP/lstm ${m.commit.slice(0, 7)}; trained on ${basin}) for a basin of mean elevation ${site.elevation} m and mean slope ${site.slope} m/km (${sig(site.slope / 10, 3)} %, ${sig((Math.atan(site.slope / 1000) * 180) / Math.PI, 3)} degrees)` +
    `${plan.area === undefined ? "" : `, ${plan.area} km2`}: ${pairs.length} hourly value(s), ${pairs[0][0]} to ${pairs[pairs.length - 1][0]}, ` +
    (flow === undefined ? "of runoff as a depth on the basin over each hour (mm); with args.area it is a flow. " : `of flow at the outlet (m3/s), the depth the model gives over each hour times the area. `) +
    `Over those hours ${sig(total)} mm of runoff from ${sig(rain)} mm of precipitation. ` +
    notes.join(" ") +
    ` Ran on the ${s.run.device === "gpu" ? "GPU" : "CPU"}${plan.deviceGiven ? ` (${s.run.deviceWhy})` : ""} in ${sig(s.run.seconds, 3)} s${s.run.waited ? `, after waiting ${s.run.waited} s for the runs ahead of it` : ""}.` +
    (plan.defaulted.length ? ` Not given and taken by default: ${plan.defaulted.map((d) => d.replace(/^(params|args)\./, "")).join(", ")}.` : "");

  const temporal = { start: pairs[0][0], end: pairs[pairs.length - 1][0], step: "PT1H" };
  const method = `NOAA LSTM for streamflow (hydromcp:model.noaaLstm; NOAA-OWP/lstm ${m.commit.slice(0, 7)}, ${m.name})`;
  const what =
    flow === undefined
      ? { kind: "timeseries" as const, units: "mm", standard_name: "runoff", cf_standard_name: "runoff_amount", temporal, method, forceHandle: true }
      : { kind: "timeseries" as const, units: "m3/s", standard_name: "discharge", cf_standard_name: "water_volume_transport_in_river_channel", temporal, method, forceHandle: true };
  return outcome(pairs, {
    // From both series; the runoff has no missing hours of its own.
    meta: plan.parents.length ? deriveMeta(plan.parents, { ...what, nodata: undefined }) : what,
    note,
    structured: {
      model: { name: m.name, commit: m.commit, inputs: m.inputs, target: m.target, trainedOn: m.trainedOn, basins: m.basins, trainStart: m.trainStart, trainEnd: m.trainEnd, sequence: m.sequence },
      settings: { ...site, ...(plan.area === undefined ? {} : { area: plan.area }), start: temporal.start, end: temporal.end, device: plan.op.settings.device, defaulted: plan.defaulted },
      run: { ...s.run, hours: s.depth.length, warmupHours: plan.from, belowZero: s.belowZero },
      totals: { runoff_mm: sig(total), precipitation_mm: sig(rain) },
      notes,
    },
  });
}

export const NOAA_LSTM: OwnFunction = {
  name: "model.noaaLstm",
  topic: "Fluxes, Process Methods & Modeling",
  remote: true,
  summary:
    "Runs NOAA's trained LSTM for streamflow (NOAA-OWP/lstm, the Next Generation Water Resources Modeling Framework's) on a basin: from hourly precipitation and air temperature averaged over the basin, and the basin's mean elevation and slope, it gives the hourly runoff at the outlet, as a flow when the basin's area is given. It is already trained: nothing is fitted to the basin.",
  inputs: [
    {
      name: "data",
      role: "data",
      type: "Object",
      required: true,
      description:
        "The forcing: two hourly series on the same hours, each a stored timeseries named by handle or [time, value] pairs. They are not fetched here. " +
        "The model was trained on AORC forcing averaged over each basin; retrieve_data on aorc gives that for a basin's polygon, hourly (basin-average, a call a variable; point-data gives one cell's series instead). " +
        "Give about 2,000 hours (12 weeks) before the first one wanted: the model starts from an empty state, and a cold start was still up to 30% off after 1,000 hours.",
      fields: [
        f("precipitation", "Array", "The hour's precipitation as a depth over the hour, hourly (aorc APCP_surface is that; a rate in mm/s or kg m-2 s-1 is not).", { units: "mm" }),
        f("temperature", "Array", "Air temperature, hourly (aorc TMP_2maboveground).", { units: "K" }),
      ],
    },
    {
      name: "args",
      role: "config",
      type: "Object",
      required: true,
      description: "The basin and the period.",
      fields: [
        f("elevation", "number", "The mean elevation of the basin in m, not feet: CAMELS's elev_mean for a CAMELS basin, else the mean of nwm static-fields HGT_M over the basin (its bbox, then raster.zonalStats over the polygon). It moves the result less than the slope, not by nothing: in feet it took a quarter off the runoff on NOAA's sample forcing.", { units: "m" }),
        f(
          "slope",
          "number",
          "The mean slope of the basin in m per km. CAMELS's slope_mean for a CAMELS basin. CAMELS gives it from a USGS DEM without its resolution; on four CAMELS basins the slope of a 1 km DEM came within 0 to 11% of it, and of a 30 m DEM three to eight times it, which makes the model give too much flow. " +
            "A 1 km DEM in one call is nwm static-fields HGT_M over the basin's bbox; then gdal.raster.slope with unit 'percent', raster.zonalStats over the basin's polygon, and the mean times 10.",
          { units: "m/km" }
        ),
        f("area", "number", "The basin's area in km2, as CAMELS's area_gages2 is (USGS publishes drainage areas in square miles). With it the result is a flow in m3/s; without, the runoff over each hour as a depth in mm.", { units: "km2", optional: true }),
        f("start", "string", "The first hour to give a value for. The hours of the series before it are run, to bring the model's state round, and not given.", { default: "the first hour the two series share" }),
        f("end", "string", "The last hour to give a value for.", { default: "the last hour the two series share" }),
      ],
    },
    {
      name: "params",
      role: "config",
      type: "Object",
      required: false,
      fields: [f("device", "string", "'auto': the GPU when the server has one, else the CPU. 'cpu' or 'gpu' to choose.", { default: `'${NOAA_LSTM_DEFAULTS.device}'` })],
    },
  ],
  output: {
    kind: "[time, value][] | stored series",
    description:
      "A stored hourly series: the flow at the outlet in m3/s when args.area is given, else the runoff over each hour as a depth on the basin in mm. The reply's totals compare the runoff with the precipitation, its run says how many hours came before the first value, and its model names NOAA's model and what it was trained on.",
  },
  limits:
    "Needs PyTorch in the server's image. The model is NOAA's as trained, on 515 CAMELS basins of the contiguous US with hourly AORC forcing, and is nothing more than that: it is not fitted to the basin, and a basin unlike those, or forcing from another source, is outside what it learned. " +
    "Those basins' mean elevations run from 14 to 3,457 m, slopes from 0.8 to 256 m/km and areas from 4 to 1,980 km2; outside those the reply says so, as it does an elevation or slope no basin has in those units. " +
    "It takes the whole basin as one: basin-average forcing in, runoff at the outlet out, with no routing along a channel. Hourly only, with no gaps, temperature in K and precipitation as the hour's depth in mm. The model runs anything it is given (temperature in °C gives almost no runoff): values outside what those units allow, or stored in other units, are run as given and said in the reply. " +
    "It starts from an empty state, and the first months of hours are of that start. The flow is the depth times the area, NOAA's own arithmetic, and no runoff is below 0. " +
    "The basin's slope has to be on CAMELS's footing, from cells of about 1 km: on one basin the slope of a 30 m DEM, three times CAMELS's, took the daily efficiency against observed flow from 0.80 to 0.11. " +
    "It fails on dry basins: of 14 runs on basins with under 100 mm of runoff in nine months, 12 scored below zero against observed flow, some with many times the flow; where runoff was 300 mm or more the median daily efficiency was 0.65 in a year it trained on and 0.56 in a later one.",
  example: {
    data: {
      precipitation: [["2019-03-01T00:00:00Z", 0], ["2019-03-01T01:00:00Z", 1.2], ["2019-03-01T02:00:00Z", 3.4], ["2019-03-01T03:00:00Z", 0.6]],
      temperature: [["2019-03-01T00:00:00Z", 276.4], ["2019-03-01T01:00:00Z", 276.1], ["2019-03-01T02:00:00Z", 275.8], ["2019-03-01T03:00:00Z", 275.9]],
    },
    args: { elevation: 211, slope: 4.2, area: 525 },
  },
  run: runNoaaLstm,
};
