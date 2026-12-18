// Our replacements for functions of HydroLang's `analyze.hydro` that did not work or did not
// compute what they are named for. The vendored source is not edited: the gateway
// calls these in place of HydroLang's own methods (../gateway/hydrolang-provider.ts). Nothing
// else is rerouted.
//
// Each one says what was wrong with the original, what it does now, and where the method is
// from. Where the method needs inputs HydroLang's function never took, the inputs are named
// in the comment; the description a caller sees is in ../gateway/hydrolang-notes.ts.

import {
  convolve,
  dayOfYear,
  daylightHours,
  extraterrestrialRadiation,
  gammaP,
  gumbelFactor,
  MID_MONTH_DAY,
  numbers,
  readSeries,
  tridiagonal,
  vapourPressureSlope,
} from "./numerics.ts";
import { outcome } from "../gateway/outcome.ts";
import { joinOnTime, noGaps, parseTime, seriesIn, seriesResult, stepOfMinutes, timesAfter, type SeriesIn } from "./series.ts";
import { UNKNOWN_UNITS } from "../lib/describe.ts";
import { stepSeconds } from "../lib/temporal.ts";
import { isKnownUnit, parseUnits } from "../lib/units.ts";
import type { HandleDescriptor } from "@hydromcp/workspace-store";
import type { InvokeContext } from "../gateway/types.ts";
import { bucketProblem, LAND_USES, runBucket } from "../lib/bucket.ts";
import { normalInv } from "../lib/frequency.ts";
import { toValues } from "../lib/tool-io.ts";
import { deriveMeta } from "@hydromcp/workspace-store";
import type { Fixes } from "./index.ts";
import { warn } from "./warnings.ts";
import { fitsInMemory } from "../lib/memory.ts";

const BUCKET_METHOD = "bucket model (HydroLang analyze.hydro.bucketmodel equations, corrected)";

/** A number sent as a field, or an error naming it. */
function need(value: unknown, name: string): number {
  const n = Number(value);
  if (value === undefined || value === null || value === "" || !Number.isFinite(n)) throw new Error(`${name} is required and must be a number.`);
  return n;
}

/** Warns of a stored input whose recorded units are not the ones the method takes. Not a
 *  conversion: the values are used as given. Refused from 2026-10-06 (a stored temperature in °F
 *  gave an evapotranspiration of 10¹² labelled mm) to 2026-10-15, when the client tests found the
 *  refusal left a caller nowhere to go, no listed function converting a series; the rule of
 *  2026-10-14 is to warn. Unknown units pass. */
function unitsMust(parent: HandleDescriptor | undefined, wanted: string, name: string, what: string): void {
  const units = parent?.units;
  if (!units || units === UNKNOWN_UNITS || !parseUnits(units)) return;
  if (parseUnits(units) !== parseUnits(wanted)) {
    warn(`${name}: the stored ${what} is in ${units}, and the method takes ${wanted}. Its values were used as given, not converted: the result is right only if the units recorded with it are wrong.`);
  }
}

/** A series with times: [time, value] pairs or [times, values], times as text. */
const isTimed = (v: unknown): boolean => {
  if (!Array.isArray(v) || !v.length) return false;
  const r = readSeries(v);
  return r.form !== "values" && typeof r.times?.[0] === "string";
};

/** The inputs of a formula computed step by step, when one or more is a series with times
 *  (stored ones among them): the series are matched on their times, and a number counts for
 *  every step. Each series must be in the units the formula takes, and daily. Null when no
 *  input is a series; a plain list beside a series is refused, having no times to match. */
function dailySeriesInputs(
  fn: string,
  params: Record<string, any>,
  units: Record<string, string>,
  handleOf: (name: string) => HandleDescriptor | undefined
): { times: unknown[]; at: (name: string, i: number) => number | null; parents: HandleDescriptor[] } | null {
  const names = Object.keys(units);
  const series = names.filter((n) => isTimed(params[n]));
  if (!series.length) return null;
  const plain = names.filter((n) => Array.isArray(params[n]) && !isTimed(params[n]));
  if (plain.length) throw new Error(`${fn}: ${plain.join(", ")} ${plain.length > 1 ? "are lists" : "is a list"} with no times, beside ${series.join(", ")} with times. Send each input as one number or as a series with times.`);
  const inputs = series.map((n) => seriesIn(params[n], handleOf(n)));
  inputs.forEach((x, k) => unitsMust(x.parent, units[series[k]], fn, series[k]));
  const parents = inputs.map((x) => x.parent).filter((q): q is HandleDescriptor => !!q);
  if (parents.some((q) => q.temporal?.step && q.temporal.step !== "P1D")) throw new Error(`${fn}: the equation is for a day: send daily series.`);
  const { times, columns } = joinOnTime(inputs);
  const days = times.map(parseTime);
  if (days.some((t, i) => i > 0 && (t - days[i - 1]) % 86400000 !== 0)) throw new Error(`${fn}: the equation is for a day: send daily series, one value per day.`);
  const at = (name: string, i: number): number | null => {
    const k = series.indexOf(name);
    if (k >= 0) return columns[k][i];
    const v = params[name];
    return v === undefined || v === null ? null : Number(v);
  };
  return { times, at, parents };
}

/** Where the stored series of an evapotranspiration method's input was read from: the
 *  site's constants from `params`, the day's weather from `data`. */
function storedAt(context: InvokeContext | undefined, constants: string[]): (name: string) => HandleDescriptor | undefined {
  return (n) => context?.handles[`${constants.includes(n) ? "params" : "data"}.${n}`];
}

/** An infiltration rate at one time, or at each of a list of times (the five models alike). */
function overTimes(sent: unknown, fn: string, rate: (t: number) => number): number | number[] {
  if (Array.isArray(sent)) {
    if (!sent.length) throw new Error(`${fn}: t is an empty list.`);
    return sent.map((t) => rate(need(t, "t")));
  }
  return rate(need(sent, "t"));
}

/** One value per element whether a caller sent a number or an array. */
const asArray = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number) : [Number(v)]);

/** Mean daylight hours of each month of a record of monthly values that starts in `startMonth` (1 = January). */
const monthIndex = (i: number, startMonth: number): number => (((i + startMonth - 1) % 12) + 12) % 12;

/** The units each daily input of the two radiation methods is taken in. */
const PM_UNITS: Record<string, string> = {
  temperature: "degC", netRadiation: "MJ/m2/day", windSpeed: "m/s", saturationVaporPressure: "kPa",
  actualVaporPressure: "kPa", psychrometricConstant: "kPa/degC", airPressure: "kPa", soilHeatFlux: "MJ/m2/day",
};
const PT_UNITS: Record<string, string> = { netRadiation: "MJ/m2/day", temperature: "degC", soilHeatFlux: "MJ/m2/day", airPressure: "kPa" };

export const HYDRO_FIXES: Fixes = {
  // ---- areal rainfall ----

  // Replaces hydro.arithmetic. HydroLang's loop advanced with `h = +n`, which sets h to n
  // and never moves on, so for more than one time step it never returned, and the server
  // with it. This is the arithmetic mean across gauges at each time step. A gauge with no
  // value at a step is left out of that step's mean. Gauges with times, stored ones among
  // them, are matched on their times and not by position, so gauges that start on different
  // days still line up, and the mean of stored gauges is a stored series.
  arithmetic({ params, args, data } = {}, context) {
    const gauges = gaugesOf(data, context, "arithmetic");
    return areal(gauges, gauges.map(() => 1), "Arithmetic mean");
  },

  // Replaces hydro.thiessen. HydroLang's counted a gauge with no value at a step as 0 rain,
  // which lowers the mean wherever a gauge has a gap or a shorter record. Here, at a step where
  // some gauges have no value, the weights of the gauges that do are scaled up to sum to 1.
  // Gauges are matched on their times, as in hydro.arithmetic.
  thiessen({ params, args, data } = {}, context) {
    const areas = numbers(params?.areas);
    const gauges = gaugesOf(data, context, "thiessen");
    if (areas.length !== gauges.length || areas.some((a) => !(a >= 0)) || !areas.some((a) => a > 0)) {
      throw new Error(`thiessen: params.areas needs one area of 0 or more per gauge (${gauges.length}), not all 0.`);
    }
    return areal(gauges, areas, "Thiessen-weighted mean");
  },

  // Replaces hydro.inverseDistanceWeighting. HydroLang's shares the total by the inverse of
  // each distance and reads basinAreas only for its length. Here a sub-area's share is in
  // proportion to its area ÷ distance^power, so the areas count. `power` is new and defaults
  // to 1, which keeps HydroLang's weighting for sub-areas of equal size.
  inverseDistanceWeighting({ params, args, data } = {}) {
    const totalRainfall = need(params.totalRainfall, "totalRainfall");
    const basinAreas = numbers(params.basinAreas);
    const distances = numbers(params.distances);
    const power = params.power === undefined ? 1 : need(params.power, "power");
    if (!basinAreas.length || basinAreas.length !== distances.length) throw new Error("inverseDistanceWeighting: basinAreas and distances must be arrays of the same length.");
    if (distances.some((d) => !(d > 0))) throw new Error("inverseDistanceWeighting: every distance must be above 0.");
    const weights = basinAreas.map((a, i) => a / distances[i] ** power);
    const sum = weights.reduce((a, b) => a + b, 0);
    return weights.map((w) => (w / sum) * totalRainfall);
  },

  // ---- rainfall series ----

  // Replaces hydro.rainaggr. HydroLang's 'disagg' failed on every input with "Invalid time
  // value" (it parsed numbers as dates), its 'huff' pattern read a variable before defining
  // it, and a plain array of values came back unchanged under 'aggr' because the made-up
  // times were spaced at the target interval. Here 'aggr' sums values into steps of
  // `interval` minutes and 'disagg' splits each value into `factor` parts. Plain values need
  // `timestep`, the step they are at, in minutes; that parameter is new. A series may also
  // come as [time, value] pairs, and is then returned as pairs. A stored series comes back as
  // a stored series at its new step. A sum over a step with a missing value is null, and a
  // missing value is split into missing parts.
  rainaggr({ params, args, data } = {}, context) {
    const series = readSeries(data);
    const values = (series.values ?? []).map((v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v)));
    if (!values.length) throw new Error("rainaggr: no values.");
    const text = series.times !== null && typeof series.times[0] === "string";
    const ms = series.times ? series.times.map((t) => (text ? parseTime(t) : Number(t))) : null;
    if (ms && ms.some((t) => !Number.isFinite(t))) throw new Error("rainaggr: a time could not be read.");
    const stepMin = ms && ms.length > 1 ? (ms[1] - ms[0]) / 60000 : Number(params.timestep);
    // Values are summed and split by position, so the times must be at one step.
    const off = ms ? ms.findIndex((t, i) => i > 0 && Math.abs((t - ms[i - 1]) / 60000 - stepMin) > 1e-6 * stepMin) : -1;
    if (off > 0) throw new Error(`rainaggr: the times are not at one regular step (${String(series.times![off - 1])} to ${String(series.times![off])}). Put the missing steps back first (hydrolang:analyze.stats.gapfiller).`);
    if (!(stepMin > 0)) throw new Error("rainaggr: plain values need params.timestep, the step they are at, in minutes.");
    const start = ms ? ms[0] : 0;
    const stamp = (m: number): unknown => (ms ? new Date(start + m * 60000).toISOString() : m);
    const parent: HandleDescriptor | undefined = context?.handles.data;
    const shaped = (times: unknown[], vals: (number | null)[], minutes: number, note: string): unknown =>
      ms && parent
        ? seriesResult({ values: vals, times, form: series.form === "pairs" ? "pairs" : "columns", parent }, vals, { note, changes: { temporal: { step: stepOfMinutes(minutes) } as any, method: note } })
        : series.form === "pairs"
          ? times.map((t, i) => [t, vals[i]])
          : [times, vals];

    if (params.type === "aggr") {
      const interval = need(params.interval, "interval");
      const count = Math.round(interval / stepMin);
      if (count < 1 || Math.abs(count * stepMin - interval) > 1e-9 * interval) {
        throw new Error(`rainaggr: the interval (${interval} min) must be a whole multiple of the data's step (${stepMin} min).`);
      }
      const times: unknown[] = [];
      const sums: (number | null)[] = [];
      for (let i = 0; i + count <= values.length; i += count) {
        times.push(stamp(i * stepMin));
        const window = values.slice(i, i + count);
        sums.push(window.some((v) => v === null) ? null : (window as number[]).reduce((a, b) => a + b, 0));
      }
      return shaped(times, sums, interval, `Summed into steps of ${interval} minutes.`);
    }

    if (params.type === "disagg") {
      const factor = params.factor === undefined ? 2 : Math.round(need(params.factor, "factor"));
      if (factor < 1) throw new Error("rainaggr: factor must be 1 or more.");
      const method = params.method || "uniform";
      const weights = ((): number[] | null => {
        if (method === "uniform") return new Array(factor).fill(1);
        if (method === "normal") return Array.from({ length: factor }, (_, i) => Math.exp(-0.5 * ((i - (factor - 1) / 2) / (factor / 6)) ** 2));
        if (method === "gumbel") return Array.from({ length: factor }, (_, i) => Math.exp(-Math.exp(-(i + 1))));
        // Huff's second-quartile pattern in ten parts, read at the middle of each of `factor` parts.
        if (method === "huff") {
          const pattern = [0.06, 0.1, 0.14, 0.2, 0.17, 0.13, 0.1, 0.07, 0.02, 0.01];
          return Array.from({ length: factor }, (_, i) => pattern[Math.min(9, Math.floor(((i + 0.5) / factor) * 10))]);
        }
        if (method === "exponential") return null;
        throw new Error("Unknown disaggregation method: " + method);
      })();
      const times: unknown[] = [];
      const parts: (number | null)[] = [];
      values.forEach((v, i) => {
        const w = weights ?? Array.from({ length: factor }, () => -Math.log(1 - Math.random()));
        const sum = w.reduce((a, b) => a + b, 0);
        for (let k = 0; k < factor; k++) {
          times.push(stamp((i + k / factor) * stepMin));
          parts.push(v === null ? null : (w[k] / sum) * v);
        }
      });
      return shaped(times, parts, stepMin / factor, `Split into ${factor} parts by '${method}'.`);
    }

    throw new Error("Invalid aggregation type specified");
  },

  // Replaces hydro.stochasticRainfallGeneration, which failed on every input: it called
  // `stats.mean` on the module where the class is `stats.default`. One value is drawn per
  // observed value from a normal distribution with the observed mean and population standard
  // deviation, and a draw below zero is set to zero, since rainfall is not negative.
  // 'binomial' and 'multinomial', which HydroLang documents, are refused: what its code did
  // for them was not a draw. One value is drawn for every time step of the record, missing
  // ones included; a record with times gives a synthetic series on the same times.
  stochasticRainfallGeneration({ params, args, data } = {}, context) {
    if (!data || !Array.isArray(data)) throw new Error("Invalid data input. observedRainfall must be provided as an array.");
    const type = params?.distributionType ?? "normal";
    if (type !== "normal") throw new Error("stochasticRainfallGeneration: only distributionType 'normal' is supported.");
    const series = seriesIn(data, context?.handles.data);
    const observed = series.values.filter((v): v is number => v !== null);
    if (!observed.length) throw new Error("stochasticRainfallGeneration: no observed values.");
    const mean = observed.reduce((a, b) => a + b, 0) / observed.length;
    const sd = Math.sqrt(observed.reduce((a, b) => a + (b - mean) ** 2, 0) / observed.length);
    const draws = series.values.map(() => Math.max(0, mean + sd * Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random())));
    return seriesResult(series, draws, {
      note: `Synthetic rainfall: ${draws.length} draws from a normal distribution with mean ${Number(mean.toPrecision(4))} and standard deviation ${Number(sd.toPrecision(4))}.`,
      changes: { method: "synthetic rainfall: normal draws with the record's mean and standard deviation" },
    });
  },

  // Replaces hydro.rainfallIntensityDurationFrequency, which checked its input and then
  // returned the same nine rows whatever was sent. This derives the curves from the record:
  // for each duration, the largest depth in any window of that length in each year, as an
  // intensity; a Gumbel distribution fitted to those annual maxima by moments (sample
  // standard deviation); and its quantile at each return period. New parameters: `timeStep`
  // (hours, required), `valuesPerYear`, `durations` (hours) and `returnPeriods` (years). A
  // stored record gives its own time step, and one with missing values is refused, since a
  // gap would move every later value into another year.
  rainfallIntensityDurationFrequency({ params, args, data } = {}, context) {
    const whole = Array.isArray(data);
    const series = seriesIn(whole ? data : data?.precipitationData, context?.handles[whole ? "data" : "data.precipitationData"]);
    if (!series.values.length) throw new Error("Invalid input data. Expected an object with precipitationData (array).");
    const record = noGaps(series, "rainfallIntensityDurationFrequency");
    const stored = series.parent?.temporal?.step ? stepSeconds(series.parent.temporal.step) : null;
    const timeStep = params?.timestep === undefined && stored ? stored / 3600 : need(params?.timestep, "timestep");
    const perYear = params.valuesPerYear === undefined ? Math.round(8760 / timeStep) : Math.round(need(params.valuesPerYear, "valuesPerYear"));
    const years = Math.floor(record.length / perYear);
    if (years < 2) throw new Error(`rainfallIntensityDurationFrequency: needs at least 2 years of data; got ${record.length} values at ${perYear} per year.`);
    const fits = (d: number): boolean => d >= timeStep && Math.abs(d / timeStep - Math.round(d / timeStep)) < 1e-9;
    const durations: number[] = params.durations ? numbers(params.durations) : [1, 2, 3, 6, 12, 24].filter(fits).concat([1, 2, 3, 6, 12, 24].some(fits) ? [] : [timeStep]);
    const returnPeriods: number[] = params.returnPeriods ? numbers(params.returnPeriods) : [2, 5, 10, 25, 50, 100];
    if (returnPeriods.some((T) => !(T > 1))) throw new Error("rainfallIntensityDurationFrequency: every return period must be above 1 year.");

    const rows: { duration: number; returnPeriod: number; frequency: number; intensity: number }[] = [];
    for (const duration of durations) {
      const width = Math.round(duration / timeStep);
      if (width < 1 || Math.abs(width * timeStep - duration) > 1e-9 * duration) {
        throw new Error(`rainfallIntensityDurationFrequency: duration ${duration} h is not a whole multiple of the time step (${timeStep} h).`);
      }
      const maxima: number[] = [];
      for (let y = 0; y < years; y++) {
        const year = record.slice(y * perYear, (y + 1) * perYear);
        let window = 0;
        let best = 0;
        for (let i = 0; i < year.length; i++) {
          window += year[i] - (i >= width ? year[i - width] : 0);
          if (i >= width - 1 && window > best) best = window;
        }
        maxima.push(best / duration);
      }
      const mean = maxima.reduce((a, b) => a + b, 0) / years;
      const sd = Math.sqrt(maxima.reduce((a, b) => a + (b - mean) ** 2, 0) / (years - 1));
      for (const T of returnPeriods) rows.push({ duration, returnPeriod: T, frequency: 1 / T, intensity: mean + gumbelFactor(T) * sd });
    }
    return rows;
  },

  // Replaces hydro.rainfallThresholdAnalysis, which returned the same three rows whatever was
  // sent. A spell is a run of consecutive values above the threshold. For each spell length
  // found: how many spells have it, and their share of all spells.
  rainfallThresholdAnalysis({ params, args, data } = {}) {
    const threshold = params?.threshold;
    const sent = Array.isArray(data) ? data : data?.rainfallData;
    const rainfall = Array.isArray(sent) ? seriesIn(sent).values : null;
    if (!rainfall || !Array.isArray(rainfall) || typeof threshold !== "number") {
      throw new Error("Invalid input. Expected data.rainfallData (array) and params.threshold (number).");
    }
    const counts = new Map<number, number>();
    let run = 0;
    let spells = 0;
    for (let i = 0; i <= rainfall.length; i++) {
      if (i < rainfall.length && Number(rainfall[i]) > threshold) run++;
      else if (run > 0) {
        counts.set(run, (counts.get(run) ?? 0) + 1);
        spells++;
        run = 0;
      }
    }
    return [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([duration, count]) => ({ duration, count, frequency: count / spells }));
  },

  // Replaces hydro.rainfallErosivityIndex, which summed intensity × duration ÷ 60: a depth,
  // not an erosivity. EI30 is the storm's kinetic energy times its largest 30-minute
  // intensity (Wischmeier and Smith 1978). The unit energy is the metric form of their
  // equation (Foster et al. 1981): 0.119 + 0.0873 log10(i) MJ/ha per mm of rain, held at
  // 0.283 above 76 mm/h. Intensities are in mm/h and durations in hours, as in HydroLang's
  // own example. A storm may also come as one series with times in `intensity`, a stored one
  // among them: intensities in mm/h, or a stored series of depths in mm, each lasting one step.
  rainfallErosivityIndex({ params, args, data } = {}, context) {
    const storm = isTimed(data?.intensity) ? { series: data.intensity, parent: context?.handles["data.intensity"] } : null;
    if (storm) {
      const s = seriesIn(storm.series, storm.parent);
      const values = noGaps(s, "rainfallErosivityIndex");
      const times = (s.times ?? []).map(parseTime);
      const seconds = storm.parent?.temporal?.step ? stepSeconds(storm.parent.temporal.step) : times.length > 1 ? (times[1] - times[0]) / 1000 : null;
      if (!seconds || !(seconds > 0)) throw new Error("rainfallErosivityIndex: the step of the storm's series could not be read; send intensity and duration instead.");
      const hours = seconds / 3600;
      // A stored series of depths (mm) is divided by the step; one in mm/h, or one with no
      // units recorded, is the intensity.
      const units = storm.parent?.units ? parseUnits(storm.parent.units) : undefined;
      if (units && units !== parseUnits("mm") && units !== parseUnits("mm/h")) {
        warn(`rainfallErosivityIndex: the stored storm is in ${storm.parent!.units}; the method takes depths in mm or intensities in mm/h. Its values were read as intensities in mm/h, not converted, so the result is wrong unless they are.`);
      }
      const depths = units === parseUnits("mm");
      return stormEI30(depths ? values.map((v) => v / hours) : values, new Array(values.length).fill(hours));
    }
    if (!data || typeof data !== "object" || !Array.isArray(data.intensity) || !Array.isArray(data.duration)) {
      throw new Error("rainfallErosivityIndex: data needs intensity and duration, two arrays, or one storm as a series with times.");
    }
    return stormEI30(data.intensity.map(Number), data.duration.map(Number));
  },

  // Wraps hydro.analyzeCollectionofEvents, which stays HydroLang's. It reads each series as
  // two arrays [dates, values], so a stored series, [date, value] pairs, was read as nonsense
  // and the call failed on a null date; a window with no rain or no streamflow failed the same
  // way. Pairs are laid out as two arrays here, and those windows are refused by name, before
  // HydroLang's code runs.
  analyzeCollectionofEvents({ params, args, data } = {}) {
    if (!Array.isArray(data) || data.length !== 2) throw new Error("analyzeCollectionofEvents: data must be [precipitation, streamflow], each a series with dates.");
    const start = parseTime(args?.eventStart);
    const end = parseTime(args?.eventEnd);
    if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error("analyzeCollectionofEvents: args.eventStart and args.eventEnd are required, as dates.");
    if (end < start) throw new Error("analyzeCollectionofEvents: eventEnd is before eventStart.");
    const [precip, flow] = data.map((one: unknown, k: number) => {
      const r = readSeries(one);
      if (!r.times || r.form === "values") throw new Error(`analyzeCollectionofEvents: the ${k ? "streamflow" : "precipitation"} needs dates: [dates, values], [date, value] pairs, or a stored series.`);
      return [r.times, (r.values ?? []).map((v) => (v === null || v === undefined ? null : Number(v)))] as [unknown[], (number | null)[]];
    });
    const window = ([times, values]: [unknown[], (number | null)[]]): number[] =>
      times.flatMap((t, i) => {
        const ms = parseTime(t);
        return ms >= start && ms <= end && values[i] !== null ? [values[i] as number] : [];
      });
    if (!(window(precip).reduce((s, v) => s + v, 0) > 0)) throw new Error("analyzeCollectionofEvents: no precipitation fell between eventStart and eventEnd.");
    if (!window(flow).length) throw new Error("analyzeCollectionofEvents: there is no streamflow between eventStart and eventEnd.");
    return this.analyzeCollectionofEvents({ params, args, data: [precip, flow] });
  },

  // ---- evapotranspiration ----

  // Replaces hydro.ETPenmanMontheith, which used `lambda` and `rho` without defining them:
  // arrays failed, and single numbers returned an empty list. This is the FAO-56
  // Penman-Monteith equation for a daily step (Allen et al. 1998, eq. 6):
  //   ET0 = [0.408 Δ (Rn − G) + γ (900 / (T + 273)) u2 (es − ea)] / [Δ + γ (1 + 0.34 u2)]
  // Δ is computed from the temperature (eq. 13). γ is psychrometricConstant when sent, else
  // 0.000665 × airPressure (eq. 8). `soilHeatFlux` is new and defaults to 0, FAO's value for
  // a day.
  ETPenmanMontheith({ params, args, data } = {}, context) {
    // The day's weather is in data, the site's constants in params (moved there on 2026-10-06
    // to match the other methods; the old places are still read).
    const v: Record<string, any> = {
      netRadiation: data?.netRadiation, temperature: data?.temperature, windSpeed: data?.windSpeed,
      saturationVaporPressure: data?.saturationVaporPressure, actualVaporPressure: data?.actualVaporPressure, soilHeatFlux: data?.soilHeatFlux,
      psychrometricConstant: params?.psychrometricConstant, airPressure: params?.airPressure,
    };
    const handleOf = storedAt(context, ["psychrometricConstant", "airPressure"]);
    // Daily series with times, stored ones among them, are matched on their times and give a
    // daily series of evapotranspiration; a number sent beside them counts for every day.
    const daily = dailySeriesInputs("ETPenmanMontheith", v, PM_UNITS, handleOf);
    if (daily) {
      const { times, at, parents } = daily;
      if (at("psychrometricConstant", 0) === null && v.airPressure === undefined && !isTimed(v.airPressure)) {
        throw new Error("Missing required input: params.psychrometricConstant, or params.airPressure to compute it from.");
      }
      for (const n of ["netRadiation", "temperature", "windSpeed", "saturationVaporPressure", "actualVaporPressure"]) {
        if (v[n] === undefined || v[n] === null) throw new Error(`Missing required input: data.${n}.`);
      }
      const out = times.map((_, i) => {
        const [t, Rn, u2, es, ea] = ["temperature", "netRadiation", "windSpeed", "saturationVaporPressure", "actualVaporPressure"].map((n) => at(n, i));
        const gammaSent = at("psychrometricConstant", i);
        const pressure = at("airPressure", i);
        const G = v.soilHeatFlux === undefined ? 0 : at("soilHeatFlux", i);
        const gamma = gammaSent ?? (pressure === null ? null : 0.000665 * pressure);
        if ([t, Rn, u2, es, ea, gamma, G].some((v) => v === null)) return null;
        const delta = vapourPressureSlope(t!);
        return (0.408 * delta * (Rn! - G!) + gamma! * (900 / (t! + 273)) * u2! * (es! - ea!)) / (delta + gamma! * (1 + 0.34 * u2!));
      });
      return seriesResult({ values: out, times, form: "pairs" }, out, {
        note: `FAO-56 Penman-Monteith reference evapotranspiration for ${times.length} day(s), in mm per day.`,
        parents,
        changes: { standard_name: "evapotranspiration", cf_standard_name: undefined, units: "mm", method: "Penman-Monteith (FAO-56 eq. 6)" },
      });
    }
    // Otherwise every input is one number or one array; the arrays must be of one length, and
    // a single number counts for every day.
    const sent = [v.temperature, v.netRadiation, v.windSpeed, v.saturationVaporPressure, v.actualVaporPressure, v.psychrometricConstant, v.airPressure, v.soilHeatFlux];
    if (sent.some((v) => Array.isArray(v) && v.some((x) => Array.isArray(x) || (x !== null && typeof x === "object")))) {
      throw new Error("ETPenmanMontheith: send each input as a number, a list of numbers, or a daily series with times.");
    }
    const lengths = [...new Set(sent.filter(Array.isArray).map((v) => (v as unknown[]).length))];
    if (lengths.length > 1) throw new Error(`ETPenmanMontheith: the lists of inputs must be the same length, not ${lengths.join(" and ")}.`);
    const scalar = lengths.length === 0;
    const T = scalar ? asArray(v.temperature) : Array.isArray(v.temperature) ? asArray(v.temperature) : new Array(lengths[0]).fill(Number(v.temperature));
    const pick = (v: unknown, name: string, required = true): ((i: number) => number) | null => {
      if (v === undefined || v === null) {
        if (required) throw new Error(`Missing required input: data.${name}.`);
        return null;
      }
      const xs = asArray(v);
      return (i) => (xs.length === 1 ? xs[0] : xs[i]);
    };
    const Rn = pick(v.netRadiation, "netRadiation")!;
    const u2 = pick(v.windSpeed, "windSpeed")!;
    const es = pick(v.saturationVaporPressure, "saturationVaporPressure")!;
    const ea = pick(v.actualVaporPressure, "actualVaporPressure")!;
    const gammaSent = pick(v.psychrometricConstant, "psychrometricConstant", false);
    const pressure = pick(v.airPressure, "airPressure", false);
    const G = pick(v.soilHeatFlux, "soilHeatFlux", false);
    if (!gammaSent && !pressure) throw new Error("Missing required input: params.psychrometricConstant, or params.airPressure to compute it from.");
    const et = T.map((t, i) => {
      const delta = vapourPressureSlope(t);
      const gamma = gammaSent ? gammaSent(i) : 0.000665 * pressure!(i);
      return (0.408 * delta * (Rn(i) - (G ? G(i) : 0)) + gamma * (900 / (t + 273)) * u2(i) * (es(i) - ea(i))) / (delta + gamma * (1 + 0.34 * u2(i)));
    });
    return scalar ? et[0] : et;
  },

  // Replaces hydro.ETHargreaves, which failed on every input: it called `getJulianDay` as a
  // free function, and its radiation term multiplied part of itself by sin(0). This is the
  // Hargreaves equation of FAO-56 (eq. 52), ET0 = 0.0023 (Tmean + 17.8) (Tmax − Tmin)^0.5 Ra,
  // with the extraterrestrial radiation Ra from the latitude and the day of the year (eq. 21)
  // and expressed as evaporation (× 0.408). Three series with times, stored ones among them,
  // are matched on their times, which give the dates; the result is then a daily series of
  // evapotranspiration on those days.
  ETHargreaves({ params, args, data } = {}, context) {
    const latitude = need(params?.latitude, "latitude");
    const { temperature, temperatureMax, temperatureMin, date } = data ?? {};
    if (!temperature || !temperatureMax || !temperatureMin) throw new Error("Missing required parameters: temperature, temperatureMax, temperatureMin.");
    const series = [
      seriesIn(temperature, context?.handles["data.temperature"]),
      seriesIn(temperatureMax, context?.handles["data.temperatureMax"]),
      seriesIn(temperatureMin, context?.handles["data.temperatureMin"]),
    ];
    const et = (t: number | null, high: number | null, low: number | null, day: number): number | null =>
      t === null || high === null || low === null ? null : 0.0023 * (t + 17.8) * Math.sqrt(Math.max(0, high - low)) * 0.408 * extraterrestrialRadiation(latitude, day);
    if (series.every((x) => x.times)) {
      const parents = series.map((x) => x.parent).filter((p): p is HandleDescriptor => !!p);
      for (const [i, p] of series.entries()) unitsMust(p.parent, "degC", "ETHargreaves", ["temperature", "temperatureMax", "temperatureMin"][i]);
      if (parents.some((p) => p.temporal?.step && p.temporal.step !== "P1D")) throw new Error("ETHargreaves: the equation gives mm per day: send daily temperatures.");
      const { times, columns } = joinOnTime(series);
      const days = times.map(parseTime);
      if (days.some((t, i) => i > 0 && (t - days[i - 1]) % 86400000 !== 0)) throw new Error("ETHargreaves: the equation gives mm per day: send daily temperatures, one per day.");
      const out = times.map((time, i) => et(columns[0][i], columns[1][i], columns[2][i], dayOfYear(time as string)));
      return seriesResult({ values: out, times, form: "pairs" }, out, {
        note: `Hargreaves reference evapotranspiration for ${times.length} day(s), in mm per day.`,
        parents: parents.length === 3 ? parents : [],
        changes: { standard_name: "evapotranspiration", cf_standard_name: undefined, units: "mm", method: "Hargreaves (FAO-56 eq. 52)" },
      });
    }
    if (series.some((x) => x.times)) throw new Error("ETHargreaves: send the three temperatures all with times, or all as plain values with `date`.");
    if (!date) throw new Error("Missing required parameters: date, for temperatures sent without times.");
    const [t, high, low] = series.map((x) => x.values);
    const dates = Array.isArray(date) ? date : [date];
    if (high.length !== t.length || low.length !== t.length || dates.length !== t.length) throw new Error("ETHargreaves: temperature, temperatureMax, temperatureMin and date must be the same length.");
    return t.map((v, i) => et(v, high[i], low[i], dayOfYear(date[i])));
  },

  // Replaces hydro.ETThornthwaite, whose expression was not Thornthwaite's and returned about
  // 2.2 million for a 20 °C month. This is Thornthwaite (1948): the annual heat index
  // I = Σ (T/5)^1.514 over the twelve months, the exponent a = 6.75e-7 I³ − 7.71e-5 I² +
  // 1.792e-2 I + 0.49239, and for each month 16 (10 T / I)^a mm, adjusted for the month's
  // days and for its mean daylight hours at the latitude. The record is monthly and in
  // calendar order; `startMonth` is new (1 = January, the default). The result is mm per
  // month. HydroLang's description said mm/day while its code multiplied by the days.
  ETThornthwaite({ params, args, data } = {}, context) {
    const latitude = need(params?.latitude, "latitude");
    const { series, T, monthDays, startMonth } = monthlyInput(data?.temperature, data?.monthDays, params?.startMonth, context, "ETThornthwaite");
    if (T.length % 12 !== 0 || T.length === 0) throw new Error("ETThornthwaite: needs whole years of monthly values (12, 24, ...), since the heat index is annual.");
    const out = T.map((t, i) => {
      const year = T.slice(Math.floor(i / 12) * 12, Math.floor(i / 12) * 12 + 12);
      const I = year.reduce((s, v) => s + (v > 0 ? (v / 5) ** 1.514 : 0), 0);
      if (!(t > 0) || !(I > 0)) return 0;
      const a = 6.75e-7 * I ** 3 - 7.71e-5 * I ** 2 + 1.792e-2 * I + 0.49239;
      const daylight = daylightHours(latitude, MID_MONTH_DAY[monthIndex(i, startMonth)]);
      return 16 * ((10 * t) / I) ** a * (daylight / 12) * (Number(monthDays[i]) / 30);
    });
    return seriesResult(series, out, { note: `Thornthwaite potential evapotranspiration for ${out.length} month(s), in mm per month.`, changes: monthlyET("Thornthwaite (1948)") });
  },

  // Replaces hydro.ETBlaneyCriddle, which computed 0.02 (T + 17.8) × days, with no daylight
  // term. This is the Blaney-Criddle equation as FAO gives it (Doorenbos and Pruitt 1977):
  // ET0 = p (0.46 T + 8) mm/day, where p is the mean daily percentage of the year's daytime
  // hours in that month at the latitude. p needs the latitude, so `latitude` is a new
  // required parameter, with `startMonth` (1 = January, the default). The result is mm per
  // month: the daily value times the month's days, as HydroLang's code had it.
  ETBlaneyCriddle({ params, args, data } = {}, context) {
    const latitude = need(params?.latitude, "latitude");
    const { series, T, monthDays, startMonth } = monthlyInput(data?.temperature, data?.monthDays, params?.startMonth, context, "ETBlaneyCriddle");
    let yearOfDaylight = 0;
    for (let day = 1; day <= 365; day++) yearOfDaylight += daylightHours(latitude, day);
    const out = T.map((t, i) => {
      const p = (100 * daylightHours(latitude, MID_MONTH_DAY[monthIndex(i, startMonth)])) / yearOfDaylight;
      return Math.max(0, p * (0.46 * t + 8)) * monthDays[i];
    });
    return seriesResult(series, out, { note: `Blaney-Criddle reference evapotranspiration for ${out.length} month(s), in mm per month.`, changes: monthlyET("Blaney-Criddle (FAO-24)") });
  },

  // Replaces hydro.ETPriestelyTaylor, which returned 1.26 × netRadiation ÷ latentHeatFlux, a
  // ratio. This is Priestley and Taylor (1972): ET = α Δ/(Δ + γ) (Rn − G)/λ, with α = 1.26,
  // λ = 2.45 MJ/kg, Δ from the temperature and γ = 0.000665 × air pressure. The equation
  // needs the temperature, so the inputs change: `netRadiation` is in MJ/m²/day, as in
  // ETPenmanMontheith, `temperature` (°C) is required, and `soilHeatFlux`, `airPressure`
  // (kPa, 101.3) and `alpha` are optional. `latentHeatFlux` is no longer read.
  ETPriestelyTaylor({ params, args, data } = {}, context) {
    const v: Record<string, any> = {
      netRadiation: data?.netRadiation, temperature: data?.temperature, soilHeatFlux: data?.soilHeatFlux,
      airPressure: params?.airPressure, alpha: params?.alpha,
    };
    const handleOf = storedAt(context, ["airPressure", "alpha"]);
    const alpha = v.alpha === undefined ? 1.26 : need(v.alpha, "alpha");
    const pt = (Rn: number, t: number, G: number, pressure: number): number => {
      const delta = vapourPressureSlope(t);
      const gamma = 0.000665 * pressure;
      return Math.max(0, (alpha * (delta / (delta + gamma)) * (Rn - G)) / 2.45);
    };
    for (const n of ["netRadiation", "temperature"]) if (v[n] === undefined || v[n] === null) throw new Error(`Missing required input: data.${n}.`);
    // Daily series with times, stored ones among them, give a daily series, as for
    // ETPenmanMontheith.
    const daily = dailySeriesInputs("ETPriestelyTaylor", v, PT_UNITS, handleOf);
    if (daily) {
      const { times, at, parents } = daily;
      const out = times.map((_, i) => {
        const [Rn, t] = [at("netRadiation", i), at("temperature", i)];
        const G = v.soilHeatFlux === undefined ? 0 : at("soilHeatFlux", i);
        const pressure = v.airPressure === undefined ? 101.3 : at("airPressure", i);
        return Rn === null || t === null || G === null || pressure === null ? null : pt(Rn, t, G, pressure);
      });
      return seriesResult({ values: out, times, form: "pairs" }, out, {
        note: `Priestley-Taylor evapotranspiration for ${times.length} day(s), in mm per day.`,
        parents,
        changes: { standard_name: "evapotranspiration", cf_standard_name: undefined, units: "mm", method: "Priestley-Taylor (1972)" },
      });
    }
    // Otherwise each input is a number or a list, the lists of one length; a number counts
    // for every day, and lists give a list, as for ETPenmanMontheith.
    const names = ["netRadiation", "temperature", "soilHeatFlux", "airPressure"];
    const lengths = [...new Set(names.filter((n) => Array.isArray(v[n])).map((n) => v[n].length))];
    if (lengths.length > 1) throw new Error(`ETPriestelyTaylor: the lists of inputs must be the same length, not ${lengths.join(" and ")}.`);
    const at = (n: string, i: number, fallback?: number): number => {
      const x = v[n];
      if (x === undefined || x === null) return fallback!;
      return need(Array.isArray(x) ? x[i] : x, n);
    };
    const days = lengths.length ? lengths[0] : 1;
    const out = Array.from({ length: days }, (_, i) => pt(at("netRadiation", i), at("temperature", i), at("soilHeatFlux", i, 0), at("airPressure", i, 101.3)));
    return lengths.length ? out : out[0];
  },

  // ---- infiltration ----

  // Replaces hydro.InfGreenAmpt, whose expression was not the Green-Ampt equation. Green and
  // Ampt (1911), as in Chow, Maidment and Mays (1988, eq. 4.3.6 and 4.3.7): the cumulative
  // infiltration F under ponding solves F = Ks t + ψ Δθ ln(1 + F / (ψ Δθ)), and the rate is
  // f = Ks (1 + ψ Δθ / F), with Δθ = theta_s − theta_i. The result is the rate at time t, as
  // HydroLang documents.
  InfGreenAmpt({ params, args, data } = {}) {
    const Ks = need(params?.Ks, "Ks");
    const psi = need(params.psi, "psi");
    const deficit = need(params.theta_s, "theta_s") - need(params.theta_i, "theta_i");
    const b = psi * deficit;
    if (!(Ks > 0) || !(b > 0)) throw new Error("InfGreenAmpt: Ks, psi and theta_s − theta_i must be above 0.");
    return overTimes(params.t, "InfGreenAmpt", (t) => {
      if (!(t > 0)) throw new Error("InfGreenAmpt: t must be above 0.");
      let F = Ks * t + Math.sqrt(2 * b * Ks * t);
      for (let i = 0; i < 100; i++) {
        const next = Ks * t + b * Math.log(1 + F / b);
        if (Math.abs(next - F) < 1e-12 * Math.max(1, F)) break;
        F = next;
      }
      return Ks * (1 + b / F);
    });
  },

  // Replaces hydro.InfHorton, which computed Ks (1 − fc / Ks)^t. Horton (1939):
  // f = fc + (f0 − fc) e^(−k t). The equation has three parameters, so the inputs change:
  // `f0` (initial rate), `fc` (final rate) and `k` (decay constant). `Ks` is no longer read.
  InfHorton({ params, args, data } = {}) {
    const f0 = need(params?.f0, "f0");
    const fc = need(params.fc, "fc");
    const k = need(params.k, "k");
    return overTimes(params.t, "InfHorton", (t) => {
      if (t < 0) throw new Error("InfHorton: t must be 0 or more.");
      return fc + (f0 - fc) * Math.exp(-k * t);
    });
  },

  // Replaces hydro.InfPhilip, which computed K t / (S + √(S t)). Philip's (1957) two-term
  // equation: f = ½ S t^(−½) + K. S is the sorptivity, in length per square root of time;
  // HydroLang called it a suction head.
  InfPhilip({ params, args, data } = {}) {
    const K = need(params?.Ks, "Ks");
    const S = need(params.S, "S");
    return overTimes(params.t, "InfPhilip", (t) => {
      if (!(t > 0)) throw new Error("InfPhilip: t must be above 0.");
      return 0.5 * S * t ** -0.5 + K;
    });
  },

  // Replaces hydro.InfSmithParlange, which computed K √t. The model of Smith and Parlange
  // (1978) for a soil whose conductivity changes sharply near saturation: the cumulative
  // infiltration F solves K t = F + B (e^(−F/B) − 1), and the rate is
  // f = K e^(F/B) / (e^(F/B) − 1), with B = G Δθ. The model needs the capillary drive and the
  // moisture deficit, so the inputs change: `G`, `theta_i` and `theta_s` are new and required.
  // Wraps hydro.InfKostiakov, which stays HydroLang's: at each of a list of times, as the other
  // infiltration models take them.
  InfKostiakov({ params, args, data } = {}) {
    return overTimes(params?.t, "InfKostiakov", (t) => this.InfKostiakov({ params: { ...params, t }, args, data }));
  },

  InfSmithParlange({ params, args, data } = {}) {
    const K = need(params?.Ks, "Ks");
    const B = need(params.G, "G") * (need(params.theta_s, "theta_s") - need(params.theta_i, "theta_i"));
    if (!(K > 0) || !(B > 0)) throw new Error("InfSmithParlange: Ks, G and theta_s − theta_i must be above 0.");
    return overTimes(params.t, "InfSmithParlange", (t) => {
      if (!(t > 0)) throw new Error("InfSmithParlange: t must be above 0.");
      // K t = F + B (e^(−F/B) − 1) rises with F from −K t at 0, and is above 0 by F = K t + B.
      let lo = 0;
      let hi = K * t + B;
      for (let i = 0; i < 200; i++) {
        const F = (lo + hi) / 2;
        if (F + B * (Math.exp(-F / B) - 1) - K * t < 0) lo = F;
        else hi = F;
      }
      return K / (1 - Math.exp(-(lo + hi) / 2 / B));
    });
  },

  // ---- routing and hydrographs ----

  // Replaces hydro.muskingumCunge. HydroLang's kept its two terms in one cache under one
  // key, so every outflow was K × inflow, and X, Dt and the storage had no effect. This is
  // Muskingum routing with the K and X given (Chow, Maidment and Mays 1988, eq. 8.4.7):
  //   O2 = C1 I2 + C2 I1 + C3 O1,  with D = 2K(1 − X) + Δt,
  //   C1 = (Δt − 2KX)/D,  C2 = (Δt + 2KX)/D,  C3 = (2K(1 − X) − Δt)/D.
  // The first outflow is `initialOutflow` when sent (new), else the outflow that holds
  // `initialStorage` when that is above 0, else the first inflow. Cunge's part of the
  // method, deriving K and X from the channel, is the caller's.
  muskingumCunge({ params, args, data } = {}, context) {
    const K = need(params?.K, "K");
    const X = need(params.X, "X");
    const dt = need(params.dt, "dt");
    const series = seriesIn(data?.inflow, context?.handles["data.inflow"]);
    const inflow = noGaps(series, "muskingumCunge");
    if (!inflow.length) throw new Error("muskingumCunge: data.inflow must be an array of numbers.");
    if (!(K > 0) || !(dt > 0) || X < 0 || X > 0.5) throw new Error("muskingumCunge: K and Dt must be above 0, and X from 0 to 0.5.");
    const D = 2 * K * (1 - X) + dt;
    const [C1, C2, C3] = [(dt - 2 * K * X) / D, (dt + 2 * K * X) / D, (2 * K * (1 - X) - dt) / D];
    const storage = Number(params.initialStorage);
    const first = params.initialOutflow;
    let out = first !== undefined && first !== null ? need(first, "initialOutflow") : storage > 0 ? Math.max(0, (storage / K - X * inflow[0]) / (1 - X)) : inflow[0];
    const outflow = [out];
    for (let i = 1; i < inflow.length; i++) {
      out = C1 * inflow[i] + C2 * inflow[i - 1] + C3 * out;
      outflow.push(out);
    }
    return seriesResult(series, outflow, { note: `Routed by Muskingum, K ${K}, X ${X}, Δt ${dt}.`, changes: { method: `Muskingum routing, K ${K}, X ${X}, Δt ${dt}` } });
  },

  // Replaces hydro.lagAndRoute. HydroLang's read a loop variable after its loop, so it
  // failed with two or more coefficients, and with one it divided the inflow by 1 + lagTime
  // and delayed nothing. Here the inflow is first delayed by `lagTime` time steps (a part of
  // a step is interpolated), then each outflow is the sum of the routing coefficients times
  // the delayed inflow at this step and the steps before. Coefficients that sum to 1 keep
  // the volume.
  lagAndRoute({ params, args, data } = {}, context) {
    const lag = need(params?.lagTime, "lagTime");
    const coefficients = numbers(params.routingCoefficients);
    const series = seriesIn(data?.inflow, context?.handles["data.inflow"]);
    const inflow = noGaps(series, "lagAndRoute");
    if (lag < 0) throw new Error("lagAndRoute: lagTime must be 0 or more.");
    if (!coefficients.length || !inflow.length) throw new Error("lagAndRoute: needs routingCoefficients and data.inflow.");
    const at = (i: number): number => (i < 0 ? 0 : inflow[Math.min(i, inflow.length - 1)]);
    const whole = Math.floor(lag);
    const part = lag - whole;
    const delayed = inflow.map((_, i) => (i - whole < 0 ? 0 : (1 - part) * at(i - whole) + part * (i - whole - 1 < 0 ? 0 : at(i - whole - 1))));
    const outflow = inflow.map((_, i) => coefficients.reduce((sum, c, j) => sum + (i - j >= 0 ? c * delayed[i - j] : 0), 0));
    return seriesResult(series, outflow, { note: `Lagged ${lag} step(s) and routed with ${coefficients.length} coefficient(s).`, changes: { method: `lag and route, lag ${lag} steps` } });
  },

  // Replaces hydro.timeAreaMethod, which returned a running total of inflow × interval ×
  // area. The time-area method (Clark 1945, without his reservoir) convolves the rainfall
  // excess with the time-area histogram: Q(n) = Σ R(m) A(n − m) / Δt. `inflow` is the excess
  // depth in each interval, `areas` the area that drains to the outlet within each
  // successive interval, and `intervals` the interval length, which must be one value. The
  // two arrays need not be the same length any more.
  timeAreaMethod({ params, args, data } = {}, context) {
    const steps = numbers(params?.intervals);
    const series = seriesIn(data?.inflow, context?.handles["data.inflow"]);
    const excess = noGaps(series, "timeAreaMethod");
    const areas = numbers(data?.areas);
    if (!steps.length || !(steps[0] > 0)) throw new Error("timeAreaMethod: params.intervals must be the interval length, above 0.");
    if (steps.some((s) => Math.abs(s - steps[0]) > 1e-9 * steps[0])) throw new Error("timeAreaMethod: the intervals must all be the same length.");
    if (!excess.length || !areas.length) throw new Error("timeAreaMethod: needs data.inflow and data.areas.");
    const flows = convolve(excess, areas).map((v) => v / steps[0]);
    // The hydrograph runs on past the rain by the length of the histogram, at the rain's step.
    return seriesResult(series, flows, {
      times: series.times ? [...series.times, ...timesAfter(series.times, flows.length - excess.length, series.parent?.temporal?.step)] : undefined,
      note: `Time-area hydrograph: ${flows.length} flows, in depth × area ÷ time in the units sent.`,
      changes: { standard_name: "discharge", cf_standard_name: undefined, units: UNKNOWN_UNITS, method: "time-area method" },
    });
  },

  // Replaces hydro.kinematicWaveRouting, in which each outflow was the smaller of the inflow
  // and C √(depth ÷ L). This is the kinematic wave at a constant celerity c,
  // ∂Q/∂t + c ∂Q/∂x = 0, whose solution carries the hydrograph down the reach unchanged: the
  // outflow is the inflow one travel time L/c earlier, interpolated between steps. Before the
  // wave arrives it is `initialOutflow`, or the first inflow. The first version here was an
  // upwind scheme over one cell, which is a linear reservoir: it flattened the peak by 75% where
  // the wave keeps it (found by an independent review, 2026-10-06). `initialDepth` is not read.
  // A full kinematic wave lets the celerity vary with the flow; this one holds it.
  kinematicWaveRouting({ params, args, data } = {}, context) {
    const c = need(params?.C, "C");
    const L = need(params.L, "L");
    const dt = need(params.dt, "dt");
    const series = seriesIn(data?.inflow, context?.handles["data.inflow"]);
    const inflow = noGaps(series, "kinematicWaveRouting");
    if (!inflow.length) throw new Error("kinematicWaveRouting: data.inflow must be an array of numbers.");
    if (!(c > 0) || !(L > 0) || !(dt > 0)) throw new Error("kinematicWaveRouting: C, L and dt must be above 0.");
    const start = params.initialOutflow === undefined ? inflow[0] : need(params.initialOutflow, "initialOutflow");
    // The outflow is the inflow one travel time earlier, read between steps by straight lines.
    const shift = L / c / dt;
    const at = (x: number): number => {
      if (x <= -1) return start;
      if (x < 0) return start + (x + 1) * (inflow[0] - start);
      const i = Math.floor(x);
      return i + 1 < inflow.length ? inflow[i] + (x - i) * (inflow[i + 1] - inflow[i]) : inflow[inflow.length - 1];
    };
    const outflow = inflow.map((_, i) => at(i - shift));
    return seriesResult(series, outflow, {
      note: `Translated by a travel time of ${Number((L / c).toPrecision(6))} (L ÷ C), ${Number(shift.toPrecision(6))} step(s).`,
      changes: { method: `kinematic wave, travel time L/C = ${L / c}` },
    });
  },

  // Replaces hydro.floodhydro. HydroLang's 'obs' dropped the first ordinate of the result
  // and the last of the unit hydrograph, and returned times that did not match the flows;
  // its 'SCS' returned single products, not a convolution, and dropped the first runoff
  // increment. Both now convolve the rainfall excess with the unit hydrograph and add the
  // baseflow: Q(n) = Σ P(m) U(n − m). 'obs' takes the rainfall as the excess. 'SCS' first
  // turns cumulative rainfall P into runoff by the curve number (NRCS):
  // Pe = (P − 0.2 S)² / (P + 0.8 S) once P is above 0.2 S, with S = 1000/CN − 10 inches or
  // 25400/CN − 254 mm. The unit hydrograph must be at the rainfall's time step. Rainfall with
  // date times, a stored series among them, gives a stored hydrograph that runs on past the
  // rain by the length of the unit hydrograph.
  floodhydro({ params, args, data } = {}, context) {
    const [rain, unit] = data ?? [];
    const rainfall = seriesIn(rain, context?.handles["data.0"]);
    if (!Array.isArray(rain) || !Array.isArray(unit) || !Array.isArray(unit[1]) || !rainfall.values.length) {
      throw new Error("floodhydro: data must be [rainfall, unitHydrograph]: the rainfall as a series, the unit hydrograph as two arrays [times, values].");
    }
    const baseflow = params?.baseflow === undefined ? 0 : need(params.baseflow, "baseflow");
    const depths = noGaps(rainfall, "floodhydro");
    if (params?.type === "SCS") unitsMust(rainfall.parent, params?.units === "si" ? "in" : "mm", "floodhydro", "rainfall");
    // The unit hydrograph must be at the rainfall's step: its times in hours, the rain's in hours or as dates.
    const unitTimes: number[] = Array.isArray(unit[0]) ? unit[0].map(Number) : [];
    const rainTimes = rainfall.times ? rainfall.times.map((t) => (typeof t === "number" ? t : parseTime(t) / 3600000)) : [];
    if (unitTimes.length > 1 && rainTimes.length > 1) {
      const unitStep = unitTimes[1] - unitTimes[0];
      const rainStep = rainTimes[1] - rainTimes[0];
      if (Math.abs(unitStep - rainStep) > 1e-6 * Math.abs(rainStep)) {
        throw new Error(`floodhydro: the unit hydrograph is at a step of ${unitStep} and the rainfall at ${rainStep}${typeof rainfall.times![0] === "number" ? "" : " hours"}; they must match.`);
      }
    }
    let excess = depths;
    if (params?.type === "SCS") {
      const cn = need(args.cn, "cn");
      if (!(cn > 0) || cn > 100) throw new Error("floodhydro: cn must be above 0 and at most 100.");
      if (params.units !== "si" && params.units !== "m") throw new Error("floodhydro: units must be 'si' (inches) or 'm' (mm).");
      const S = params.units === "si" ? 1000 / cn - 10 : 25400 / cn - 254;
      let P = 0;
      let before = 0;
      excess = depths.map((d) => {
        P += d;
        const runoff = P > 0.2 * S ? (P - 0.2 * S) ** 2 / (P + 0.8 * S) : 0;
        const increment = runoff - before;
        before = runoff;
        return increment;
      });
    } else if (params?.type !== "obs") {
      throw new Error("floodhydro: type must be 'obs' or 'SCS'.");
    }
    const flows = convolve(excess, unit[1].map(Number)).map((q) => q + baseflow);
    if (rainfall.times && (rainfall.parent || typeof rainfall.times[0] === "string")) {
      return seriesResult(rainfall, flows, {
        times: [...rainfall.times, ...timesAfter(rainfall.times, flows.length - depths.length, rainfall.parent?.temporal?.step)],
        note: `Flood hydrograph: ${flows.length} flows, in the unit hydrograph's flow units per unit depth times the rain's depth.`,
        changes: { standard_name: "discharge", cf_standard_name: undefined, units: UNKNOWN_UNITS, method: `unit hydrograph convolution ('${params?.type}')` },
      });
    }
    // Numeric times, from pairs or from two arrays: the flows continue at their step.
    const times = rainfall.times ? rainfall.times.map(Number) : [];
    const t0 = times.length ? times[0] : 0;
    const step = times.length > 1 ? times[1] - times[0] : params?.timestep === undefined ? 1 : Number(params.timestep);
    const numeric = Number.isFinite(t0) && Number.isFinite(step);
    return [flows.map((_, i) => (numeric ? t0 + i * step : i)), flows];
  },

  // ---- hyetographs and ratings from series ----

  // Replaces hydro.hyetogen for a rainfall series. HydroLang's flattened the data, so a series
  // with times mixed its times into the depths; plain depths it divided by the time step, as
  // this does. A series with times comes back as a series of intensities on the same times,
  // a stored one as a stored series of the precipitation rate, with the time step taken from
  // it when none is sent. With no data HydroLang's own function makes its bell-shaped storm.
  hyetogen({ params, args, data } = {}, context) {
    if (data === undefined || data === null || (Array.isArray(data) && !data.length)) {
      if (!(Number(params?.intensity) > 0) || !(Number(params?.duration) > 0)) throw new Error("hyetogen: send the rainfall depths as data, or params.intensity, params.duration and params.timestep for a design storm.");
      return this.hyetogen({ params, args, data });
    }
    const series = seriesIn(data, context?.handles.data);
    const stored = series.parent?.temporal?.step ? stepSeconds(series.parent.temporal.step) : null;
    const timestep = params?.timestep === undefined && stored ? stored / 3600 : need(params?.timestep, "params.timestep");
    if (!(timestep > 0)) throw new Error("hyetogen: timestep must be above 0, in hours.");
    const intensity = series.values.map((v) => (v === null ? null : v / timestep));
    if (!series.times) return { hyetograph: intensity, timestep };
    const rate = series.parent?.units ? `${series.parent.units}/h` : null;
    return seriesResult(series, intensity, {
      note: `Intensities: each depth divided by the ${timestep}-hour step.`,
      changes: { standard_name: "precipitation_rate", cf_standard_name: undefined, units: rate && isKnownUnit(rate) ? rate : UNKNOWN_UNITS, method: "hyetograph: depth ÷ time step" },
    });
  },

  // Replaces hydro.stageDischarge for two series. A gauge's stage and discharge come as two
  // series; they are paired on their times here and handed to HydroLang's own fit, which takes
  // [stage, discharge] pairs. Anything else goes to HydroLang's function as it came.
  stageDischarge({ params, args, data } = {}, context) {
    // Two lists of numbers of one length, longer than 2, are [stages, discharges], not two pairs.
    const numbersOnly = (x: unknown): x is unknown[] => Array.isArray(x) && x.every((v) => typeof v === "number" || v === null);
    if (Array.isArray(data) && data.length === 2 && numbersOnly(data[0]) && numbersOnly(data[1]) && data[0].length === data[1].length && data[0].length > 2) {
      return this.stageDischarge({ params, args, data: data[0].map((h, i) => [h, (data[1] as unknown[])[i]]) });
    }
    if (Array.isArray(data) && data.length === 2) {
      const [stage, flow] = [seriesIn(data[0], context?.handles["data.0"]), seriesIn(data[1], context?.handles["data.1"])];
      if (stage.times && flow.times && typeof stage.times[0] === "string" && typeof flow.times[0] === "string") {
        const { columns } = joinOnTime([stage, flow]);
        const pairs = columns[0].map((h, i) => [h, columns[1][i]]).filter(([h, q]) => h !== null && q !== null);
        if (!pairs.length) throw new Error("stageDischarge: the stage and the discharge have no time in common.");
        return this.stageDischarge({ params, args, data: pairs });
      }
    }
    return this.stageDischarge({ params, args, data });
  },

  // ---- groundwater ----

  // Replaces hydro.staticGround1d, which built its vectors as one-row matrices, so the
  // solver saw one unknown and the result was one number. Steady flow along a line:
  // K h'' + w(x) = 0 with w(x) = w0 + w1 x, a flux q0 entering at x = 0 and a fixed head hL
  // at x = length, by second-order finite differences. The result is the head at each node.
  // HydroLang read a flux at both ends, which leaves the heads undetermined; `qL` is no
  // longer read, and `hL`, which it read and did not use, fixes the head.
  staticGround1d({ params, args, data } = {}) {
    const length = need(params?.length, "length");
    const k = need(params.k, "k");
    const nodes = Math.round(need(params.nodes, "nodes"));
    if (nodes < 3) throw new Error("staticGround1d: needs at least 3 nodes.");
    if (!(k > 0) || !(length > 0)) throw new Error("staticGround1d: k and length must be above 0.");
    const [w0, w1, q0, hL] = [Number(args?.w0 || 0), Number(args?.w1 || 0), Number(args?.q0 || 0), Number(args?.hL || 0)];
    const dx = length / (nodes - 1);
    const c = k / (dx * dx);
    const lower = new Array(nodes).fill(-c);
    const diag = new Array(nodes).fill(2 * c);
    const upper = new Array(nodes).fill(-c);
    const rhs = Array.from({ length: nodes }, (_, i) => w0 + w1 * i * dx);
    // x = 0: the flux fixes the slope, −K h' = q0, through a mirrored node.
    upper[0] = -2 * c;
    rhs[0] += (2 * q0) / dx;
    // x = length: the head is given.
    lower[nodes - 1] = 0;
    diag[nodes - 1] = 1;
    upper[nodes - 1] = 0;
    rhs[nodes - 1] = hL;
    return tridiagonal(lower, diag, upper, rhs);
  },

  // Replaces hydro.dynamicGround1D, which returned NaN at every node. Transient flow along a
  // line in a confined aquifer, S ∂h/∂t = K ∂²h/∂x², with the head held at h0 at x = 0 and at
  // hL at x = length, starting from hL everywhere, by the Crank-Nicolson scheme. S is `Ss`
  // when it is above 0, else `Sy`. The result is the head at each node after time T.
  // `phi`, `q0` and `qL`, which HydroLang read, are not used: the boundaries are heads.
  dynamicGround1D({ params, args, data } = {}) {
    const length = need(params?.length, "length");
    const nodes = Math.round(need(params.nodes, "nodes"));
    const k = need(params.k, "k");
    const dt = need(args?.dt, "dt");
    const T = need(args.T, "T");
    const h0 = need(args.h0, "h0");
    const hL = need(args.hL, "hL");
    // The diffusivity is K / Ss for a confined aquifer, and K b / Sy for an unconfined one of
    // saturated thickness b. K / Sy alone, as this had it, is short by the factor b.
    const confined = Number(args.Ss) > 0;
    const thickness = args.thickness === undefined ? NaN : Number(args.thickness);
    if (!confined && Number(args.Sy) > 0 && !(thickness > 0)) throw new Error("dynamicGround1D: with Sy, send args.thickness, the saturated thickness, in the length unit of k.");
    const storage = confined ? Number(args.Ss) : Number(args.Sy) / thickness;
    if (nodes < 3) throw new Error("dynamicGround1D: needs at least 3 nodes.");
    if (!(storage > 0)) throw new Error("dynamicGround1D: needs Ss, or Sy with thickness, above 0.");
    if (!(k > 0) || !(length > 0) || !(dt > 0)) throw new Error("dynamicGround1D: k, length and dt must be above 0.");
    const dx = length / (nodes - 1);
    const r = (k * dt) / (storage * dx * dx);
    let h: number[] = new Array(nodes).fill(hL);
    h[0] = h0;
    const lower = new Array(nodes).fill(-r / 2);
    const diag = new Array(nodes).fill(1 + r);
    const upper = new Array(nodes).fill(-r / 2);
    [lower[0], diag[0], upper[0]] = [0, 1, 0];
    [lower[nodes - 1], diag[nodes - 1], upper[nodes - 1]] = [0, 1, 0];
    for (let step = 0; step < Math.round(T / dt); step++) {
      const rhs = h.map((v, i) => (i === 0 ? h0 : i === nodes - 1 ? hL : (1 - r) * v + (r / 2) * (h[i - 1] + h[i + 1])));
      h = tridiagonal(lower, diag, upper, rhs);
    }
    return h;
  },

  // ---- rainfall-runoff (this took over from the run_hydrologic_model tool) ----

  // Replaces hydro.bucketmodel: the same equations, in ../lib/bucket.ts, with HydroLang's
  // faults corrected. HydroLang scaled each land use's starting soil water by its fraction
  // and then weighted the output by the fraction again; it let the soil water go negative
  // under evaporation, so the water balance did not close; it divided a baseflow in m³/s by
  // 86,400 and added it as mm; and it took land-use fractions that do not sum to 1. Here
  // everything is mm per time step, the baseflow is added once, the fractions must sum to 1,
  // and with none sent the catchment is grassland. Runoff from a stored rainfall series is a
  // stored series on the same times.
  bucketmodel({ params, args, data } = {}, context) {
    unitsMust(context?.handles["data.rainfall"], "mm", "bucketmodel", "rainfall");
    unitsMust(context?.handles["data.evaporation"], "mm", "bucketmodel", "evaporation");
    const rain = readSeries(data?.rainfall);
    const rainfall = (rain.values ?? []).map(Number);
    const evaporation = data?.evaporation === undefined || data?.evaporation === null ? new Array(rainfall.length).fill(0) : (readSeries(data.evaporation).values ?? []).map(Number);
    const sent = { agriculture: args?.agriculture, barerock: args?.barerock, grassland: args?.grassland, forest: args?.forest, urban: args?.urban };
    const given = Object.fromEntries(Object.entries(sent).filter(([, v]) => v !== undefined && v !== null).map(([use, v]) => [use, Number(v)]));
    const landuse = Object.keys(given).length ? given : { grassland: 1 };
    const input = {
      rainfall,
      evaporation,
      landuse,
      infiltration: params?.infiltration === undefined ? 0.3 : Number(params.infiltration),
      baseflow: params?.baseflow === undefined ? 0 : Number(params.baseflow),
    };
    const problem = bucketProblem(input);
    if (problem) throw new Error(problem);
    const { runoff, balance } = runBucket(input);

    // The runoff takes its time axis from the rainfall it was forced with. Rainfall with no
    // times has none to give, and the result is then a list of values, stored as a table.
    const timed = rain.form === "pairs" && rain.times;
    const parent = context?.handles["data.rainfall"];
    const what = { units: "mm", standard_name: "runoff", cf_standard_name: "surface_runoff_amount", method: BUCKET_METHOD, forceHandle: true };
    const mm = (v: number): string => `${Math.round(v * 100) / 100}`;
    return outcome(timed ? runoff.map((v, i) => [rain.times![i], v]) : runoff, {
      meta: parent && timed ? deriveMeta(parent, { kind: "timeseries", ...what }) : { kind: "table", ...what },
      note:
        `Ran the bucket model over ${rainfall.length} steps: runoff in mm. Water balance (mm, area-weighted): rain ${mm(balance.rain)}, ` +
        `evaporated ${mm(balance.evaporation)}, runoff ${mm(balance.runoff)} + baseflow ${mm(balance.baseflow)}, ` +
        `soil water ${mm(balance.startStorage)} → ${mm(balance.endStorage)}.` +
        (timed ? "" : " The rainfall carried no times, so the runoff is a list of values; send a stored rainfall series to get a series on its times."),
      structured: { balance },
    });
  },
  // ---- functions that ran and gave a wrong number ----

  // Replaces hydro.spiCompute. HydroLang's normal quantile was written for the upper half of
  // the distribution and only had its sign flipped for the lower, so a dry window came out at
  // about +1.3 to +1.7 and the index never went below zero: drought could not be told from
  // wet. It also returned all zeros when it could not fit, and scored a window with no rain
  // 0, the value of a normal one.
  //
  // The index of McKee, Doesken and Kleist (1993): rolling sums over `scale` values, a gamma
  // distribution fitted to the sums that have rain (Thom's approximation to maximum
  // likelihood), a window with no rain given the share of such windows as its probability
  // (H = q + (1 − q) G), and the probability turned into a standard normal value. With
  // `period` one distribution is fitted for each position in the cycle, as the index is
  // defined for monthly data; without it one is fitted to all windows, as HydroLang's did.
  // Each value sits on the last time of its window. A stored series comes back as a stored
  // series of the index, which has no units.
  spiCompute({ params, args, data } = {}, context) {
    const scale = params?.scale === undefined ? 12 : Number(params.scale);
    const period = params?.period === undefined ? 1 : Number(params.period);
    if (!Number.isInteger(scale) || scale < 1) throw new Error("spiCompute: scale must be a whole number of 1 or more.");
    if (!Number.isInteger(period) || period < 1) throw new Error("spiCompute: period must be a whole number of 1 or more.");
    const series = readSeries(data);
    const rain = (series.values ?? []).map((v) => (v === null || v === undefined ? NaN : Number(v)));
    if (rain.some((v) => !Number.isFinite(v))) throw new Error("spiCompute: the series has missing values, and a rolling sum over one means nothing. Fill them first (hydrolang:analyze.stats.gapremoval).");
    const count = rain.length - scale + 1;
    if (count < 1) throw new Error(`spiCompute: ${rain.length} values is fewer than the scale of ${scale}.`);

    const sums: number[] = new Array(count);
    let running = 0;
    for (let i = 0; i < rain.length; i++) {
      running += Math.max(0, rain[i]);
      if (i >= scale) running -= Math.max(0, rain[i - scale]);
      if (i >= scale - 1) sums[i - scale + 1] = running;
    }

    const tiny = 1e-6;
    const fits = Array.from({ length: period }, (_, position) => {
      const group = sums.filter((_, i) => i % period === position);
      const wet = group.filter((x) => x > tiny);
      if (wet.length < 10) {
        throw new Error(
          `spiCompute: ${wet.length} window(s) with rain${period > 1 ? ` at position ${position + 1} of the cycle` : ""} is too few to fit a distribution to; 10 is the least, and 30 years is the usual record.`
        );
      }
      const mean = wet.reduce((s, x) => s + x, 0) / wet.length;
      const a = Math.log(mean) - wet.reduce((s, x) => s + Math.log(x), 0) / wet.length;
      if (!(a > 0)) throw new Error("spiCompute: every window has the same total, so there is nothing to standardize.");
      const shape = (1 + Math.sqrt(1 + (4 * a) / 3)) / (4 * a);
      return { shape, scale: mean / shape, dry: 1 - wet.length / group.length };
    });
    const index = sums.map((x, i) => {
      const fit = fits[i % period];
      const h = fit.dry + (1 - fit.dry) * (x > tiny ? gammaP(fit.shape, x / fit.scale) : 0);
      return normalInv(Math.min(1 - tiny, Math.max(tiny, h)));
    });
    if (!series.times || series.form === "values") return index;
    const times = series.times.slice(scale - 1);
    const parent = context?.handles.data;
    return outcome(series.form === "pairs" ? times.map((t, i) => [t, index[i]]) : [times, index], {
      note: `SPI-${scale}${period > 1 ? ` with one distribution for each of ${period} positions in the cycle` : ""}: ${index.length} values, each on the last time of its window.`,
      meta:
        parent?.kind === "timeseries" && parent.temporal
          ? deriveMeta(parent, {
              kind: "timeseries",
              standard_name: "standardized_precipitation_index",
              cf_standard_name: undefined,
              units: "1",
              temporal: { ...parent.temporal, start: String(times[0]) },
              method: `SPI-${scale} (McKee and others 1993)`,
              forceHandle: true,
            })
          : undefined,
    });
  },

  // Replaces hydro.syntheticalc. Three faults in HydroLang's:
  //  - 'SCS' with metric units put metres and millimetres into the lag equation, which is
  //    written for feet and inches: 4.1 h for a basin that gives 1.3 h in feet.
  //  - 'kerby-kirpich' had Kerby's two coefficients on the wrong unit systems, lost the flow
  //    length from the overland time to a misplaced bracket, and added that time in minutes
  //    to a channel time in hours.
  //  - 'kerby' in US units used another equation from the metric one, and gave half the time.
  //
  // NRCS lag equation (NEH part 630, ch. 15): L = l^0.8 (S + 1)^0.7 / (1900 Y^0.5) hours, l in
  // feet, S in inches, Y in percent; Tc = L / 0.6. Kerby for overland flow and Kirpich for
  // channel flow as Roussel and others (2005) give them: t = K (l N)^0.467 S^−0.235 and
  // t = K l^0.770 S^−0.385 minutes, with K = 0.828 and 0.0078 for feet, 1.44 and 0.0195 for
  // metres, and S as a ratio. The overland length and slope can be given apart from the
  // channel's (args.overlandLength, args.overlandSlope).
  syntheticalc({ params, args, data } = {}) {
    const type = params?.type;
    const unit = params?.units;
    if (unit !== "si" && unit !== "m") throw new Error("syntheticalc: unit must be 'si' (US customary: feet, inches) or 'm' (metric).");
    const metric = unit === "m";
    const length = need(args?.l, "args.l");
    const percent = need(args?.slope, "args.slope");
    if (!(length > 0) || !(percent > 0)) throw new Error("syntheticalc: the flow length and the slope must be above 0.");
    const kerby = (l: number, retardance: number, slope: number): number => (metric ? 1.44 : 0.828) * (l * retardance) ** 0.467 * slope ** -0.235;

    if (type === "SCS") {
      const cn = need(args?.cn, "args.cn");
      if (!(cn > 0 && cn <= 100)) throw new Error("syntheticalc: the curve number must be above 0 and at most 100.");
      const retention = metric ? 25400 / cn - 254 : 1000 / cn - 10;
      const feet = metric ? length / 0.3048 : length;
      const inches = metric ? retention / 25.4 : retention;
      const lag = (feet ** 0.8 * (inches + 1) ** 0.7) / (1900 * Math.sqrt(percent));
      return { MaxRetention: retention, TimeConc: lag / 0.6, TimePeak: (0.7 * lag) / 0.6, LagTime: lag };
    }
    if (type === "kerby-kirpich") {
      const overlandLength = args?.overlandLength === undefined ? length : need(args.overlandLength, "args.overlandLength");
      const overlandPercent = args?.overlandSlope === undefined ? percent : need(args.overlandSlope, "args.overlandSlope");
      const overland = kerby(overlandLength, need(args?.N, "args.N"), overlandPercent / 100) / 60;
      const channel = ((metric ? 0.0195 : 0.0078) * length ** 0.77 * (percent / 100) ** -0.385) / 60;
      const tc = overland + channel;
      return { TimeConc: tc, TimePeak: 0.7 * tc, LagTime: 0.6 * tc, OverlandTime: overland, ChannelTime: channel };
    }
    if (type === "kerby") {
      const tc = kerby(length, need(args?.manning, "args.manning"), percent / 100) / 60;
      return { TimeConc: tc, TimePeak: 0.7 * tc, LagTime: 0.6 * tc };
    }
    throw new Error("syntheticalc: type must be 'SCS', 'kerby-kirpich' or 'kerby'.");
  },

  // Replaces hydro.dimunithydro. For 'lp3' HydroLang's rounded outside its conversion to a
  // number, so the flow ratios came back as text ("0.368"), which nothing downstream can
  // scale. They are numbers. The three shapes are otherwise HydroLang's.
  dimunithydro({ params, args, data } = {}) {
    const step = need(params?.timestep, "params.timestep");
    const last = need(params?.numhours, "params.numhours");
    if (!(step > 0) || !(last > 0)) throw new Error("dimunithydro: timeStep and numhours must be above 0.");
    const count = Math.round(last / step) + 1;
    // As many steps as the memory holds (until 2026-10-15 at most 100,000).
    fitsInMemory(count * 64, `dimunithydro's ${count} steps`, "a longer timestep or fewer hours");
    const ratios: number[] = new Array(count).fill(0);
    for (let i = 1; i < count; i++) ratios[i] = Number((i * step).toFixed(6));
    const round = (v: number): number => Number(v.toFixed(3));
    const type = params?.type;

    if (type === "gamma") {
      const shapes: Record<number, number> = { 101: 0.26, 238: 1, 349: 2, 433: 3, 484: 3.7, 504: 4, 566: 5 };
      const m = shapes[Number(args?.prf)];
      if (m === undefined) throw new Error("dimunithydro: prf must be one of 101, 238, 349, 433, 484, 504, 566.");
      return [ratios, ratios.map((t, i) => (i === 0 ? 0 : round(Math.exp(m) * t ** m * Math.exp(-m * t))))];
    }
    if (type === "lp3") {
      const lambda = need(args?.lambda, "args.lambda");
      const tpeak = need(args?.tpeak, "args.tpeak");
      return [ratios, ratios.map((t, i) => (i === 0 ? 0 : round((1 / lambda) * (1.5 * (t / tpeak)) ** lambda * Math.exp(-((t / tpeak) ** lambda) * 1.5))))];
    }
    if (type === "weibull") {
      const alpha = need(args?.alpha, "args.alpha");
      const beta = need(args?.beta, "args.beta");
      const t0 = need(args?.t0, "args.t0");
      const c1 = (beta / alpha) * Math.exp(-((t0 / alpha) ** beta));
      const flows = ratios.map((t, i) => (i === 0 ? 0 : c1 * Math.exp(-(((t - t0) / alpha) ** beta)) * (Math.exp((beta / alpha) * t) - Math.exp((beta / alpha) * ratios[i - 1]))));
      return [ratios, flows];
    }
    throw new Error("dimunithydro: type must be 'gamma', 'lp3' or 'weibull'.");
  },

  // Replaces hydro.unithydrocons. Its 'obs' type, a unit hydrograph from an observed one, was
  // not usable: the runoff depth divided a volume in ft³ by an area in square miles, was
  // rounded to a whole number and then divided into ordinates that were rounded too (all 0
  // in a test), and the result came back in reverse order. It also took a flow under the
  // baseflow as runoff, by its absolute value.
  //
  // Now: the direct runoff is the flow above the baseflow; its volume over the basin area is
  // the runoff depth; each ordinate is the direct runoff divided by that depth (Chow,
  // Maidment and Mays 1988, §7.4). 'dim' scales a dimensionless hydrograph as before
  // (qp = peak factor × area ÷ tp, tp = ΔD/2 + 0.6 Tc with ΔD = 0.133 Tc). For 'obs', the
  // flood may also be a flow series with times, a stored one among them: its times become
  // hours from its start.
  unithydrocons({ params, args, data } = {}, context) {
    const area = need(params?.drainagearea, "params.drainagearea");
    const units = params?.units;
    if (units !== "si" && units !== "m") throw new Error("unithydrocons: units must be 'si' (US customary) or 'm' (metric).");
    if (!(area > 0)) throw new Error("unithydrocons: the drainage area must be above 0.");
    if (params?.type === "obs" && isTimed(data)) {
      unitsMust(context?.handles.data, units === "si" ? "ft3/s" : "m3/s", "unithydrocons", "flood");
      const flood = seriesIn(data, context?.handles.data);
      const flows = noGaps(flood, "unithydrocons");
      const start = parseTime(flood.times![0]);
      data = [flood.times!.map((t) => (parseTime(t) - start) / 3600000), flows];
    }
    if (!Array.isArray(data) || data.length < 2 || !Array.isArray(data[0]) || !Array.isArray(data[1]) || data[0].length !== data[1].length) {
      throw new Error("unithydrocons: data must be two arrays of the same length, [times or time ratios, flows or flow ratios].");
    }
    const first: number[] = data[0].map(Number);
    const second: number[] = data[1].map(Number);
    if (first.concat(second).some((v) => !Number.isFinite(v))) throw new Error("unithydrocons: data must be [times, flows], two lists of numbers; for 'obs' the flood may instead be one flow series with times, or its handle.");

    if (params?.type === "dim") {
      const peak = need(args?.peak, "args.peak");
      const tc = need(args?.tconcentration, "args.tconcentration");
      const tp = Number((tc * 0.133).toFixed(3)) / 2 + 0.6 * tc;
      const qp = (peak * area) / tp;
      return [first.map((t) => Number((t * tp).toFixed(3))), second.map((q) => Number((q * qp).toFixed(3)))];
    }
    if (params?.type === "obs") {
      const baseflow = params?.baseflow === undefined ? 0 : Number(params.baseflow);
      if (first.length < 2) throw new Error("unithydrocons: an observed hydrograph needs at least 2 points.");
      const step = first[1] - first[0];
      if (!(step > 0) || first.some((t, i) => i > 0 && Math.abs(t - first[i - 1] - step) > 1e-6 * step)) {
        throw new Error("unithydrocons: the times of an observed hydrograph must rise by one regular step, in hours.");
      }
      const direct = second.map((q) => Math.max(0, q - baseflow));
      const volume = direct.reduce((s, q) => s + q, 0) * step * 3600;
      // ft³ over mi² as inches, or m³ over km² as cm.
      const depth = units === "si" ? (volume / (area * 5280 ** 2)) * 12 : (volume / (area * 1e6)) * 100;
      if (!(depth > 0)) throw new Error("unithydrocons: no flow is above the baseflow, so there is no direct runoff to make a unit hydrograph from.");
      return { unithydro: [first, direct.map((q) => q / depth)], totalvol: depth };
    }
    throw new Error("unithydrocons: type must be 'dim' or 'obs'.");
  },

  // Replaces hydro.detectPrecipEvents. For an event still running when the series ends,
  // HydroLang's gave an endIndex one past the last value, and so no end date. It also read
  // one series with times only when it was wrapped in another array, and not as [time, value]
  // pairs, which is how a stored series arrives. The rule is HydroLang's: an event starts at a
  // value at or above the threshold and ends before `dryGap` consecutive values below it.
  detectPrecipEvents({ params, args, data } = {}) {
    const threshold = args?.threshold === undefined ? 10 : Number(args.threshold);
    const dryGap = args?.dryGap === undefined ? 2 : Number(args.dryGap);
    const responseWindow = args?.responseWindow === undefined ? 5 : Number(args.responseWindow);
    if (!Number.isInteger(dryGap) || dryGap < 1) throw new Error("detectPrecipEvents: dryGap must be a whole number of 1 or more.");
    const [rain, flow] = oneOrTwoSeries(data, "detectPrecipEvents");
    const values = (rain.values ?? []).map((v) => (v === null || v === undefined ? NaN : Number(v)));
    const label = (times: unknown[] | null, i: number): unknown => (times ? times[i] : `day${i}`);

    const events: Record<string, unknown>[] = [];
    let i = 0;
    while (i < values.length) {
      if (!(values[i] >= threshold)) {
        i++;
        continue;
      }
      let end = i + 1;
      let dry = 0;
      let closed = false;
      while (end < values.length) {
        if (values[end] >= threshold) dry = 0;
        else if (++dry >= dryGap) {
          closed = true;
          break;
        }
        end++;
      }
      // `end` is the value that closed the event, or one past the series when nothing did.
      const last = (closed ? end : end - 1) - dry;
      const event: Record<string, unknown> = { startIndex: i, endIndex: last, startDate: label(rain.times, i), endDate: label(rain.times, last), precip: values.slice(i, last + 1) };
      if (flow?.values?.length) {
        event.streamflowWindow = flow.values.slice(i, i + responseWindow);
        event.streamflowDates = Array.from({ length: (event.streamflowWindow as unknown[]).length }, (_, k) => label(flow.times, i + k));
      }
      events.push(event);
      i = last + 1;
    }
    return events;
  },

  // Replaces hydro.analyzeEvent. HydroLang's dated the rainfall from 1 January 2000 by its
  // position, whatever the real dates were, so with `streamTimes` the lag ran from a year-2000
  // date to a real one: 8,461 days in a test. Rainfall and streamflow are on the same time
  // steps, so both are dated from the same times: `streamTimes`, or the times of a streamflow
  // series that has them. Without times a step counts as a day from 2000-01-01, as before.
  analyzeEvent({ params, args, data } = {}) {
    if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error("analyzeEvent: data must be [events, streamflow].");
    const events: any[] = data[0];
    const series = readSeries(data[1]);
    const flows = (series.values ?? []).map((v) => (v === null || v === undefined ? NaN : Number(v)));
    if (!flows.length) throw new Error("analyzeEvent: no streamflow.");
    const sent = Array.isArray(args?.streamTimes) && args.streamTimes.length ? args.streamTimes : null;
    const times: unknown[] | null = sent ?? (series.form === "values" ? null : series.times);
    const buffer = args?.bufferDays === undefined ? 10 : Number(args.bufferDays);
    let threshold = args?.baseflowThreshold === undefined || args?.baseflowThreshold === null ? null : Number(args.baseflowThreshold);
    if (threshold === null) {
      const sorted = flows.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
      threshold = args?.estimateBaseflow === false ? 0 : sorted[Math.floor(0.1 * sorted.length)];
    }

    const day = 86400000;
    const at = (i: number): number => (times ? parseTime(times[i]) : Date.UTC(2000, 0, 1 + i));
    const iso = (ms: number | null): string | null => (ms !== null && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
    const days = (from: number | null, to: number | null): number | null => (from !== null && to !== null && Number.isFinite(from) && Number.isFinite(to) ? (to - from) / day : null);

    const results: Record<"lagTimeDays" | "runoffRatio" | "recessionDurationDays" | "peakFlowDate" | "precipCenterMassDate" | "maxPrecip", number | string | null>[] = [];
    for (const event of events) {
      const { startIndex, endIndex, precip } = event ?? {};
      if (startIndex == null || endIndex == null || !Array.isArray(precip)) continue;
      const last = Math.min(flows.length - 1, endIndex + buffer);
      const total = precip.reduce((s: number, p: number) => s + p, 0);
      const centre = total > 0 ? precip.reduce((s: number, p: number, i: number) => s + at(startIndex + i) * p, 0) / total : null;

      let peak = -1;
      for (let i = startIndex; i <= last; i++) if (Number.isFinite(flows[i]) && (peak < 0 || flows[i] > flows[peak])) peak = i;
      let runoff = 0;
      for (let i = startIndex; i <= last; i++) if (Number.isFinite(flows[i])) runoff += Math.max(0, flows[i] - threshold);
      // The recession ends at the first flow back within 5% of the baseflow, or with the window.
      let ended: number | null = null;
      if (peak >= 0) {
        for (let i = peak + 1; i <= last && ended === null; i++) if (flows[i] <= threshold * 1.05) ended = i;
        if (ended === null && last > peak) ended = last;
      }
      results.push({
        lagTimeDays: peak >= 0 ? days(centre, at(peak)) : null,
        runoffRatio: total > 0 ? runoff / total : null,
        recessionDurationDays: ended !== null ? days(at(peak), at(ended)) : null,
        peakFlowDate: peak >= 0 ? iso(at(peak)) : null,
        precipCenterMassDate: iso(centre),
        maxPrecip: Math.max(...precip),
      });
    }

    const spread = (key: "lagTimeDays" | "runoffRatio" | "recessionDurationDays"): { avg: number | null; min: number | null; max: number | null } => {
      const vals = results.map((r) => r[key]).filter((v): v is number => typeof v === "number");
      if (!vals.length) return { avg: null, min: null, max: null };
      return { avg: vals.reduce((a, b) => a + b, 0) / vals.length, min: Math.min(...vals), max: Math.max(...vals) };
    };
    return {
      results,
      averages: { lagTimeDays: spread("lagTimeDays"), runoffRatio: spread("runoffRatio"), recessionDurationDays: spread("recessionDurationDays"), totalEvents: results.length },
    };
  },

  // Replaces hydro.darcysLaw. For an unconfined aquifer HydroLang's multiplied the flow by the
  // porosity, which Darcy's law does not contain, and took the porosity as 0 when none was
  // sent, so the flow was 0. The flow per unit width is conductivity × gradient × saturated
  // thickness for both aquifer types. HydroLang's 'dynamic' added storage coefficient × change
  // in thickness, a length, to that flow; it is refused (an independent review, 2026-10-06).
  darcysLaw({ params, args, data } = {}) {
    const type = params?.aquiferType;
    if (type === "dynamic") throw new Error("darcysLaw: 'dynamic' added a storage term, in length, to a flow per unit width, in length² per time; it is not computed. Use 'confined' or 'unconfined'.");
    if (type !== "confined" && type !== "unconfined") throw new Error("darcysLaw: aquiferType must be 'confined' or 'unconfined'.");
    const conductivity = need(params?.hydraulicConductivity, "params.hydraulicConductivity");
    if (!Array.isArray(data?.hydraulicGradients) || !Array.isArray(data?.aquiferThickness) || data.hydraulicGradients.length !== data.aquiferThickness.length) {
      throw new Error("darcysLaw: data needs hydraulicGradients and aquiferThickness, two arrays of the same length.");
    }
    const gradients = asArray(data.hydraulicGradients);
    const thickness = asArray(data.aquiferThickness);
    return gradients.map((gradient, i) => conductivity * gradient * thickness[i]);
  },

  // Replaces hydro.calculate_tds. HydroLang's multiplied the conductivity by the factor and
  // by the temperature: 16,250 where 0.65 × 1,000 µS/cm is 650. Total dissolved solids are
  // the factor times the conductivity at 25 °C. A temperature is used for what it is for:
  // when one is sent, each reading is first brought to 25 °C at 2% per degree, as
  // hydro.compensate_ec does with a factor of 0.02.
  calculate_tds({ params, args, data } = {}) {
    const factor = need(params?.conductivity_factor, "params.conductivity_factor");
    if (!Array.isArray(data?.sensor_reading)) throw new Error("calculate_tds: data.sensor_reading must be an array of conductivity readings.");
    const readings = asArray(data.sensor_reading);
    const temperature = data.temperature === undefined || data.temperature === null ? null : asArray(data.temperature);
    if (temperature && temperature.length !== readings.length) throw new Error("calculate_tds: temperature needs one value per reading.");
    return readings.map((reading, i) => factor * (temperature ? reading / (1 + 0.02 * (temperature[i] - 25)) : reading));
  },
  // ---- interception ----

  // Replaces hydro.rainfallInterceptionModel. HydroLang's was the smaller of the rainfall and
  // canopy storage × a coefficient, which is no published model. These are the published ones,
  // chosen by params.model. Five give the loss of a storm from its depth:
  //   'merriam'      Merriam (1960), with canopy cover: c [S (1 − e^(−P/S)) + E t]
  //                  (Kozak and others 2007, eq. 13 to 15)
  //   'aston'        Aston (1979), as LISEM uses it: S (1 − e^(−k P/S)), k = 0.046 LAI, and
  //                  S = 0.935 + 0.498 LAI − 0.00575 LAI² when none is sent (von
  //                  Hoyningen-Huene 1981; De Roo and others 1996, eq. 1 and 2)
  //   'gash'         Gash (1979): c P for a storm under P' = −(S/e) ln(1 − e/c), and
  //                  c P' + e (P − P') above it, with c = 1 − p − pt the share of rain that
  //                  strikes the canopy and e the mean evaporation rate over the mean rainfall
  //                  rate, per unit ground (Schellekens and others 1999, Table 1 and eq. 10)
  //   'gash-sparse'  Gash, Lloyd and Lachaud (1995): the same with the evaporation per unit
  //                  canopy, so e = c × the ratio sent (Cui and Jia 2014, eq. 1 to 3)
  //   'liu'          Liu (1997, 2001): S (1 − e^(−c P/S)) (1 − e/c) + e P
  // The two Gash models add the trunks: St for a storm that fills them (P ≥ St/pt), pt P for
  // one that does not. 'rutter' is the running water balance of Rutter and others (1971,
  // 1975) over a rainfall series, of which Gash's model is the analytical form.
  rainfallInterceptionModel({ params, args, data } = {}, context) {
    const model = params?.model;
    const optional = (value: unknown, name: string, fallback: number): number => (value === undefined || value === null ? fallback : need(value, name));
    const cover = optional(params?.canopyCover, "params.canopyCover", 1);
    const trunkFraction = optional(params?.trunkFraction, "params.trunkFraction", 0);
    const trunkStorage = optional(params?.trunkStorage, "params.trunkStorage", 0);
    const ratio = optional(params?.evaporationRatio, "params.evaporationRatio", 0);
    if (!(cover >= 0 && cover <= 1)) throw new Error("rainfallInterceptionModel: canopyCover must be from 0 to 1.");
    if (!(trunkFraction >= 0 && trunkStorage >= 0 && cover + trunkFraction <= 1 + 1e-12)) {
      throw new Error("rainfallInterceptionModel: trunkFraction and trunkStorage must be 0 or more, and canopyCover + trunkFraction at most 1.");
    }
    const capacity = (): number => {
      const s = need(params?.canopyStorageCapacity, "params.canopyStorageCapacity");
      if (!(s >= 0)) throw new Error("rainfallInterceptionModel: canopyStorageCapacity must be 0 or more.");
      return s;
    };

    if (model === "rutter") {
      unitsMust(context?.handles.data, "mm", "rainfallInterceptionModel", "rainfall");
      const rain = toValues(data ?? params?.totalRainfall);
      if (!rain.length || rain.some((v) => !(v >= 0))) throw new Error("rainfallInterceptionModel: 'rutter' needs the rainfall of each time step as data, with no value missing or below 0.");
      const rate = params?.evaporationRate ?? 0;
      const evaporation = Array.isArray(rate) ? rate.map(Number) : new Array(rain.length).fill(Number(rate));
      if (evaporation.length !== rain.length || evaporation.some((v: number) => !(v >= 0))) {
        throw new Error("rainfallInterceptionModel: evaporationRate must be one rate, or one per time step, each 0 or more.");
      }
      const stored = context?.handles.data?.temporal?.step ? stepSeconds(context.handles.data.temporal.step) : null;
      return rutter(rain, evaporation, {
        step: params?.timestep === undefined && stored ? stored / 60 : need(params?.timestep, "params.timestep"),
        capacity: capacity(),
        cover,
        trunkFraction,
        drainageRate: optional(params?.drainageRate, "params.drainageRate", 0.0019),
        drainageExponent: optional(params?.drainageExponent, "params.drainageExponent", 3.7),
      });
    }

    let loss: (p: number) => number;
    if (model === "merriam") {
      const s = capacity();
      const evaporated = optional(params?.evaporationRate, "params.evaporationRate", 0) * optional(params?.duration, "params.duration", 0);
      loss = (p) => Math.min(p, cover * ((s > 0 ? s * (1 - Math.exp(-p / s)) : 0) + evaporated));
    } else if (model === "aston") {
      const lai = need(params?.leafAreaIndex, "params.leafAreaIndex");
      if (!(lai >= 0)) throw new Error("rainfallInterceptionModel: leafAreaIndex must be 0 or more.");
      const s = params?.canopyStorageCapacity === undefined || params?.canopyStorageCapacity === null ? 0.935 + 0.498 * lai - 0.00575 * lai * lai : capacity();
      loss = (p) => (s > 0 ? s * (1 - Math.exp((-0.046 * lai * p) / s)) : 0);
    } else if (model === "gash" || model === "gash-sparse" || model === "liu") {
      const s = capacity();
      // Per unit ground: the sparse model is given the evaporation per unit canopy.
      const e = model === "gash-sparse" ? cover * ratio : ratio;
      if (!(ratio >= 0) || (cover > 0 && !(e < cover))) {
        throw new Error(
          model === "gash-sparse"
            ? "rainfallInterceptionModel: evaporationRatio must be 0 or more and below 1."
            : "rainfallInterceptionModel: evaporationRatio must be 0 or more and below canopyCover: a canopy that evaporates faster than it is rained on never saturates."
        );
      }
      if (model === "liu") {
        loss = (p) => (cover > 0 ? (s > 0 ? s * (1 - Math.exp((-cover * p) / s)) * (1 - e / cover) : 0) + e * p : 0);
      } else {
        // The rainfall that saturates the canopy; with no evaporation, the storage over the cover.
        const saturating = cover > 0 ? (e > 0 ? -(s / e) * Math.log(1 - e / cover) : s / cover) : Infinity;
        loss = (p) => (cover > 0 ? (p <= saturating ? cover * p : cover * saturating + e * (p - saturating)) : 0) + Math.min(trunkStorage, trunkFraction * p);
      }
    } else {
      throw new Error("rainfallInterceptionModel: model must be 'gash', 'gash-sparse', 'liu', 'merriam', 'aston' or 'rutter'.");
    }

    const sent = params?.totalRainfall ?? data;
    if (sent === undefined || sent === null) throw new Error("rainfallInterceptionModel: params.totalRainfall is required: the depth of the storm, or of each storm.");
    // A rainfall series with times, a stored one among them: the rain of each step is taken as
    // one storm, as the analytical models are applied day by day, and the losses are a series
    // on the same times.
    if (isTimed(sent)) {
      const parent = context?.handles["params.totalRainfall"] ?? context?.handles.data;
      unitsMust(parent, "mm", "rainfallInterceptionModel", "rainfall");
      const series = seriesIn(sent, parent);
      if (series.values.some((p) => p !== null && !(p >= 0))) throw new Error("rainfallInterceptionModel: a rainfall depth must be a number, 0 or more.");
      const out = series.values.map((p) => (p === null ? null : loss(p)));
      return seriesResult(series, out, {
        note: `Interception loss by the ${model} model for each of ${out.length} time step(s), each step's rain taken as one storm, in mm.`,
        changes: { standard_name: "interception_loss", cf_standard_name: undefined, units: "mm", method: `${model} interception model` },
      });
    }
    const depths = asArray(sent);
    if (depths.some((p) => !(p >= 0))) throw new Error("rainfallInterceptionModel: a rainfall depth must be a number, 0 or more.");
    const losses = depths.map(loss);
    return Array.isArray(sent) ? losses : losses[0];
  },
};

/** What a function that takes rainfall, or rainfall and streamflow, was sent: one series, or
 *  [rainfall, streamflow]. A series is plain values, [time, value] pairs or two arrays
 *  [times, values]. Two arrays of numbers are two series, as HydroLang reads them. */
function oneOrTwoSeries(data: unknown, name: string): [ReturnType<typeof readSeries>, ReturnType<typeof readSeries> | null] {
  if (!Array.isArray(data) || data.length === 0) throw new Error(`${name}: data must be a series, or [precipitation, streamflow].`);
  const head = data[0];
  // Plain values; or times as text first, whether in pairs or as the first of two arrays.
  if (!Array.isArray(head) || typeof head[0] === "string") return [readSeries(data), null];
  // More than two [time, value] rows with numbers for times.
  if (data.length > 2 && data.every((d) => Array.isArray(d) && d.length === 2 && !Array.isArray(d[0]))) return [readSeries(data), null];
  return [readSeries(head), data.length > 1 && Array.isArray(data[1]) ? readSeries(data[1]) : null];
}

/** The Rutter model: a running balance of the water on the canopy over a rainfall series.
 *  dC/dt = c R − E − D with the canopy full (C ≥ S), and c R − (C/S) E below that, where no
 *  water drains; D = D0 e^(b (C − S)) (Schellekens and others 1999, eq. 3, 6 and 7; D0 =
 *  0.0019 mm/min and b = 3.7 per mm are Rutter's for Corsican pine). `rain` is mm per step,
 *  `evaporation` mm/h from a wet canopy, `step` minutes. The trunks take their share of the
 *  rain as stemflow; their storage is not modelled. */
function rutter(
  rain: number[],
  evaporation: number[],
  o: { step: number; capacity: number; cover: number; trunkFraction: number; drainageRate: number; drainageExponent: number }
): Record<string, number | number[]> {
  if (!(o.step > 0)) throw new Error("rainfallInterceptionModel: timestep must be above 0, in minutes.");
  if (!(o.drainageRate > 0 && o.drainageExponent > 0)) throw new Error("rainfallInterceptionModel: drainageRate and drainageExponent must be above 0.");
  const free = 1 - o.cover - o.trunkFraction;
  let stored = 0;
  let budget = 5e6;
  const throughfall: number[] = [];
  const evaporated: number[] = [];
  for (let i = 0; i < rain.length; i++) {
    const input = (o.cover * rain[i]) / o.step;
    const demand = evaporation[i] / 60;
    // Short enough for the exponential drainage: its rate changes by b × the rate per mm.
    const pieces = Math.ceil(o.step / Math.min(1, 0.2 / (o.drainageExponent * Math.max(input, o.drainageRate))));
    if ((budget -= pieces) < 0) throw new Error("rainfallInterceptionModel: the series is too long for its time step and drainage parameters.");
    const dt = o.step / pieces;
    let drained = 0;
    let lost = 0;
    for (let k = 0; k < pieces; k++) {
      const wet = o.capacity > 0 ? Math.min(1, stored / o.capacity) : 0;
      const out = Math.min(stored + input * dt, demand * wet * dt);
      stored += input * dt - out;
      lost += out;
      if (stored >= o.capacity) {
        // Drainage stops at the capacity: below it the canopy holds its water.
        const drip = Math.min(stored - o.capacity, o.drainageRate * Math.exp(o.drainageExponent * (stored - o.capacity)) * dt);
        stored -= drip;
        drained += drip;
      }
    }
    throughfall.push(free * rain[i] + drained);
    evaporated.push(lost);
  }
  const total = (xs: number[]): number => xs.reduce((s, v) => s + v, 0);
  return {
    interceptionLoss: total(evaporated),
    throughfall: total(throughfall),
    stemflow: o.trunkFraction * total(rain),
    storageLeft: stored,
    throughfallSeries: throughfall,
    evaporationSeries: evaporated,
  };
}

/** The gauges of an areal-rainfall call: one series each, stored ones read by handle. */
function gaugesOf(data: unknown, context: InvokeContext | undefined, name: string): SeriesIn[] {
  if (!Array.isArray(data) || !data.length || !data.every(Array.isArray)) throw new Error(`${name}: data must be one series of rainfall per gauge.`);
  // One series, as [time, value] rows or as [times, values], is one gauge and not a list of them.
  const textTimes = (row: unknown[]): boolean => typeof row[0] === "string";
  if (data.every((row) => row.length === 2 && textTimes(row)) || (data.length === 2 && (data[0] as unknown[]).every((t) => typeof t === "string"))) {
    throw new Error(`${name}: data is one series. Send a list of gauges, one series each: [gauge1, gauge2, ...], such as a list of handles.`);
  }
  return data.map((gauge, i) => seriesIn(gauge, context?.handles[`data.${i}`]));
}

/** The weighted mean of the gauges at each time step, over the gauges that have a value there.
 *  Gauges with times are matched on them; plain ones by position. */
function areal(gauges: SeriesIn[], weights: number[], method: string): unknown {
  const timed = gauges.every((g) => g.times);
  if (!timed && gauges.some((g) => g.times)) throw new Error("Send every gauge with times, or every gauge as plain values.");
  const parents = gauges.map((g) => g.parent).filter((p): p is HandleDescriptor => !!p);
  const units = [...new Set(parents.map((p) => p.units))];
  if (units.length > 1) throw new Error(`The gauges are in different units (${units.join(", ")}). Convert them to one before averaging.`);
  const { times, columns } = timed ? joinOnTime(gauges) : { times: null, columns: gauges.map((g) => g.values) };
  const steps = Math.max(0, ...columns.map((c) => c.length));
  let partial = 0;
  const out = Array.from({ length: steps }, (_, j) => {
    let weight = 0;
    let sum = 0;
    let present = 0;
    columns.forEach((column, i) => {
      const v = column[j];
      if (v === null || v === undefined) return;
      weight += weights[i];
      sum += weights[i] * v;
      present++;
    });
    if (present && present < columns.length) partial++;
    return weight > 0 ? sum / weight : null;
  });
  const note =
    `${method} of ${gauges.length} gauge(s) over ${steps} time step(s)` +
    (partial ? `; at ${partial} step(s) some gauges had no value, and the mean is of those that did` : "") +
    ".";
  if (!times) return outcome(out, { note });
  return seriesResult({ values: out, times, form: "pairs" }, out, { note, parents: parents.length === gauges.length ? parents : [], changes: { method } });
}

/** A monthly temperature record for the monthly evapotranspiration methods. With times, the
 *  month of each value and its number of days come from its date, and the months must follow
 *  one another; without, from `startMonth` and `monthDays`. */
function monthlyInput(
  temperature: unknown,
  days: unknown,
  start: unknown,
  context: InvokeContext | undefined,
  name: string
): { series: SeriesIn; T: number[]; monthDays: number[]; startMonth: number } {
  if (!temperature) throw new Error("Missing required data: temperature.");
  const series = seriesIn(temperature, context?.handles["data.temperature"]);
  unitsMust(series.parent, "degC", name, "temperature");
  const T = noGaps(series, name);
  if (series.times) {
    if (series.parent?.temporal?.step && series.parent.temporal.step !== "P1M") throw new Error(`${name}: the method is monthly: send monthly mean temperatures.`);
    const dates = series.times.map((t) => new Date(parseTime(t)));
    if (dates.some((d) => Number.isNaN(d.getTime()))) throw new Error(`${name}: a time could not be read.`);
    const month = (d: Date): number => d.getUTCFullYear() * 12 + d.getUTCMonth();
    if (dates.some((d, i) => i > 0 && month(d) !== month(dates[i - 1]) + 1)) throw new Error(`${name}: the months must follow one another, with none missing.`);
    const monthDays = dates.map((d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate());
    return { series, T, monthDays, startMonth: dates[0].getUTCMonth() + 1 };
  }
  if (!days) throw new Error("Missing required data: monthDays, for temperatures sent without times.");
  if (!Array.isArray(days) || days.length !== T.length) throw new Error("Temperature and monthDays arrays must have the same length.");
  const startMonth = start === undefined ? 1 : need(start, "startMonth");
  return { series, T, monthDays: days.map(Number), startMonth };
}

/** What a monthly evapotranspiration series is. */
const monthlyET = (method: string): Record<string, unknown> => ({ standard_name: "evapotranspiration", cf_standard_name: undefined, units: "mm", method });

/** EI30 of one storm: its kinetic energy times its largest 30-minute intensity, from the
 *  intensity (mm/h) and duration (h) of each period (hydro.rainfallErosivityIndex). */
function stormEI30(intensity: number[], duration: number[]): number {
  if (intensity.length !== duration.length) throw new Error("rainfallErosivityIndex: intensity and duration must be the same length.");
  if (intensity.length === 0) throw new Error("rainfallErosivityIndex: intensity must not be empty.");

  let energy = 0;
  const edges = [0];
  const depth = [0];
  intensity.forEach((i, k) => {
    const unit = i > 76 ? 0.283 : i > 0 ? Math.max(0, 0.119 + 0.0873 * Math.log10(i)) : 0;
    energy += unit * i * duration[k];
    edges.push(edges[k] + duration[k]);
    depth.push(depth[k] + i * duration[k]);
  });
  // Depth fallen by time t: the hyetograph is constant within each period.
  const fallen = (t: number): number => {
    if (t <= 0) return 0;
    for (let k = 1; k < edges.length; k++) if (t <= edges[k]) return depth[k - 1] + intensity[k - 1] * (t - edges[k - 1]);
    return depth[depth.length - 1];
  };
  // The wettest half hour starts or ends at a change of intensity.
  let most = 0;
  for (const e of edges) for (const from of [e, e - 0.5]) most = Math.max(most, fallen(from + 0.5) - fallen(from));
  return energy * (most / 0.5);
}
