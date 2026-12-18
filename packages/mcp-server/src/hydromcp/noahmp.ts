// hydromcp:model.noahmp — Noah-MP, NCAR's land surface model, run on one column.
// The model is a compiled binary in the geo service's image, and the
// service's op `model.noahmp` writes its files, runs it and reads its output. This file is the
// rest: the function's description, the stored series read as forcing, and every setting a run
// has that the caller did not choose. The op takes all of them and has no defaults of its own,
// so they are here and nowhere else, and a reply states each one it used.
//
// The call has HydroLang's three parts: `data` the forcing, `args` the site and the run,
// `params` the model's settings. The forcing is not fetched here: it is whatever series the
// caller hands over, from retrieve_data or of their own making.

import { deriveMeta, type HandleDescriptor } from "@hydromcp/workspace-store";
import { outcome } from "../gateway/outcome.ts";
import type { FnField, GatewayResult, InvokeContext } from "../gateway/types.ts";
import { containerUrl, opTimeoutMs, type OpResponse } from "../geo/remote.ts";
import { gatewayFinisher, registerFinisher, type JobProgress } from "../jobs/finishers.ts";
import { WAIT_DEFAULT, runOrJob, waitOf } from "../jobs/start.ts";
import type { Call } from "../hydrolang-fixes/index.ts";
import { readSeries } from "../hydrolang-fixes/numerics.ts";
import { parseTime } from "../hydrolang-fixes/series.ts";
import { UNKNOWN_UNITS } from "../lib/describe.ts";
import { editDistance } from "../catalog/suggest.ts";
import { parseUnits } from "../lib/units.ts";
import type { OwnFunction } from "./functions.ts";

/** The forcing: the name the function takes each series by, HRLDAS's name for it, the units the
 *  model takes it in, and where retrieve_data has it. */
const FORCING = [
  { field: "temperature", model: "T2D", what: "air temperature", units: "K", from: "aorc TMP_2maboveground, nwm T2D" },
  { field: "specificHumidity", model: "Q2D", what: "specific humidity", units: "kg/kg", from: "aorc SPFH_2maboveground, nwm Q2D" },
  { field: "pressure", model: "PSFC", what: "surface pressure", units: "Pa", from: "aorc PRES_surface, nwm PSFC" },
  { field: "windEast", model: "U2D", what: "eastward wind", units: "m/s", from: "aorc UGRD_10maboveground, nwm U2D" },
  { field: "windNorth", model: "V2D", what: "northward wind", units: "m/s", from: "aorc VGRD_10maboveground, nwm V2D" },
  { field: "longwave", model: "LWDOWN", what: "downward longwave radiation", units: "W/m2", from: "aorc DLWRF_surface, nwm LWDOWN" },
  { field: "shortwave", model: "SWDOWN", what: "downward shortwave radiation", units: "W/m2", from: "aorc DSWRF_surface, nwm SWDOWN" },
  { field: "precipitation", model: "RAINRATE", what: "precipitation rate", units: "mm/s", from: "aorc APCP_surface, the hour's total in mm, which takes params.precipitationUnits 'mm/step'; nwm RAINRATE, a rate in mm/s" },
] as const;

/**
 * The physics options, by HRLDAS's namelist names, with the setting a run takes when the call
 * gives none and what the settings are (hrldas/run/README.namelist).
 *
 * The defaults are the National Water Model's own (its v3.1.6 namelist.hrldas) where it names
 * the option: Xinanjiang runoff and the slab glacier scheme are its choices. Its model is
 * older than this one, so the options it does not name take NCAR's example namelist's setting,
 * and its rain-snow split (4, which reads a liquid fraction from the forcing) is replaced by
 * Jordan's (1).
 */
const PHYSICS: Record<string, { default: number; settings: string }> = {
  DYNAMIC_VEG_OPTION: { default: 4, settings: "4 table leaf area with greenMax as the vegetated fraction; 3 table leaf area, fraction computed; 2 or 5 leaf area grown by the model; 8 or 9 args.lai held" },
  CANOPY_STOMATAL_RESISTANCE_OPTION: { default: 1, settings: "1 Ball-Berry; 2 Jarvis" },
  BTR_OPTION: { default: 1, settings: "soil moisture limit on transpiration: 1 Noah; 2 CLM; 3 SSiB" },
  SURFACE_RUNOFF_OPTION: { default: 7, settings: "1 TOPMODEL with groundwater; 2 TOPMODEL, equilibrium water table; 3 Schaake, free drainage; 4 BATS; 6 VIC; 7 Xinanjiang; 8 dynamic VIC" },
  SUBSURFACE_RUNOFF_OPTION: { default: 7, settings: "as SURFACE_RUNOFF_OPTION; NCAR has tested the two only at the same setting" },
  DVIC_INFILTRATION_OPTION: { default: 1, settings: "under runoff 8: 1 Philip; 2 Green-Ampt; 3 Smith-Parlange" },
  SURFACE_DRAG_OPTION: { default: 1, settings: "1 Monin-Obukhov; 2 Chen 1997" },
  FROZEN_SOIL_OPTION: { default: 1, settings: "1 linear, more permeable; 2 nonlinear, less permeable" },
  SUPERCOOLED_WATER_OPTION: { default: 1, settings: "1 no iteration; 2 Koren's iteration" },
  RADIATIVE_TRANSFER_OPTION: { default: 3, settings: "two-stream: 1 with canopy gaps; 2 over the whole cell; 3 over the vegetated fraction" },
  SNOW_COMPACTION_OPTION: { default: 2, settings: "1 Anderson 1976; 2 Abolafia-Rosenzweig 2024" },
  SNOW_ALBEDO_OPTION: { default: 1, settings: "1 BATS; 2 CLASS; 3 SNICAR" },
  SNOW_COVER_OPTION: { default: 1, settings: "1 Niu and Yang 2007; 2 Abolafia-Rosenzweig 2025" },
  PCP_PARTITION_OPTION: { default: 1, settings: "rain or snow: 1 Jordan 1991; 2 BATS; 3 below freezing; 5 wet-bulb" },
  SNOW_THERMAL_CONDUCTIVITY: { default: 1, settings: "1 Stieglitz; 2 Anderson; 3 constant; 4 Verseghy; 5 Douville" },
  TBOT_OPTION: { default: 2, settings: "1 no heat flux at the bottom; 2 deepSoilTemperature at 8 m" },
  TEMP_TIME_SCHEME_OPTION: { default: 3, settings: "1 semi-implicit; 2 fully implicit; 3 semi-implicit with snow cover" },
  GLACIER_OPTION: { default: 2, settings: "1 ice with phase change; 2 slab ice" },
  SURFACE_RESISTANCE_OPTION: { default: 4, settings: "to evaporation: 1 Sakaguchi and Zeng; 2 Sellers; 3 adjusted Sellers; 4 as 1, with its own value over snow" },
  PEDOTRANSFER_OPTION: { default: 1, settings: "1 Saxton and Rawls" },
};

/** Every other setting a run takes when the call gives none. */
export const NOAHMP_DEFAULTS = {
  landUse: "USGS",
  precipitationUnits: "mm/s",
  /** The model's step is the forcing's, or this when the forcing is coarser. */
  longestStep: 3600,
  soilLayers: [0.1, 0.3, 0.6, 1.0],
  forcingHeight: 10,
  outputs: ["SFCRNOFF", "UGDRNOFF", "ECAN", "ETRAN", "EDIR", "SNEQV", "SOIL_M"],
  spinupLoops: 0,
  /** The starting state. Soil temperature starts at deepSoilTemperature and the skin at the
   *  first air temperature. */
  soilMoisture: 0.3,
  snowWater: 0,
  snowDepth: 0,
};
/** How long a run may go from a guessed soil state before what it gives is said to rest on the
 *  guess: NCAR's HRLDAS guidance is a few months to a year of spin-up. */
const SHORT_SPINUP_DAYS = 90;
const sig = (v: number, digits = 4): number => Number(v.toPrecision(digits));
/** How far the column's water may move over the last spin-up pass before the reply says it has
 *  not settled. Equilibrium in the literature is a change of 0.01% to 0.1% from one annual
 *  cycle to the next; this flags only a column that is plainly still moving. */
const UNSETTLED = 0.01;
/** The dynamic-vegetation settings that read args.lai. */
const LAI_READ = [2, 5, 8, 9];

const f = (name: string, type: string, description: string, o: { default?: string; units?: string; requiredWhen?: string; optional?: boolean } = {}): FnField => ({
  name,
  type,
  required: o.default === undefined && !o.requiredWhen && !o.optional,
  ...(o.requiredWhen ? { requiredWhen: o.requiredWhen } : {}),
  ...(o.default !== undefined ? { default: o.default } : {}),
  ...(o.units ? { units: o.units } : {}),
  description,
});

const fail = (message: string): Error => new Error(`model.noahmp: ${message}`);
export const iso = (ms: number): string => new Date(ms).toISOString().replace(".000Z", "Z");
export const duration = (s: number): string => (s % 86400 === 0 ? `P${s / 86400}D` : s % 3600 === 0 ? `PT${s / 3600}H` : s % 60 === 0 ? `PT${s / 60}M` : `PT${s}S`);

/** A time as milliseconds. Text with no zone is UTC, as stored series write it, whether its date
 *  and time are parted by a T or a space (as CSV files and pandas write them). */
export const timeOf = (t: unknown): number => parseTime(t);

interface Series {
  field: string;
  start: number;
  step: number;
  values: (number | null)[];
}

/** One forcing series: its times checked to be evenly spaced, its values as they are. */
function seriesOf(field: string, data: unknown): Series {
  const r = readSeries(data);
  if (r.form === "values" || !r.times || !r.values) throw fail(`data.${field} must be a series with times: a stored timeseries named by handle, or [time, value] pairs`);
  if (r.values.length < 2) throw fail(`data.${field} has ${r.values.length} value(s); a run needs two or more`);
  const times = r.times.map(timeOf);
  const bad = times.findIndex((t) => !Number.isFinite(t));
  if (bad >= 0) throw fail(`data.${field} has a time that is not one (${JSON.stringify(r.times[bad])})`);
  const stepMs = times[1] - times[0];
  if (stepMs <= 0 || stepMs % 1000 !== 0) throw fail(`data.${field}: its first two times (${iso(times[0])}, ${iso(times[1])}) are not a step of whole seconds apart`);
  for (let i = 2; i < times.length; i++) {
    if (times[i] - times[i - 1] !== stepMs) {
      throw fail(`data.${field} is not evenly spaced: ${iso(times[i - 1])} is followed by ${iso(times[i])}, and its step is ${stepMs / 1000} s. The model cannot run across a gap; fill it or shorten the period.`);
    }
  }
  return { field, start: times[0], step: stepMs / 1000, values: r.values.map((v) => (v === null || v === undefined || v === "" ? null : Number(v))) };
}

/** Warns of a stored series whose recorded units are not the ones the model takes: it runs as
 *  given, not converted (the user, 2026-10-14: wrong units are warned of, not
 *  refused). Units the table does not know pass. */
function unitsWarn(parent: HandleDescriptor | undefined, wanted: string, field: string, notes: string[], hint = ""): void {
  const units = parent?.units;
  if (!units || units === UNKNOWN_UNITS || !parseUnits(units) || !parseUnits(wanted)) return;
  if (parseUnits(units) !== parseUnits(wanted)) notes.push(`The stored data.${field} is in ${units}, and the model takes it in ${wanted}: it ran as given, not converted.${hint}`);
}

const given = (v: unknown): boolean => v !== undefined && v !== null && v !== "";
function number(v: unknown, name: string): number {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw fail(`${name} must be a number (got ${JSON.stringify(v)})`);
  return n;
}

/** The op's names for what the call names, so a refusal of the op's reads in the call's words. */
const RENAMED: [RegExp, string][] = [
  ...FORCING.map((x): [RegExp, string] => [new RegExp(`forcing\\.${x.model}\\b`, "g"), `data.${x.field}`]),
  [/options\.physics\./g, "params."],
  [/options\./g, "params."],
  [/\b(site|initial|run)\./g, "args."],
  [/^model\.noahmp: /, ""],
];
const renamed = (message: string): string => RENAMED.reduce((m, [from, to]) => m.replace(from, to), message);

const PARAM_NAMES = ["timeStep", "soilLayers", "forcingHeight", "landUse", "precipitationUnits", ...Object.keys(PHYSICS)];
const ARG_NAMES = ["latitude", "longitude", "elevation", "vegetation", "soil", "deepSoilTemperature", "greenMax", "lai", "soilMoisture", "soilTemperature", "snowWater", "snowDepth", "skinTemperature", "outputs", "spinupLoops", "outputStep", "start", "end", "wait"];

/**
 * The call's params and args with each setting where it belongs. A name in another case, or in
 * the other part of the call, is read as the setting it names, and HRLDAS's older RUNOFF_OPTION
 * (in some NWM namelists) as the two runoff options it became; none of this is described. A name
 * that is no setting is said in the reply, with the one it most likely meant, and not used:
 * until 2026-10-14 it was dropped without a word, and the default ran.
 */
function placed(params: Record<string, unknown>, args: Record<string, unknown>, data: Record<string, unknown>, notes: string[]) {
  const known: [string, string][] = [...PARAM_NAMES.map((n): [string, string] => ["params", n]), ...ARG_NAMES.map((n): [string, string] => ["args", n])];
  const p: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  const nearest = (k: string): string => {
    const [best] = known
      .map(([where, n]) => ({ at: `${where}.${n}`, d: editDistance(k.toLowerCase(), n.toLowerCase()) }))
      .filter((c) => c.d <= 3)
      .sort((x, y) => x.d - y.d);
    return best ? `; did you mean ${best.at}?` : "";
  };
  for (const [where, from] of [["params", params], ["args", args]] as const) {
    for (const [k, v] of Object.entries(from ?? {})) {
      if (k.toUpperCase() === "RUNOFF_OPTION") {
        p.SURFACE_RUNOFF_OPTION ??= v;
        p.SUBSURFACE_RUNOFF_OPTION ??= v;
        continue;
      }
      const hit = known.find(([, n]) => n.toLowerCase() === k.toLowerCase());
      if (!hit) {
        notes.push(`${where}.${k} is not a setting of this function and was not read${nearest(k)}.`);
        continue;
      }
      const into = hit[0] === "params" ? p : a;
      into[hit[1]] ??= v;
    }
  }
  const fields: string[] = FORCING.map((x) => x.field);
  for (const k of Object.keys(data ?? {})) {
    if (!fields.includes(k)) notes.push(`data.${k} is not a forcing series of this function and was not read (it reads ${fields.join(", ")}).`);
  }
  return { params: p, args: a };
}

/** What a run was given and what it took by default: the op's params, and the words for the reply. */
export function planNoahmp({ params: givenParams = {}, args: givenArgs = {}, data = {} }: Call, context: InvokeContext): { op: Record<string, unknown>; settings: Record<string, unknown>; defaulted: string[]; notes: string[]; parent?: HandleDescriptor } {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw fail("data must hold the forcing series: " + FORCING.map((x) => x.field).join(", "));
  const notes: string[] = [];
  const defaulted: string[] = [];
  const { params, args } = placed(givenParams, givenArgs, data, notes);
  const pick = <T,>(from: Record<string, unknown>, where: string, name: string, fallback: T, read: (v: unknown) => T): T => {
    if (given(from[name])) return read(from[name]);
    defaulted.push(`${where}.${name}`);
    return fallback;
  };

  // ── the forcing ──
  const perStep = String(params.precipitationUnits ?? NOAHMP_DEFAULTS.precipitationUnits);
  if (perStep !== "mm/s" && perStep !== "mm/step") throw fail(`params.precipitationUnits must be 'mm/s' or 'mm/step' (got ${JSON.stringify(params.precipitationUnits)})`);
  if (!given(params.precipitationUnits)) defaulted.push("params.precipitationUnits");
  const series: Series[] = [];
  for (const x of FORCING) {
    if (!given(data[x.field])) {
      // Wind speed alone goes in windEast: the model uses the two components only as a speed.
      if (x.field === "windNorth") continue;
      throw fail(`data.${x.field} is required: ${x.what} in ${x.units} (${x.from})`);
    }
    const parent = context.handles[`data.${x.field}`];
    if (x.field === "precipitation") {
      unitsWarn(parent, perStep === "mm/s" ? "mm/s" : "mm", x.field, notes, perStep === "mm/s" ? " If it is a depth over each step, set params.precipitationUnits to 'mm/step'." : " params.precipitationUnits 'mm/step' reads it as a depth over each step.");
    } else unitsWarn(parent, x.units, x.field, notes);
    series.push(seriesOf(x.field, data[x.field]));
  }
  const step = series[0].step;
  const other = series.find((s) => s.step !== step);
  if (other) throw fail(`the forcing series must share one step: data.${series[0].field} is ${step} s apart and data.${other.field} ${other.step} s. Bring them to one step first.`);
  const off = series.find((s) => (s.start - series[0].start) % (step * 1000) !== 0);
  if (off) throw fail(`the forcing series must fall on the same times: data.${off.field} starts ${iso(off.start)}, which is not a whole number of steps from data.${series[0].field}'s ${iso(series[0].start)}`);
  const first = Math.max(...series.map((s) => s.start));
  const last = Math.min(...series.map((s) => s.start + (s.values.length - 1) * step * 1000));
  if (last - first < step * 1000) throw fail(`the forcing series share no period: the latest start is ${iso(first)} and the earliest end ${iso(last)}`);
  if (series.some((s) => s.start !== first || s.start + (s.values.length - 1) * step * 1000 !== last)) {
    notes.push(`The forcing series cover different periods; the run can use the one they share, ${iso(first)} to ${iso(last)}.`);
  }

  // ── the period ──
  const start = given(args.start) ? timeOf(args.start) : first;
  if (!Number.isFinite(start)) throw fail(`args.start is not a date and time (${JSON.stringify(args.start)})`);
  let end = given(args.end) ? timeOf(args.end) : last;
  if (!Number.isFinite(end)) throw fail(`args.end is not a date and time (${JSON.stringify(args.end)})`);
  // HRLDAS takes a run's length in whole hours, and the output step must divide it: an end
  // that was not given is the last time the forcing reaches that is both.
  const outputStep = given(args.outputStep) ? number(args.outputStep, "args.outputStep") : undefined;
  const whole = (outputStep && outputStep > 3600 && outputStep % 3600 === 0 ? outputStep : 3600) * 1000;
  if (!given(args.end) && (end - start) % whole !== 0) {
    end = start + Math.floor((end - start) / whole) * whole;
    notes.push(`The run ends ${iso(end)}, the last whole ${whole === 3_600_000 ? "hour" : `output step (${whole / 1000} s)`} from its start that the forcing reaches.`);
  }
  if (!given(args.start)) defaulted.push("args.start");
  if (!given(args.end)) defaulted.push("args.end");

  // The forcing before args.start is run first, as warm-up: the model starts at the earliest
  // forcing time from which whole hours, whole output steps and whole forcing steps reach it.
  const outStep = outputStep ?? Math.max(step, given(params.timeStep) ? number(params.timeStep, "params.timeStep") : Math.min(step, NOAHMP_DEFAULTS.longestStep));
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  const lcm = (a: number, b: number) => (a / gcd(a, b)) * b;
  const span = [outStep, 3600, step].reduce(lcm) * 1000;
  // A warm-up runs on unbroken forcing: it begins after the last time before args.start that a
  // series has no value.
  let earliest = first;
  for (const sr of series) {
    for (let i = 0; i < sr.values.length; i++) {
      const t = sr.start + i * step * 1000;
      if (t >= start) break;
      if (t >= first && (sr.values[i] === null || !Number.isFinite(sr.values[i] as number)) && t + step * 1000 > earliest) earliest = t + step * 1000;
    }
  }
  const begin = start - Math.max(0, Math.floor((start - earliest) / span)) * span;
  if (begin < start) notes.push(`The model started ${iso(begin)} and ran the ${sig((start - begin) / 86_400_000, 3)} day(s) of forcing before args.start as warm-up; the rows begin at args.start.`);

  // Only the times the model reads: from its start to the first forcing time at or after the end.
  const from = (begin - first) / (step * 1000);
  const count = Math.ceil((end - begin) / (step * 1000)) + 1;
  const cut = (s: Series): (number | null)[] => s.values.slice((first - s.start) / (step * 1000) + from, (first - s.start) / (step * 1000) + from + count);
  const forcing: Record<string, unknown> = { start: iso(begin), step };
  for (const x of FORCING) {
    const s = series.find((y) => y.field === x.field);
    let values = s ? cut(s) : new Array<number>(count).fill(0);
    if (!s) notes.push("No data.windNorth: data.windEast was taken as the wind speed.");
    const gap = values.findIndex((v) => v === null || !Number.isFinite(v));
    if (gap >= 0) throw fail(`data.${x.field} has no value at ${iso(begin + gap * step * 1000)}: the model cannot run across a gap. Fill it or shorten the period.`);
    if (x.field === "precipitation" && perStep === "mm/step") values = values.map((v) => (v as number) / step);
    forcing[x.model] = values;
  }
  if (perStep === "mm/step") notes.push(`Precipitation was read as a depth in mm over each ${step} s step and divided by ${step} to give the mm/s the model takes.`);

  // ── the model's settings ──
  const timeStep = pick(params, "params", "timeStep", step <= NOAHMP_DEFAULTS.longestStep ? step : NOAHMP_DEFAULTS.longestStep, (v) => number(v, "params.timeStep"));
  const soilLayers = pick(params, "params", "soilLayers", NOAHMP_DEFAULTS.soilLayers, (v) => {
    if (!Array.isArray(v)) throw fail("params.soilLayers must be a list of layer thicknesses in m, the top one first");
    return v.map((x, i) => number(x, `params.soilLayers[${i}]`));
  });
  const physics: Record<string, number> = {};
  for (const [name, o] of Object.entries(PHYSICS)) physics[name] = pick(params, "params", name, o.default, (v) => number(v, `params.${name}`));
  const options = {
    timeStep,
    soilLayers,
    forcingHeight: pick(params, "params", "forcingHeight", NOAHMP_DEFAULTS.forcingHeight, (v) => number(v, "params.forcingHeight")),
    landUse: pick(params, "params", "landUse", NOAHMP_DEFAULTS.landUse, String),
    physics,
  };

  // ── the site and its starting state ──
  const need = (name: string, what: string): number => {
    if (!given(args[name])) throw fail(`args.${name} is required: ${what}`);
    return number(args[name], `args.${name}`);
  };
  const deep = need("deepSoilTemperature", "the temperature of the deep soil at 8 m in K, close to the mean annual air temperature (nwm static-fields TMN)");
  if (LAI_READ.includes(physics.DYNAMIC_VEG_OPTION) && !given(args.lai)) throw fail(`args.lai is required with DYNAMIC_VEG_OPTION ${physics.DYNAMIC_VEG_OPTION}, which reads the leaf area index`);
  const site = {
    latitude: need("latitude", "degrees north"),
    longitude: need("longitude", "degrees east"),
    elevation: need("elevation", "m (nwm static-fields HGT_M)"),
    vegetation: need("vegetation", `the land-use class in the ${options.landUse} classes (nwm static-fields LU_INDEX is USGS)`),
    soil: need("soil", "the soil texture class, 1 to 19 of STATSGO's (nwm static-fields SCT_DOM)"),
    deepSoilTemperature: deep,
    greenMax: need("greenMax", "the largest green vegetation fraction of the year, in percent, 0 to 100 (nwm static-fields SHDMAX)"),
    // The model reads the smallest fraction of the year and does not use it.
    greenMin: 0,
    lai: given(args.lai) ? number(args.lai, "args.lai") : 0,
  };
  const layers = (name: string, fallback: number): number[] => {
    const v = args[name];
    if (!given(v)) {
      defaulted.push(`args.${name}`);
      return soilLayers.map(() => fallback);
    }
    // One number counts for every layer.
    return Array.isArray(v) ? v.map((x, i) => number(x, `args.${name}[${i}]`)) : soilLayers.map(() => number(v, `args.${name}`));
  };
  const firstAir = (forcing.T2D as number[])[0];
  const initial = {
    soilMoisture: layers("soilMoisture", NOAHMP_DEFAULTS.soilMoisture),
    soilTemperature: layers("soilTemperature", deep),
    snowWater: pick(args, "args", "snowWater", NOAHMP_DEFAULTS.snowWater, (v) => number(v, "args.snowWater")),
    snowDepth: pick(args, "args", "snowDepth", NOAHMP_DEFAULTS.snowDepth, (v) => number(v, "args.snowDepth")),
    // The model starts its canopy dry whatever it is given.
    canopyWater: 0,
    skinTemperature: pick(args, "args", "skinTemperature", firstAir, (v) => number(v, "args.skinTemperature")),
  };

  const outputs = pick(args, "args", "outputs", NOAHMP_DEFAULTS.outputs, (v) => (Array.isArray(v) ? v.map(String) : String(v).split(",").map((s) => s.trim()).filter(Boolean)));
  const run = {
    start: iso(begin),
    report: iso(start),
    end: iso(end),
    spinupLoops: pick(args, "args", "spinupLoops", NOAHMP_DEFAULTS.spinupLoops, (v) => number(v, "args.spinupLoops")),
    outputStep: pick(args, "args", "outputStep", outStep, () => outputStep!),
    outputs,
  };
  const parent = FORCING.map((x) => context.handles[`data.${x.field}`]).find(Boolean);
  const { canopyWater: _, ...stated } = initial;
  return {
    op: { forcing, site, initial, run, options },
    settings: { ...run, ...options, precipitationUnits: perStep, forcingStep: step, ...stated },
    defaulted,
    notes,
    parent,
  };
}

interface NoahmpSummary {
  times: string[];
  columns: { name: string; variable: string; layer?: number; units: string; description: string; accumulated: boolean }[];
  values: Record<string, (number | null)[]>;
  run: { start: string; report?: string; end: string; steps: number; timeStep: number; outputStep: number; spinupLoops: number; forcingFiles: number; seconds: number };
  drift?: { water: number[]; units: string; change: number; relative: number | null };
  /** Forcing outside what weather takes in the model's units, run as given. */
  warnings?: string[];
  /** The starting state as the model changed it (a frozen glacier, soil cut to saturation, snow depth from snow water). */
  adjusted?: string[];
  model: Record<string, string>;
}

/** What a single output column measures, in the store's names (lib/standard-names.ts), for a
 *  stored series of it. An output with no name there is stored as unknown:<its model name>. */
const MEASURES: Record<string, { name: string; cf?: string }> = {
  SFCRNOFF: { name: "runoff", cf: "surface_runoff_amount" },
  UGDRNOFF: { name: "runoff", cf: "subsurface_runoff_amount" },
  SNEQV: { name: "snow_water_equivalent" },
  SNOWH: { name: "snow_depth" },
  SOIL_M: { name: "soil_moisture" },
  ECAN: { name: "evaporation_rate" },
  ETRAN: { name: "evaporation_rate" },
  EDIR: { name: "evaporation_rate" },
};

/** The defaulted settings as words: the physics options as one entry, with the runoff scheme,
 *  which changes the answer most, named. */
function shortList(defaulted: string[]): string {
  const plain = defaulted.map((d) => d.replace(/^(params|args)\./, ""));
  const physics = plain.filter((name) => name in PHYSICS);
  const rest = plain.filter((name) => !(name in PHYSICS));
  if (!physics.length) return rest.join(", ");
  const all = physics.length === Object.keys(PHYSICS).length;
  const runoff = physics.includes("SURFACE_RUNOFF_OPTION") ? `, among them the runoff scheme, ${PHYSICS.SURFACE_RUNOFF_OPTION.default} (Xinanjiang)` : "";
  return [...rest, `${all ? "all" : physics.length} of the ${Object.keys(PHYSICS).length} physics options${runoff}`].join(", ");
}

/** What a run's result is made from besides the run: kept with a job, so the result can be stored
 *  by a later call, in a later process if the server was restarted. */
interface SavedNoahmp {
  settings: Record<string, unknown>;
  defaulted: string[];
  notes: string[];
  parent?: HandleDescriptor;
  site: { latitude: number; longitude: number };
}

type NoahmpOp = { site: { latitude: number; longitude: number }; run: { start: string; end: string; spinupLoops: number }; options: { timeStep: number } };

/** The run is started in the geo service's background and waited for args.wait seconds: done by
 *  then, the call gives the result as it always has; not, it hands back a job, which check_job
 *  follows in model steps and stores the result of. A job has no step limit. */
async function runNoahmp(call: Call, context: InvokeContext): Promise<GatewayResult> {
  const plan = planNoahmp(call, context);
  const o = plan.op as unknown as NoahmpOp;
  const saved: SavedNoahmp = { settings: plan.settings, defaulted: plan.defaulted, notes: plan.notes, ...(plan.parent ? { parent: plan.parent } : {}), site: { latitude: o.site.latitude, longitude: o.site.longitude } };
  const steps = ((Date.parse(o.run.end) - Date.parse(o.run.start)) / 1000 / o.options.timeStep) * (1 + o.run.spinupLoops);
  return runOrJob({
    op: "model.noahmp",
    params: plan.op,
    wait: waitOf(fail, (call.args as Record<string, unknown> | undefined)?.wait),
    unanswered: (e) =>
      (e as Error).name === "AbortError" || (e as Error).name === "TimeoutError"
        ? fail(`the geo service at ${containerUrl()} did not answer within the ${Math.round(opTimeoutMs() / 1000)} s this server waits for it (GEO_OP_TIMEOUT_MS), and the run was ended.`)
        : fail(`the model runs in the geo service, which is not answering at ${containerUrl()} (${(e as Error).message}). Is the container running?`),
    refused: (resp) => refusedBy(resp),
    lost: () => fail("the geo service lost the run as it started: it was restarted. Call again."),
    finish: (summary) => finishNoahmp(saved, summary as unknown as NoahmpSummary),
    job: {
      note:
        `The run goes on past this call, as a job: ${steps} model step(s)${o.run.spinupLoops ? `, ${o.run.spinupLoops} spin-up pass(es) counted` : ""}, ${o.run.start} to ${o.run.end}. ` +
        "When it is done, check_job stores the result and gives its handle, as this call would have." +
        (plan.notes.length ? ` ${plan.notes.join(" ")}` : ""),
      plan: saved,
      label: `Noah-MP on one column at (${o.site.latitude}, ${o.site.longitude}), ${o.run.start} to ${o.run.end}`,
      unit: "steps",
      total: steps,
    },
  });
}

/** The op's refusal, in the function's words. */
function refusedBy(resp: OpResponse): Error {
  const message = resp.error?.message ?? "the run gave no result";
  // An image built before the model was added has no such op.
  if (/unknown op/.test(message)) return fail(`the geo service at ${containerUrl()} has no model in it: its image predates this function. Rebuild it (docker compose up -d --build).`);
  return new Error(renamed(message));
}

/** The result, and the reply's words, from the run's reply and what the call asked. */
function finishNoahmp(plan: SavedNoahmp, s: NoahmpSummary): GatewayResult {
  // What the plan found, and the service: series outside what weather takes, in another unit.
  // And what the model made of the starting state given, which it changes without a word.
  const notes = [...plan.notes, ...(s.warnings ?? []).map(renamed), ...(s.adjusted ?? []).map(renamed)];

  const totals = s.columns.filter((c) => c.accumulated).map((c) => c.name);
  const settings = { ...plan.settings, defaulted: plan.defaulted };
  const versions = `Noah-MP ${String(s.model.noahmp ?? "").slice(0, 7)} in HRLDAS ${String(s.model.hrldas ?? "").slice(0, 7)} (NCAR)`;
  const o = plan;
  // Whether what it gives rests on a guessed starting soil: the time it ran before the first row.
  const report = Date.parse(s.run.report ?? s.run.start);
  const runFor = Date.parse(s.run.end) - Date.parse(s.run.start);
  const before = report - Date.parse(s.run.start) + s.run.spinupLoops * runFor;
  const guessed = plan.defaulted.includes("args.soilMoisture");
  const settle =
    guessed && before === 0
      ? ` The soil started at ${NOAHMP_DEFAULTS.soilMoisture} m3/m3 in every layer, which is a guess: give args.soilMoisture, forcing before args.start, or spin-up passes.`
      : guessed && before < SHORT_SPINUP_DAYS * 86_400_000
        ? ` The model ran ${sig(before / 86_400_000, 3)} day(s) before the first row from a guessed soil state (${NOAHMP_DEFAULTS.soilMoisture} m3/m3): NCAR's HRLDAS guidance is a few months to a year of spin-up, depending on the soil.`
        : "";
  const d = s.drift;
  const drift =
    d && d.relative !== null && Math.abs(d.relative) > UNSETTLED
      ? ` Over the last spin-up pass the column's water (soil and snow) moved ${sig(d.relative * 100, 2)}% (${sig(d.water[0], 4)} to ${sig(d.water[1], 4)} mm): it has not settled, and more passes or a longer warm-up would move the result.`
      : "";
  const note =
    `Ran ${versions} on one column at (${o.site.latitude}, ${o.site.longitude}): ${s.run.report ?? s.run.start} to ${s.run.end}, ` +
    `${s.run.steps / (1 + s.run.spinupLoops)} steps of ${s.run.timeStep} s${s.run.spinupLoops ? `, after ${s.run.spinupLoops} spin-up pass(es) over the whole run` : ""}; ` +
    `${s.times.length} rows, one every ${s.run.outputStep} s, the first the state at its time. ` +
    `Columns: ${s.columns.map((c) => `${c.name} (${c.units})`).join(", ")}. ` +
    (totals.length ? `${totals.join(", ")} ${totals.length > 1 ? "are totals" : "is a total"} from the start of the period; the difference between rows is the amount in that step. ` : "") +
    "The model's cells do not exchange water: this is runoff leaving the column, not streamflow. " +
    notes.join(" ") +
    (plan.defaulted.length ? ` Not given and taken by default: ${shortList(plan.defaulted)}. The reply's settings has every value used.` : "") +
    settle +
    drift;
  const structured = { columns: s.columns, settings, model: s.model, run: s.run, ...(d ? { drift: d } : {}), ...(notes.length ? { notes } : {}) };
  const method = `Noah-MP land surface model, one column (hydromcp:model.noahmp; NCAR HRLDAS ${String(s.model.hrldas ?? "").slice(0, 7)})`;
  const temporal = { start: s.times[0], end: s.times[s.times.length - 1], step: duration(s.run.outputStep) };

  if (s.columns.length === 1) {
    const c = s.columns[0];
    const measures = MEASURES[c.variable] ?? { name: `unknown:${c.variable.toLowerCase()}` };
    const what = { kind: "timeseries" as const, units: c.units, standard_name: measures.name, cf_standard_name: measures.cf, temporal, method, forceHandle: true };
    return outcome(s.times.map((t, i) => [t, s.values[c.name][i]]), { meta: plan.parent ? deriveMeta(plan.parent, what) : what, note, structured });
  }
  const rows = s.times.map((t, i) => ({ time: t, ...Object.fromEntries(s.columns.map((c) => [c.name, s.values[c.name][i]])) }));
  return outcome(rows, { meta: { kind: "table", temporal, method, forceHandle: true }, note, structured });
}

export const NOAHMP: OwnFunction = {
  name: "model.noahmp",
  topic: "Fluxes, Process Methods & Modeling",
  remote: true,
  // placed() reads a setting in another case or part, and names one that is no setting.
  checksNames: true,
  summary:
    "Runs Noah-MP, NCAR's land surface model, on one column of land: from eight weather series it computes the energy and water balance of canopy, snowpack and soil, and gives runoff, evapotranspiration, snow and soil moisture through time.",
  inputs: [
    {
      name: "data",
      role: "data",
      type: "Object",
      required: true,
      description:
        "The forcing: eight series on the same times, each a stored timeseries named by handle or [time, value] pairs. They are not fetched here. " +
        "retrieve_data on aorc, datatype point-data, gives each for a point in the US, one call a variable (the first name in brackets): hourly, a few MB a variable-month, " +
        "each value for the hour ending at its time. nwm point-data has the same eight (the second name) at one block of about 100 MB a variable for every 28 days, so aorc is the one to use. " +
        "Or they are a scenario of the caller's own. Hourly forcing recommended: the model interpolates coarser forcing to its hourly step, which can lose the forcing's daily variation.",
      fields: FORCING.map((x) =>
        f(x.field, "Array", `${x.what[0].toUpperCase()}${x.what.slice(1)} (${x.from}).${x.field === "windEast" ? " With no windNorth, the wind speed." : ""}`, {
          units: x.field === "precipitation" ? "mm/s, or mm per step with params.precipitationUnits" : x.units,
          ...(x.field === "windNorth" ? { optional: true } : {}),
        })
      ),
    },
    {
      name: "args",
      role: "config",
      type: "Object",
      required: true,
      description: "The column and the run. nwm static-fields gives the site values at a point in the US (the name in brackets).",
      fields: [
        f("latitude", "number", "Degrees north."),
        f("longitude", "number", "Degrees east."),
        f("elevation", "number", "Ground elevation (HGT_M).", { units: "m" }),
        f("vegetation", "number", "Land-use class in the classes of params.landUse (LU_INDEX, which is USGS). Not water: the model runs on land."),
        f("soil", "number", "Soil texture class of the model's table, 1 to 19 (SCT_DOM, whose 16 categories are the table's first 16). Not 14, water."),
        f("deepSoilTemperature", "number", "Temperature of the deep soil at 8 m, close to the mean annual air temperature (TMN, the National Water Model's own, from its setup file wrfinput_CONUS.nc; not SOILTEMP, which is for sea level).", { units: "K" }),
        f("greenMax", "number", "The largest green vegetation fraction of the year, in percent, 0 to 100 (SHDMAX, from the same setup file).", { units: "%" }),
        f("lai", "number", "Leaf area index.", { units: "m2/m2", requiredWhen: "for DYNAMIC_VEG_OPTION 2, 5, 8 or 9" }),
        f("start", "string", "The first time given back, one of the forcing's times. Forcing before it is run first, from the starting state below, as warm-up. NCAR's HRLDAS guidance is a few months to a year of spin-up, depending on the soil; deep soil water and groundwater take years.", { default: "the first time all eight series have, with no warm-up" }),
        f("end", "string", "The run's end, a whole number of hours after start.", { default: "the last such time the series all reach" }),
        f("outputs", "Array<string>", "The model's output names, a column each (one per layer for a layered one). Others include TG, SNOWH, ACSNOM, SOIL_T, LH, HFX; a name the model does not write is refused with the list of those it does.", { default: `${JSON.stringify(NOAHMP_DEFAULTS.outputs)}: surface and subsurface runoff totals (mm), the three evaporation rates (mm/s), snow water (mm), soil moisture by layer` }),
        f("outputStep", "number", "Seconds between output rows: a multiple of the model's step that divides the run. A rate is the model's value at the output time, not a mean over the step.", { units: "s", default: "the forcing's step" }),
        f("spinupLoops", "number", "HRLDAS's spin-up: passes over the whole run, warm-up included, each starting from the state the last ended in; the last is given back. The reply gives how far the last pass moved the column's water.", { default: String(NOAHMP_DEFAULTS.spinupLoops) }),
        f("soilMoisture", "number|Array<number>", "Starting soil moisture, one number or one per layer.", { units: "m3/m3", default: `${NOAHMP_DEFAULTS.soilMoisture} in every layer, a guess` }),
        f("soilTemperature", "number|Array<number>", "Starting soil temperature, one number or one per layer.", { units: "K", default: "deepSoilTemperature in every layer" }),
        f("snowWater", "number", "Starting snow water equivalent.", { units: "mm", default: String(NOAHMP_DEFAULTS.snowWater) }),
        f("snowDepth", "number", "Starting snow depth.", { units: "m", default: String(NOAHMP_DEFAULTS.snowDepth) }),
        f("skinTemperature", "number", "Starting surface temperature.", { units: "K", default: "the first air temperature" }),
        f("wait", "number", "Seconds this call waits for the run. A run not done by then goes on as a job, handed back to follow with check_job; 0 hands it back at once.", { default: WAIT_DEFAULT, units: "s" }),
      ],
    },
    {
      name: "params",
      role: "config",
      type: "Object",
      required: false,
      description: "The model's settings. The physics options have HRLDAS's namelist names; their defaults are the National Water Model's settings where it names the option, and NCAR's example otherwise. The model's parameter tables are NCAR's, not the National Water Model's calibrated ones.",
      fields: [
        f("landUse", "string", "The classes args.vegetation is in: 'USGS' (27) or 'MODIS' (20).", { default: `'${NOAHMP_DEFAULTS.landUse}'` }),
        f("precipitationUnits", "string", "'mm/s', a rate, or 'mm/step', a depth over each forcing step (AORC's hourly totals).", { default: `'${NOAHMP_DEFAULTS.precipitationUnits}'` }),
        f("timeStep", "number", "The model's step, which must divide the forcing's; the model interpolates forcing that is coarser.", { units: "s", default: `the forcing's step, or ${NOAHMP_DEFAULTS.longestStep} when that is longer` }),
        f("soilLayers", "Array<number>", "Thickness of each soil layer, the top one first; 4 to 10 layers.", { units: "m", default: JSON.stringify(NOAHMP_DEFAULTS.soilLayers) }),
        f("forcingHeight", "number", "Height above ground the wind, temperature and humidity are for. The model takes one height for all three; aorc's and nwm's wind is at 10 m and their temperature and humidity at 2 m.", { units: "m", default: String(NOAHMP_DEFAULTS.forcingHeight) }),
        ...Object.entries(PHYSICS).map(([name, o]) => f(name, "number", o.settings, { default: String(o.default) })),
      ],
    },
  ],
  output: {
    kind: "{time: time, *: value}[] | [time, value][] | stored series",
    description:
      "A stored table with a row per output time and a column per output, or a stored series when one output of one layer is asked for. The first row is the state at args.start; when the model starts there, its rate columns hold the model's fill value, -9999. The reply's columns give each column's units and meaning, and its settings every value the run used, with the names of those taken by default.",
  },
  limits:
    "One column, a site: the cells of the model do not exchange water, so the result is runoff leaving the column, not streamflow in a channel. " +
    "For a basin, the National Water Model's own gridded run of this model is retrieve_data nwm point-data or grid-data, dataset nwm-retrospective-3-0-pds, variables SOIL_M, SNEQV, ACCET (soil moisture, snow, evapotranspiration, 1979 to 2023-02); one column of basin-average forcing is an approximation of it. A run longer than args.wait goes on as a job: the call hands back its id, and check_job gives its model steps and the time left (check_job with wait answers when the run ends: to carry on in the same turn, call it with wait until the run has ended; where the client draws views, its card keeps itself current). The result is stored when the run ends, whether or not check_job is called; its cancel stops the run and keeps nothing, as the model writes its output at the end. A job has no step limit. " +
    "Forcing in another unit (pressure in hPa, temperature in °C, rain in mm a step read as mm/s) runs as given, and the reply warns of it: the model runs such values to the end and gives an answer. No gaps in the forcing, and one step for all eight series. " +
    "The crop, irrigation, tile-drain, wetland and urban schemes are off, and the settings that read fields a column does not have are refused (groundwater scheme 5, DYNAMIC_VEG_OPTION 1, 6 and 7, PCP_PARTITION_OPTION 4). " +
    "Runoff differs many times over between the runoff schemes, and the default starting soil moisture is a guess. " +
    "HRLDAS sets the slope class to 1 for the bottom drainage, and the aquifer starts at Noah-MP's own 4900 mm with the water table about 2.5 m down (read by runoff schemes 1 and 2). NCAR's license for the model does not allow selling it or work that contains it.",
  example: {
    data: Object.fromEntries(
      [["temperature", 295.2, 294.6], ["specificHumidity", 0.0121, 0.0119], ["pressure", 98900, 98920], ["windEast", 2.1, 1.8], ["windNorth", -0.6, -0.4], ["longwave", 372, 368], ["shortwave", 0, 0], ["precipitation", 0.0004, 0.0002]].map(
        ([field, a, b]) => [field, [["2020-07-01T00:00:00Z", a], ["2020-07-01T01:00:00Z", b]]]
      )
    ),
    args: { latitude: 41.66, longitude: -91.54, elevation: 211, vegetation: 2, soil: 4, deepSoilTemperature: 283.5, greenMax: 90 },
  },
  run: runNoahmp,
};

/** Where a run is: writing the forcing files, then the model's steps, spin-up passes counted,
 *  with the time left at the model's own rate so far. */
export function noahmpProgress(p: unknown, total: number): JobProgress | undefined {
  const q = p as { phase?: string; files?: number; filesDone?: number; steps?: number; stepsDone?: number; pass?: number; passes?: number; date?: string | null; runSeconds?: number } | null;
  if (!q) return undefined;
  if (q.phase === "forcing") return { done: 0, secondsLeft: null, detail: `writing the forcing: file ${q.filesDone} of ${q.files}` };
  const done = q.stepsDone ?? 0;
  const secondsLeft = done > 0 && q.runSeconds ? Math.round((q.runSeconds * (total - done)) / done) : null;
  const where = [q.passes && q.passes > 1 ? `pass ${q.pass} of ${q.passes}` : "", q.date ? `model time ${q.date}` : "starting the model"].filter(Boolean).join(" · ");
  return { done, secondsLeft, detail: where };
}

registerFinisher("hydromcp:model.noahmp", gatewayFinisher({
  finish: (plan, summary) => finishNoahmp(plan as SavedNoahmp, summary as unknown as NoahmpSummary),
  refused: (_plan, message) => renamed(message),
  brief: (_plan, result, handle) => {
    const st = result.structured as { columns: unknown[]; run: { report?: string; start: string; end: string } };
    return `${st.columns.length} column(s), ${st.run.report ?? st.run.start} to ${st.run.end}${handle ? `, stored as ${handle}` : ""}.`;
  },
  doneOf: (result) => (result.structured as { run: { steps: number } }).run.steps,
  // A run stopped partway gives nothing: the model writes its output at the end.
  stoppedByUser: () => false,
  progress: noahmpProgress,
}, "hydromcp:model.noahmp"));
