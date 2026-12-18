// hydromcp:nn.train and hydromcp:nn.predict — a network trained on series, and run on them
//. The work is PyTorch's, in the geo service's image where it was built with it
//, behind the service's ops model.nnTrain and model.nnPredict. This file is the
// rest: the functions' descriptions, the series read and put on one set of times, every setting
// a run has that the caller did not choose, and the model stored.
//
// As hydromcp:model.noahmp, the ops take every setting and have no defaults of their own, so
// the defaults are here and nowhere else, and a reply states each one it used. The series are
// not fetched here: they are whatever the caller hands over.
//
// A trained model is a stored artifact of kind `model`: its weights, and beside them what a
// later prediction has to hold to, the inputs by name and in order with their units, the step,
// the window, and the scaling fitted on the part trained on.

import type { HandleDescriptor } from "@hydromcp/workspace-store";
import { outcome } from "../gateway/outcome.ts";
import type { FnField, GatewayResult, InvokeContext } from "../gateway/types.ts";
import { callContainer, containerUrl, opTimeoutMs, type OpResponse } from "../geo/remote.ts";
import { gatewayFinisher, registerFinisher, type JobProgress } from "../jobs/finishers.ts";
import type { TrainProgress } from "../jobs/service.ts";
import { WAIT_DEFAULT, runOrJob, waitOf } from "../jobs/start.ts";
import type { Call } from "../hydrolang-fixes/index.ts";
import { readSeries } from "../hydrolang-fixes/numerics.ts";
import { UNKNOWN_UNITS } from "../lib/describe.ts";
import { seedFrom } from "../lib/random.ts";
import { parseUnits } from "../lib/units.ts";
import type { OwnFunction } from "./functions.ts";
import { duration, iso, timeOf } from "./noahmp.ts";
import { HOWS, resample, usualStep, type How } from "./series-tools.ts";

/** Every setting a run takes when the call gives none. Defaults and no more: each is the
 *  caller's to give, and none has a limit here or in the op (the user, 2026-10-13). */
export const NN_DEFAULTS = {
  kind: "lstm",
  hidden: 64,
  layers: 1,
  dropout: 0,
  /** The steps a window holds: a year of daily values, as the rainfall-runoff LSTMs of Kratzert
   *  and others (2018) read. */
  lookback: 365,
  epochs: 30,
  batchSize: 256,
  learningRate: 0.001,
  gradientClip: 1,
  /** The share of the windows, the last in time, that is held out. */
  validationFraction: 0.2,
  device: "auto",
  weightDecay: 0,
  targetTransform: "none",
  /** nn.predict's: windows run at once. It changes the memory a run takes and how long, and
   *  not what it gives. */
  predictBatchSize: 1024,
};


const f = (name: string, type: string, description: string, o: { default?: string; units?: string } = {}): FnField => ({
  name,
  type,
  required: o.default === undefined,
  ...(o.default !== undefined ? { default: o.default } : {}),
  ...(o.units ? { units: o.units } : {}),
  description,
});

const given = (v: unknown): boolean => v !== undefined && v !== null && v !== "";

/** Settings by the names PyTorch and neuralhydrology give them: read as ours. */
const ALIASES: Record<string, string> = {
  lr: "learningRate", learning_rate: "learningRate", batch_size: "batchSize", hidden_size: "hidden", num_layers: "layers",
  seq_length: "lookback", sequence_length: "lookback", n_epochs: "epochs", num_epochs: "epochs", weight_decay: "weightDecay",
  initial_forget_bias: "forgetBias", clip_gradient_norm: "gradientClip", output_dropout: "dropout", early_stopping_patience: "patience",
  num_threads: "threads", target_transform: "targetTransform", validation_fraction: "validationFraction",
};
/** The call's params by our names, and a note naming any that are no setting of the function. */
function settingsOf(params: Record<string, unknown>, known: string[], notes: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const unknown: string[] = [];
  for (const [name, v] of Object.entries(params)) {
    const ours = known.includes(name) ? name : ALIASES[name];
    if (ours && known.includes(ours)) {
      if (!(ours in out) || name === ours) out[ours] = v;
    } else unknown.push(name);
  }
  if (unknown.length) notes.push(`${unknown.map((u) => `params.${u}`).join(", ")} ${unknown.length > 1 ? "are" : "is"} no setting of this function and ${unknown.length > 1 ? "were" : "was"} not read; the settings are ${known.join(", ")}.`);
  return out;
}
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const sig = (v: number, digits = 4): number => Number(v.toPrecision(digits));
type Fail = (message: string) => Error;

/** What a stored series says of itself, kept with a model so a prediction can be held to it. */
interface Described {
  units?: string;
  standard_name?: string;
  cf_standard_name?: string;
}
const describedBy = (d: HandleDescriptor | undefined): Described => ({
  ...(d?.units && d.units !== UNKNOWN_UNITS ? { units: d.units } : {}),
  ...(d?.standard_name ? { standard_name: d.standard_name } : {}),
  ...(d?.cf_standard_name ? { cf_standard_name: d.cf_standard_name } : {}),
});

interface Series {
  name: string;
  times: number[];
  values: (number | null)[];
}

/** One series of a call: its times as milliseconds, in order, and its values, null where missing. */
function seriesOf(fail: Fail, name: string, data: unknown): Series {
  const r = readSeries(data);
  if (r.form === "values" || !r.times || !r.values) throw fail(`data.${name} must be a series with times: a stored timeseries named by handle, or [time, value] pairs`);
  if (r.values.length < 2) throw fail(`data.${name} has ${r.values.length} value(s)`);
  const times = r.times.map(timeOf);
  const bad = times.findIndex((t) => !Number.isFinite(t));
  if (bad >= 0) throw fail(`data.${name} has a time that is not one (${JSON.stringify(r.times[bad])})`);
  const back = times.findIndex((t, i) => i > 0 && t <= times[i - 1]);
  if (back >= 0) throw fail(`data.${name} is not in time order: ${iso(times[back - 1])} is followed by ${iso(times[back])}`);
  return { name, times, values: r.values.map((v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v))) };
}

/** The step of a series whose times are one step apart throughout, in seconds. */
function evenStep(fail: Fail, s: Series): number {
  const stepMs = s.times[1] - s.times[0];
  if (stepMs % 1000 !== 0) throw fail(`data.${s.name}: its first two times (${iso(s.times[0])}, ${iso(s.times[1])}) are not a step of whole seconds apart`);
  for (let i = 2; i < s.times.length; i++) {
    if (s.times[i] - s.times[i - 1] !== stepMs) {
      throw fail(
        `data.${s.name} is not evenly spaced: ${iso(s.times[i - 1])} is followed by ${iso(s.times[i])}, and its step is ${stepMs / 1000} s. ` +
          "A network reads its inputs as steps of one length: put the series on a regular step first (hydrolang:analyze.stats.gapfiller), or use a period without the break (args.start, args.end)."
      );
    }
  }
  return stepMs / 1000;
}

interface Grid {
  /** The first time, in milliseconds, the step in seconds, and how many times there are. */
  first: number;
  step: number;
  rows: number;
  /** A list a series, one value a time of the grid. */
  inputs: Record<string, (number | null)[]>;
  notes: string[];
}

/**
 * The input series on the times they share: one step for all, the same times, and the period
 * every one of them covers, cut to [from, to] where those are given. A network reads a row of
 * inputs a time, so series that do not line up are refused and not shifted.
 */
function gridOf(fail: Fail, whole: Series[], from: number | undefined, to: number | undefined): Grid {
  const notes: string[] = [];
  // Only the period asked for is read, so a break in a series outside it is no matter: years
  // fetched to train on and a later year to predict, with the years between left out.
  const inputs = whole.map((s) => {
    if (from === undefined && to === undefined) return s;
    const keep = s.times.map((t) => (from === undefined || t >= from) && (to === undefined || t <= to));
    const cut = { name: s.name, times: s.times.filter((_, i) => keep[i]), values: s.values.filter((_, i) => keep[i]) };
    if (cut.times.length < 2) {
      throw fail(`data.${s.name} has ${cut.times.length ? "one time" : "no time"} inside the period asked for${from !== undefined ? `, from ${iso(from)}` : ""}${to !== undefined ? ` to ${iso(to)}` : ""}; it runs ${iso(s.times[0])} to ${iso(s.times[s.times.length - 1])}`);
    }
    return cut;
  });
  const steps = inputs.map((s) => evenStep(fail, s));
  const step = steps[0];
  const other = steps.findIndex((x) => x !== step);
  if (other >= 0) throw fail(`the inputs must share one step: data.${inputs[0].name} is ${step} s apart and data.${inputs[other].name} ${steps[other]} s. Bring them to one step first.`);
  const off = inputs.find((s) => (s.times[0] - inputs[0].times[0]) % (step * 1000) !== 0);
  if (off) throw fail(`the inputs must fall on the same times: data.${off.name} starts ${iso(off.times[0])}, which is not a whole number of steps (${step} s) from data.${inputs[0].name}'s ${iso(inputs[0].times[0])}`);
  let first = Math.max(...inputs.map((s) => s.times[0]));
  let last = Math.min(...inputs.map((s) => s.times[s.times.length - 1]));
  if (last < first) throw fail(`the inputs share no period: the latest start is ${iso(first)} and the earliest end ${iso(last)}`);
  if (inputs.some((s) => s.times[0] !== first || s.times[s.times.length - 1] !== last)) notes.push(`The inputs cover different periods; the one they share is ${iso(first)} to ${iso(last)}.`);
  const stepMs = step * 1000;
  if (from !== undefined && from > first) first += Math.ceil((from - first) / stepMs) * stepMs;
  if (to !== undefined && to < last) last -= Math.ceil((last - to) / stepMs) * stepMs;
  if (last < first) throw fail(`no time of the inputs is inside the period asked for${from !== undefined ? `, from ${iso(from)}` : ""}${to !== undefined ? ` to ${iso(to)}` : ""}`);
  const rows = (last - first) / stepMs + 1;
  return { first, step, rows, inputs: Object.fromEntries(inputs.map((s) => [s.name, s.values.slice((first - s.times[0]) / stepMs, (first - s.times[0]) / stepMs + rows)])), notes };
}

function number(fail: Fail, v: unknown, name: string): number {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw fail(`${name} must be a number (got ${JSON.stringify(v)})`);
  return n;
}
function when(fail: Fail, v: unknown, name: string): number | undefined {
  if (!given(v)) return undefined;
  const t = timeOf(v);
  if (!Number.isFinite(t)) throw fail(`${name} is not a date and time (${JSON.stringify(v)})`);
  return t;
}
/** An end: a date alone is the whole of that day (UTC), as the retrievals read one. */
function until(fail: Fail, v: unknown, name: string): number | undefined {
  const t = when(fail, v, name);
  return t !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(String(v).trim()) ? t + 86_400_000 - 1 : t;
}

/** The op's names for what the call names, so a refusal of the op's reads in the call's words. */
function renamed(message: string, target?: string): string {
  return message
    .replace(/series\.inputs\./g, "data.")
    .replace(/series\.target\b/g, target ? `data.${target}` : "the target")
    .replace(/settings\./g, "params.")
    .replace(/^model\.nn(Train|Predict): /, "");
}

/** The op called, with the ways the service can fail to answer said in the function's words. The
 *  plan's warnings go with a failure too: they were found before the run, and may be why. */
async function callOp(fail: Fail, op: string, params: unknown, target?: string, notes: string[] = []): Promise<Record<string, unknown>> {
  let resp: OpResponse;
  try {
    resp = await callContainer(op, params, {});
  } catch (e) {
    throw unanswered(fail, e, notes);
  }
  if (resp.error) throw refusedBy(fail, resp, target, notes);
  return resp.summary as Record<string, unknown>;
}

const withNotes = (e: Error, notes: string[]): Error => (notes.length ? new Error(`${e.message} Found before the run: ${notes.join(" ")}`) : e);

/** The service not answering, in the function's words. */
function unanswered(fail: Fail, e: unknown, notes: string[]): Error {
  if ((e as Error).name === "AbortError" || (e as Error).name === "TimeoutError") {
    return withNotes(fail(`the geo service at ${containerUrl()} did not answer within the ${Math.round(opTimeoutMs() / 1000)} s this server waits for it (GEO_OP_TIMEOUT_MS), and the run was ended.`), notes);
  }
  return withNotes(fail(`the network runs in the geo service, which is not answering at ${containerUrl()} (${(e as Error).message}). Is the container running?`), notes);
}

/** The op's refusal, in the function's words. */
function refusedBy(fail: Fail, resp: OpResponse, target: string | undefined, notes: string[]): Error {
  const message = resp.error?.message ?? "the run gave no result";
  // An image built before the function was added has no such op.
  if (/unknown op/.test(message)) return fail(`the geo service at ${containerUrl()} does not have this function: its image predates it. Rebuild it (docker compose up -d --build).`);
  return withNotes(new Error(renamed(message, target)), notes);
}

/** Where a run went: why, only when the call chose where, since the server's build is no call's to change. */
const onDevice = (run: { device: string; deviceWhy: string; threads: number }, chose = false): string =>
  (run.device === "gpu" ? "on the GPU" : `on the CPU, ${run.threads} thread(s)`) + (chose ? ` (${run.deviceWhy})` : "");

/** Why a run stopped short of its epochs, and what gives it more. */
function stoppedWords(run: { stopped: string | null; epochs: number; epochBatches?: { done: number; of: number } | null; timeLimitS?: number }, asked: number): string {
  if (run.stopped === "patience") return `: stopped there, short of the ${asked} asked for, as the held-out loss had not improved for params.patience epochs. `;
  if (run.stopped === "cancelled") {
    const part = run.epochBatches ? `, the last ${run.epochBatches.done} of its ${run.epochBatches.of} batches` : "";
    return `${part}: stopped there by the user, short of the ${asked} asked for, keeping the best weights it had. `;
  }
  if (run.stopped !== "time") return ". ";
  const part = run.epochBatches ? `, the last ${run.epochBatches.done} of its ${run.epochBatches.of} batches` : "";
  return `${part}: stopped there, short of the ${asked} asked for, as the call's time${run.timeLimitS ? ` (${run.timeLimitS} s)` : ""} ran out, and kept the best weights it had. Fewer windows (a shorter period or params.lookback), fewer params.hidden units, or a GPU, does more epochs in the time. `;
}

// ── train ────────────────────────────────────────────────────────────────────────────

interface Scores {
  nse: number | null;
  rmse: number;
  bias: number;
  n: number;
}
interface StoredModel {
  format: string;
  kind: string;
  hidden: number;
  layers: number;
  dropout: number;
  lookback: number;
  step: number;
  inputs: ({ name: string; mean: number; std: number; min: number; max: number } & Described)[];
  target: { name: string; mean: number; std: number; min: number; max: number; transform?: string } & Described;
  /** Inputs brought to the target's step before the network reads them (args.aggregate). */
  aggregate?: { methods: Record<string, How>; inputStep: number; origin: string };
  trained?: {
    start: string; end: string; validationEnd?: string; samples: number; validationSamples: number; epochs: number; keptEpoch: number; seed: number; device: string;
    scores: { training: Scores; validation?: Scores };
    /** The loss of each epoch, on the times trained on and the held-out ones (since 2026-10-23): kept with the model. */
    history?: { loss: number[]; validationLoss: number[] };
  };
  weights: { dtype: string; layout: unknown[]; data: string };
}
interface TrainRun {
  device: string;
  deviceWhy: string;
  threads: number;
  torch: string;
  build: string;
  seconds: number;
  epochs: number;
  keptEpoch: number;
  epochBatches?: { done: number; of: number } | null;
  stopped: string | null;
  samples: { training: number; validation: number; withGaps: number };
  constantInputs: string[];
  constantValues?: number[];
  waited?: number;
  timeLimitS?: number;
  weights: number;
  history: { loss: number[]; validationLoss: number[] };
  /** None when the call's time ran out while the model was scored (unscored). */
  scores: { training: Scores; validation?: Scores } | null;
  unscored?: boolean;
}

/** What a training run was given and what it took by default: the op's params, and the words for the reply. */
export function planTrain({ params: given_ = {}, args = {}, data }: Call, context: InvokeContext) {
  const fail: Fail = (message) => new Error(`nn.train: ${message}`);
  if (!isObject(data)) throw fail("data must hold the series by name: the target and one or more inputs");
  const names = Object.keys(data).filter((name) => given(data[name]));
  if (!given(args.target)) throw fail(`args.target is required: the name in data of the series the model learns to give (data has ${names.join(", ") || "none"})`);
  const target = String(args.target);
  if (!names.includes(target)) throw fail(`args.target is '${target}', and data has no series of that name (it has ${names.join(", ") || "none"})`);
  const inputNames = names.filter((name) => name !== target);
  if (!inputNames.length) throw fail(`data holds the target, ${target}, and nothing to give it from: a model needs one or more input series beside it`);

  const notes: string[] = [];
  const params = settingsOf(given_, SETTING_FIELDS.map((s) => s.name), notes);
  const defaulted: string[] = [];
  const pick = <T,>(name: string, fallback: T, read: (v: unknown) => T): T => {
    if (given(params[name])) return read(params[name]);
    defaulted.push(`params.${name}`);
    return fallback;
  };
  const optional = <T,>(name: string, read: (v: unknown) => T): T | null => (given(params[name]) ? read(params[name]) : null);
  const settings = {
    kind: pick("kind", NN_DEFAULTS.kind, String),
    hidden: pick("hidden", NN_DEFAULTS.hidden, (v) => number(fail, v, "params.hidden")),
    layers: pick("layers", NN_DEFAULTS.layers, (v) => number(fail, v, "params.layers")),
    dropout: pick("dropout", NN_DEFAULTS.dropout, (v) => number(fail, v, "params.dropout")),
    lookback: pick("lookback", NN_DEFAULTS.lookback, (v) => number(fail, v, "params.lookback")),
    epochs: pick("epochs", NN_DEFAULTS.epochs, (v) => number(fail, v, "params.epochs")),
    batchSize: pick("batchSize", NN_DEFAULTS.batchSize, (v) => number(fail, v, "params.batchSize")),
    learningRate: pick("learningRate", NN_DEFAULTS.learningRate, (v) => number(fail, v, "params.learningRate")),
    gradientClip: pick("gradientClip", NN_DEFAULTS.gradientClip, (v) => number(fail, v, "params.gradientClip")),
    validationFraction: pick("validationFraction", NN_DEFAULTS.validationFraction, (v) => number(fail, v, "params.validationFraction")),
    // A seed not given is chosen here and stated, so the run can be had again.
    seed: given(params.seed) ? seedFrom(params.seed) : (defaulted.push("params.seed"), seedFrom(undefined)),
    device: pick("device", NN_DEFAULTS.device, String),
    weightDecay: pick("weightDecay", NN_DEFAULTS.weightDecay, (v) => number(fail, v, "params.weightDecay")),
    targetTransform: pick("targetTransform", NN_DEFAULTS.targetTransform, String),
    learningRateSchedule: optional("learningRateSchedule", (v) => {
      if (!isObject(v)) throw fail(`params.learningRateSchedule must be {epoch: rate}, such as {"0": 0.001, "10": 0.0005} (got ${JSON.stringify(v)})`);
      return Object.fromEntries(Object.entries(v).map(([k, r]) => [k, number(fail, r, `params.learningRateSchedule[${k}]`)]));
    }),
    forgetBias: optional("forgetBias", (v) => number(fail, v, "params.forgetBias")),
    patience: optional("patience", (v) => number(fail, v, "params.patience")),
    threads: optional("threads", (v) => number(fail, v, "params.threads")),
  };

  const from = when(fail, args.start, "args.start");
  const to = until(fail, args.end, "args.end");
  if (!given(args.start)) defaulted.push("args.start");
  if (!given(args.end)) defaulted.push("args.end");

  const raw = inputNames.map((name) => seriesOf(fail, name, data[name]));
  const observed = seriesOf(fail, target, data[target]);
  // A target on a longer step than its inputs: daily flow from hourly forcing.
  const inputStep = gridOf(fail, raw, from, to).step;
  const targetStep = usualStep(observed.times);
  const coarser = targetStep !== null && targetStep > inputStep * 1000 && targetStep % (inputStep * 1000) === 0;
  const aggregate = aggregateOf(fail, args.aggregate, inputNames, notes);
  if (aggregate && !coarser) notes.push(`args.aggregate was not used: data.${target} is on the inputs' step, or on none that is a whole number of theirs.`);
  const bring = aggregate && coarser ? { methods: aggregate, step: targetStep / 1000, inputStep, origin: observed.times[0] } : undefined;
  if (coarser && !bring) {
    notes.push(
      `data.${target} is a value every ${duration(targetStep / 1000)} and the inputs every ${duration(inputStep)}: the model learns ${target} at its times from the inputs' steps before each, and nn.predict gives a value every ${duration(inputStep)}. ` +
        `args.aggregate (e.g. {"${inputNames[0]}": "sum"}) brings the inputs to ${target}'s step first.`
    );
  }

  // The windows to the first times trained on reach back before args.start, where the inputs do.
  const step = bring ? bring.step : inputStep;
  const back = (settings.lookback - 1) * step * 1000;
  let grid = gridOf(fail, raw, from === undefined ? undefined : from - back, to);
  if (bring) grid = aggregated(grid, bring);
  const stepMs = grid.step * 1000;
  const last = grid.first + (grid.rows - 1) * stepMs;
  notes.push(...grid.notes);
  // The target is placed on the inputs' times by its own, from args.start. A time it lacks is a
  // time not trained on; a value between the inputs' times has no row of inputs to be given from.
  const placed: (number | null)[] = new Array(grid.rows).fill(null);
  let has = 0;
  let lacking = 0;
  observed.times.forEach((t, i) => {
    if (t < grid.first || t > last || (from !== undefined && t < from)) return;
    if ((t - grid.first) % stepMs !== 0) {
      throw fail(
        `data.${target} has a value at ${iso(t)}, which is not one of the inputs' times: they are ${grid.step} s apart from ${iso(grid.first)}. ` +
          "Bring the target and the inputs to the same times first" + (bring ? "." : ", or give args.aggregate.")
      );
    }
    if (observed.values[i] === null) {
      lacking++;
      return;
    }
    placed[(t - grid.first) / stepMs] = observed.values[i];
    has++;
  });
  if (!has) throw fail(`data.${target} has no value inside the inputs' period, ${iso(grid.first)} to ${iso(last)}`);
  if (lacking) notes.push(`${lacking} time(s) of data.${target} in the period have no value and were not trained on.`);

  // An input that is the target itself: the window to a time holds that time's own value.
  const targetAt = new Map(observed.times.map((t, i) => [t, observed.values[i]]));
  for (const sr of raw) {
    let shared = 0, same = 0;
    sr.times.forEach((t, i) => {
      const v = targetAt.get(t);
      if (v === undefined || v === null || sr.values[i] === null) return;
      shared++;
      if (Math.abs((sr.values[i] as number) - v) <= 1e-9 * Math.max(1, Math.abs(v))) same++;
    });
    if (shared >= 10 && same >= 0.99 * shared) {
      notes.push(`data.${sr.name} is the same series as the target, data.${target}: the window to each time holds that time's own value, so the model reads the answer and its scores say nothing of how it does without it.`);
    }
  }

  return {
    fail,
    target,
    op: { series: { start: iso(grid.first), step: grid.step, inputs: grid.inputs, target: placed, targetName: target }, settings },
    settings,
    defaulted,
    notes,
    aggregate: bring ? { methods: bring.methods, inputStep: bring.inputStep, origin: iso(bring.origin) } : undefined,
    described: Object.fromEntries(names.map((name) => [name, describedBy(context.handles[`data.${name}`])])) as Record<string, Described>,
  };
}

/** args.aggregate: how each input is brought to the target's step, by name, or one way for all.
 *  An input not named is averaged, and the reply says so. */
function aggregateOf(fail: Fail, v: unknown, inputs: string[], notes: string[]): Record<string, How> | undefined {
  if (!given(v)) return undefined;
  const asked: Record<string, unknown> = typeof v === "string" ? Object.fromEntries(inputs.map((n) => [n, v])) : isObject(v) ? v : {};
  if (!isObject(v) && typeof v !== "string") throw fail(`args.aggregate must be {input: how} with how one of ${HOWS.join(", ")}, or one of those for every input (got ${JSON.stringify(v)})`);
  const out: Record<string, How> = {};
  const averaged: string[] = [];
  for (const name of inputs) {
    const how = asked[name];
    if (how === undefined) {
      out[name] = "mean";
      averaged.push(name);
    } else if (!HOWS.includes(how as How)) throw fail(`args.aggregate.${name} must be one of ${HOWS.join(", ")} (got ${JSON.stringify(how)})`);
    else out[name] = how as How;
  }
  const strange = Object.keys(asked).filter((n) => !inputs.includes(n));
  if (strange.length) notes.push(`args.aggregate names ${strange.join(", ")}, which ${strange.length > 1 ? "are" : "is"} not an input, and was not read.`);
  if (averaged.length && typeof v !== "string") notes.push(`args.aggregate does not name ${averaged.join(", ")}: averaged to the target's step.`);
  return out;
}

/** The inputs brought to a longer step, bins starting at the origin's phase (see series-tools.ts). */
function aggregated(grid: Grid, bring: { methods: Record<string, How>; step: number; origin: number }): Grid {
  let first = Infinity;
  let rows = 0;
  const out: Record<string, (number | null)[]> = {};
  let incomplete = 0;
  for (const [name, values] of Object.entries(grid.inputs)) {
    const r = resample(grid.first, grid.step * 1000, values, bring.step * 1000, bring.methods[name], bring.origin);
    out[name] = r.values;
    first = r.times[0];
    rows = r.values.length;
    incomplete = Math.max(incomplete, r.incomplete);
  }
  const notes = [...grid.notes, `The inputs were brought to ${duration(bring.step)} (${Object.entries(bring.methods).map(([n, h]) => `${n} ${h}`).join(", ")}): a step counts the values from its time to the next.${incomplete ? ` ${incomplete} step(s) short of a value are missing.` : ""}`];
  return { first, step: bring.step, rows, inputs: out, notes };
}

const named = (x: { name: string; units?: string }): string => `${x.name}${x.units ? ` (${x.units})` : ""}`;
const scoreWords = (s: Scores, units: string | undefined): string =>
  `efficiency (NSE) ${s.nse === null ? "undefined, the values there being all one" : sig(s.nse)}, RMSE ${sig(s.rmse)}${units ? ` ${units}` : ""}, bias (model minus observed) ${sig(s.bias)} over ${s.n} time(s)`;

type TrainPlan = ReturnType<typeof planTrain>;

/** What a run's result is made from besides the run: kept with a job, so the model can be stored
 *  by a later call, in a later process if the server was restarted. */
export interface SavedTrain {
  target: string;
  settings: TrainPlan["settings"];
  defaulted: string[];
  notes: string[];
  aggregate?: StoredModel["aggregate"];
  described: Record<string, Described>;
}

const savedOf = (plan: TrainPlan): SavedTrain => ({
  target: plan.target,
  settings: plan.settings,
  defaulted: plan.defaulted,
  notes: plan.notes,
  ...(plan.aggregate ? { aggregate: plan.aggregate } : {}),
  described: plan.described,
});

/** A run is started in the geo service's background, and waited for args.wait seconds: done by
 *  then, the call gives the model as it always has; not, the call hands back a job, which
 *  check_job follows and stores the model of when it is done. A job has no time
 *  limit: it runs its epochs, unless stopped. */
async function runTrain(call: Call, context: InvokeContext): Promise<GatewayResult> {
  const plan = planTrain(call, context);
  const saved = savedOf(plan);
  const inputs = Object.keys(plan.op.series.inputs);
  return runOrJob({
    op: "model.nnTrain",
    params: plan.op,
    wait: waitOf(plan.fail, call.args?.wait),
    unanswered: (e) => unanswered(plan.fail, e, plan.notes),
    refused: (reply) => refusedBy(plan.fail, reply, plan.target, plan.notes),
    lost: () => plan.fail("the geo service lost the run as it started: it was restarted. Call again."),
    finish: (summary) => finishTrain(saved, summary as unknown as TrainReply),
    job: {
      note:
        `Training goes on past this call, as a job: ${plan.settings.epochs} epoch(s) of an LSTM giving ${plan.target} from ${inputs.join(", ")}. ` +
        "When it is done, check_job stores the model and gives its handle and scores, as this call would have." +
        (plan.notes.length ? ` ${plan.notes.join(" ")}` : ""),
      plan: saved,
      label: `an LSTM learning ${plan.target} from ${inputs.join(", ")}`,
      unit: "epochs",
      total: plan.settings.epochs,
    },
  });
}

type TrainReply = { model: StoredModel; run: TrainRun };

/** The model, and the reply's words, from the run's reply and what the call asked. */
export function finishTrain(plan: SavedTrain, s: TrainReply): GatewayResult {
  const { run } = s;
  const rounded = (xs: number[]): number[] => xs.map((v) => sig(v, 6));
  const model: StoredModel = {
    ...s.model,
    inputs: s.model.inputs.map((i) => ({ ...i, ...plan.described[i.name] })),
    target: { ...s.model.target, ...plan.described[plan.target] },
    ...(plan.aggregate ? { aggregate: plan.aggregate } : {}),
    // The loss of each epoch goes with the model, so whoever holds its handle has the curve.
    ...(s.model.trained ? { trained: { ...s.model.trained, history: { loss: rounded(run.history.loss), validationLoss: rounded(run.history.validationLoss) } } } : {}),
  };
  const t = model.trained!;
  const units = model.target.units;
  const held = run.samples.validation;

  const note =
    `Trained an LSTM of ${model.hidden} units${model.layers > 1 ? ` in ${model.layers} layers` : ""} to give ${named(model.target)} from ${model.inputs.map(named).join(", ")}, ` +
    `reading the ${model.lookback} step(s) of ${duration(model.step)} to each time. ` +
    `Trained on ${run.samples.training} time(s), ${t.start} to ${t.end}` +
    (held ? `; the ${held} after them, to ${t.validationEnd}, were held out and not trained on. ` : "; nothing was held out. ") +
    (run.samples.withGaps ? `${run.samples.withGaps} time(s) with a target were left out for a missing input in their window. ` : "") +
    (run.constantInputs.length
      ? `${run.constantInputs.map((n, k) => `data.${n} is ${sig(run.constantValues?.[k] ?? NaN)}`).join(", ")} at every time trained on: the model learned nothing from ${run.constantInputs.length > 1 ? "them" : "it"}, and a prediction where ${run.constantInputs.length > 1 ? "they differ" : "it differs"} is not to be trusted. `
      : "") +
    `${run.epochs} epoch(s) ${onDevice(run, given(plan.settings.threads) || plan.settings.device !== NN_DEFAULTS.device)} in ${sig(run.seconds, 3)} s` +
    stoppedWords(run, plan.settings.epochs) +
    (run.waited ? `It waited ${run.waited} s for the runs ahead of it. ` : "") +
    (!run.scores
      ? `Kept the weights of epoch ${run.keptEpoch}${held ? ", whose loss on the held-out (validation) times was the lowest" : ""}. The call's time ran out while the model was being scored, so it has no scores: score it with nn.predict and hydrolang:analyze.stats.efficiencies. `
      : held
        ? `Kept the weights of epoch ${run.keptEpoch}, whose loss on the held-out (validation) times was the lowest. On the held-out times, which chose that epoch and so flatter it a little: ${scoreWords(run.scores.validation!, units)}. On the times trained on: ${scoreWords(run.scores.training, units)}. `
        : `Kept the last epoch's weights. On the times trained on, which says little of other times: ${scoreWords(run.scores.training, units)}. `) +
    plan.notes.join(" ") +
    (plan.notes.length ? " " : "") +
    `The result is the model: pass its handle as args.model to hydromcp:nn.predict, with series of the same inputs. ` +
    `Not given and taken by default: ${plan.defaulted.map((d) => d.replace(/^(params|args)\./, "")).join(", ") || "nothing"}. ` +
    (run.stopped === "time" || run.stopped === "cancelled"
      ? `Seed ${plan.settings.seed} starts the run the same way again, but where a run stopped ${run.stopped === "time" ? "for time ends depends on how busy the machine is" : "by the user ends depends on when it was stopped"}, so this one may not be repeated.`
      : `Seed ${plan.settings.seed} repeats the run on the same device, threads (${run.threads}) and PyTorch (${run.torch}); another thread count or machine gives weights a little apart.`);

  const round = (xs: number[]): number[] => xs.map((v) => sig(v, 6));
  const { weights: _, ...record } = model;
  const structured = {
    model: record,
    settings: { ...plan.settings, start: t.start, end: t.validationEnd ?? t.end, defaulted: plan.defaulted },
    run: { device: run.device, deviceWhy: run.deviceWhy, threads: run.threads, torch: run.torch, seconds: run.seconds, epochs: run.epochs, epochBatches: run.epochBatches, keptEpoch: run.keptEpoch, stopped: run.stopped, samples: run.samples, weights: run.weights, waited: run.waited, timeLimitS: run.timeLimitS },
    scores: run.scores,
    history: { loss: round(run.history.loss), validationLoss: round(run.history.validationLoss) },
    ...(plan.notes.length ? { notes: plan.notes } : {}),
  };
  return outcome(model, {
    meta: {
      kind: "model",
      dtype: model.format,
      forceHandle: true,
      method: `LSTM trained by hydromcp:nn.train (PyTorch ${run.torch})`,
      summary: { inputs: model.inputs.length, lookback: model.lookback, hidden: model.hidden, layers: model.layers, weights: run.weights, trainedOn: run.samples.training, ...(held && run.scores?.validation?.nse != null ? { heldOutNse: sig(run.scores.validation.nse) } : {}) },
      preview: { gives: named(model.target), from: model.inputs.map(named), step: duration(model.step), lookback: model.lookback, trained: `${t.start} to ${t.end}`, use: "hydromcp:nn.predict, as args.model" },
    },
    note,
    structured,
  });
}

const SETTING_FIELDS: FnField[] = [
  f("kind", "string", "The kind of network. 'lstm' is the one there is: a long short-term memory network read at its last step, then one linear layer.", { default: `'${NN_DEFAULTS.kind}'` }),
  f("lookback", "number", "How many steps before each time, that time included, the model reads to give its value.", { default: `${NN_DEFAULTS.lookback}: a year of daily values, 15 days of hourly ones`, units: "steps" }),
  f("hidden", "number", "Units in each LSTM layer.", { default: String(NN_DEFAULTS.hidden) }),
  f("layers", "number", "LSTM layers.", { default: String(NN_DEFAULTS.layers) }),
  f("dropout", "number", "The share of units dropped at random while training, from 0 to under 1: before the last layer, and between LSTM layers when there are several.", { default: String(NN_DEFAULTS.dropout) }),
  f("epochs", "number", "Passes over the training windows.", { default: String(NN_DEFAULTS.epochs) }),
  f("batchSize", "number", "Windows in each update of the weights.", { default: String(NN_DEFAULTS.batchSize) }),
  f("learningRate", "number", "The step of the Adam optimizer.", { default: String(NN_DEFAULTS.learningRate) }),
  f("gradientClip", "number", "The largest norm of a gradient; larger ones are scaled down to it.", { default: String(NN_DEFAULTS.gradientClip) }),
  f("validationFraction", "number", "The share of the windows, the last in time, held out: not trained on, and used to choose which epoch's weights are kept and to score the model. From 0 to under 1; with 0 the last epoch is kept and there is no score on unseen times.", { default: String(NN_DEFAULTS.validationFraction) }),
  f("patience", "number", "Stop when the held-out loss has not improved for this many epochs.", { default: "none: every epoch asked for runs" }),
  f("weightDecay", "number", "Adam's weight decay: a pull of the weights toward 0.", { default: String(NN_DEFAULTS.weightDecay) }),
  f("learningRateSchedule", "Object", "{epoch: rate}: the learning rate from that epoch on, 0 the one to start with, as neuralhydrology's schedule.", { default: "none: learningRate throughout" }),
  f("forgetBias", "number", "The LSTM's forget-gate bias to start from (neuralhydrology's initial_forget_bias; 3 is common for long windows).", { default: "none: PyTorch's own start" }),
  f("targetTransform", "string", "'log' (log of 1 + the target) or 'sqrt' to learn a skewed target such as flow; values given back are in its own units, and the transforms give none below 0. 'none' learns it as it is.", { default: `'${NN_DEFAULTS.targetTransform}'` }),
  f("seed", "number", "A whole number that makes the run repeatable on the same device, threads and PyTorch: the starting weights and the order of the windows.", { default: "one is chosen and stated in the reply" }),
  f("threads", "number", "Threads on the CPU. A seed gives the same weights again on the same machine and PyTorch at the same count; another count gives weights a little apart.", { default: "every core the server gives a run" }),
  f("device", "string", "'auto': the GPU when the server has one, else the CPU. 'cpu' or 'gpu' to choose; 'gpu' is refused where there is none.", { default: `'${NN_DEFAULTS.device}'` }),
];

export const NN_TRAIN: OwnFunction = {
  name: "nn.train",
  topic: "Fluxes, Process Methods & Modeling",
  remote: true,
  summary:
    "Trains a neural network (an LSTM) to give one series from others: streamflow from precipitation and temperature, say. It learns from the record what the target is at each time, given the inputs over the steps before it, and the trained model is stored for hydromcp:nn.predict.",
  inputs: [
    {
      name: "data",
      role: "data",
      type: "Object",
      required: true,
      description:
        "The series by name, each a stored timeseries named by handle or [time, value] pairs: {discharge: ..., precipitation: ..., temperature: ...}. The names are the caller's. " +
        "The one args.target names is what the model learns to give; the others are its inputs, and a later prediction is given them by the same names. " +
        "They are not fetched here (retrieve_data has them). The inputs must be on one regular step and the same times, and the target's times among them; the target may lack values, and those times are not trained on.",
    },
    {
      name: "args",
      role: "config",
      type: "Object",
      required: true,
      fields: [
        f("target", "string", "The name in data of the series to give."),
        f("start", "string", "The first time to use.", { default: "the first time every input has" }),
        f("end", "string", "The last time to use.", { default: "the last time every input has" }),
        f("aggregate", "Object", "For a target on a longer step than its inputs (daily flow, hourly forcing): {input: 'sum' | 'mean' | 'min' | 'max'} brings each input to the target's step first, a step counting the values from its time to the next. nn.predict does the same with the model.", { default: "none: the model is on the inputs' step" }),
        f("wait", "number", "Seconds this call waits for the run. A run not done by then goes on as a job, handed back to follow with check_job; 0 hands it back at once.", { default: WAIT_DEFAULT, units: "s" }),
      ],
    },
    // settingsOf reads PyTorch's and neuralhydrology's names for them and names any that is no setting.
    { name: "params", role: "config", type: "Object", required: false, description: "The network and how it is trained.", fields: SETTING_FIELDS, namesChecked: true },
  ],
  output: {
    kind: "{format: string, kind: string, lookback: number, step: number, inputs: {...}[], target: {...}, trained: {...}, weights: {...}, ...}",
    description:
      "A stored model, by handle: the weights, and what a prediction is held to (the inputs by name with their units, the step, the window, the scaling). " +
      "The reply's scores give the efficiency (NSE), RMSE and bias on the held-out times and on the times trained on, its history the loss at each epoch (kept in the model's record too, as trained.history), its run where and how long it ran, and its settings every value used with the names of those taken by default.",
  },
  limits:
    "Needs PyTorch in the server's image, which its builder chooses (HYDRO_TORCH); without it the call is refused with how it is added. No setting has a limit of its own: a run has what the server's machine has. " +
    "A run longer than args.wait goes on as a job: the call hands back its id, and check_job gives its epochs and the time left (check_job with wait answers when the run ends: to carry on in the same turn, call it with wait until the run has ended; where the client draws views, its card keeps itself current). The model is stored when the run ends, whether or not check_job is called, and check_job gives it then; its cancel stops the run with the best weights it has. A job has no time limit. One that needs more memory than there is says so. Runs take turns. A GPU trains many times faster than a CPU. " +
    "The model gives the target at a time from the inputs to that time: it is no forecast beyond the inputs, and the target's own past values are not inputs unless given as one. " +
    "The held-out times are the last of the record and also choose the epoch kept, so their score flatters the model a little. Inputs and target are scaled by their mean and standard deviation over the part trained on. " +
    "Values are used as given: units are recorded with the model and a prediction's are compared with them, not converted. The same seed repeats a run on the same device, threads and PyTorch.",
  // Six days, to show the call's shape in a few lines: it runs, and is too short to learn from.
  example: {
    data: {
      discharge: [["2020-06-01", 12], ["2020-06-02", 15], ["2020-06-03", 30], ["2020-06-04", 22], ["2020-06-05", 16], ["2020-06-06", 13]],
      precipitation: [["2020-06-01", 0], ["2020-06-02", 4], ["2020-06-03", 18], ["2020-06-04", 2], ["2020-06-05", 0], ["2020-06-06", 0]],
    },
    args: { target: "discharge" },
    params: { lookback: 2, epochs: 5 },
  },
  run: runTrain,
};

/** Where a run is, in epochs, and the time left at its rate so far: the epochs done and the part
 *  of the one under way, over the seconds training has taken (PyTorch's start left out). */
export function trainProgress(p: TrainProgress | null | undefined, total: number): JobProgress | undefined {
  if (!p) return undefined;
  if (p.phase === "scoring") return { done: p.epochsDone, secondsLeft: null, detail: "scoring the model on every window" };
  const part = p.batches > 0 && p.epochsDone < total ? p.batch / p.batches : 0;
  const fraction = Math.min(1, (p.epochsDone + part) / total);
  const secondsLeft = fraction > 0 && p.trainingSeconds > 0 ? Math.round((p.trainingSeconds * (1 - fraction)) / fraction) : null;
  const last = (xs: (number | null)[] | undefined): number | null => (xs?.length ? xs[xs.length - 1] : null);
  const held = last(p.validationLoss);
  const loss = last(p.loss);
  const where = p.epochsDone >= total ? "finishing" : `epoch ${p.epoch}: batch ${p.batch} of ${p.batches}`;
  return { done: p.epochsDone, secondsLeft, detail: where + (held != null ? ` · held-out loss ${sig(held, 3)}` : loss != null ? ` · loss ${sig(loss, 3)}` : "") };
}

type TrainStructured = { run: { epochs: number; keptEpoch: number; stopped: string | null }; scores: { validation?: Scores } | null };

registerFinisher("hydromcp:nn.train", gatewayFinisher({
  finish: (plan, summary) => finishTrain(plan as SavedTrain, summary as unknown as TrainReply),
  refused: (plan, message) => renamed(message, (plan as SavedTrain).target),
  brief: (_plan, result, handle) => {
    const st = result.structured as TrainStructured;
    const nse = st.scores?.validation?.nse;
    return `Model stored${handle ? ` as ${handle}` : ""}: kept epoch ${st.run.keptEpoch} of ${st.run.epochs}${nse != null ? `, held-out NSE ${sig(nse, 3)}` : ""}.`;
  },
  doneOf: (result) => (result.structured as TrainStructured).run.epochs,
  stoppedByUser: (result) => (result.structured as TrainStructured).run.stopped === "cancelled",
  progress: (p, total) => trainProgress(p as TrainProgress | null | undefined, total),
}, "hydromcp:nn.train"));

// ── predict ──────────────────────────────────────────────────────────────────────────

interface PredictRun {
  device: string;
  deviceWhy: string;
  threads: number;
  torch: string;
  seconds: number;
  predicted: number;
  waited?: number;
}

/** What a prediction was given: the op's params, and what the reply says of them. */
export function planPredict({ params: given_ = {}, args = {}, data }: Call, context: InvokeContext) {
  const fail: Fail = (message) => new Error(`nn.predict: ${message}`);
  const early: string[] = [];
  const params = settingsOf(given_, ["device", "batchSize", "threads"], early);
  // The model belongs in args; one sent beside the inputs, in data, is taken from there.
  const inData = isObject(data) && isObject(data.model) && typeof data.model.format === "string";
  const sent = given(args.model) ? args.model : inData ? (data as Record<string, unknown>).model : undefined;
  if (!given(sent)) throw fail("args.model is required: the handle of a model hydromcp:nn.train stored");
  if (!isObject(sent) || typeof sent.format !== "string" || !Array.isArray(sent.inputs) || !isObject(sent.target)) {
    const what = context.handles["args.model"]?.kind;
    throw fail(`args.model is not a model hydromcp:nn.train stored${what ? `: the handle holds a ${what}` : typeof sent === "string" ? `: ${JSON.stringify(sent.slice(0, 60))} is not a handle of this session` : ""}`);
  }
  const model = sent as unknown as StoredModel;
  if (!isObject(data)) throw fail(`data must hold the model's inputs by name: ${model.inputs.map((i) => i.name).join(", ")}`);
  const names = Object.keys(data).filter((name) => given(data[name]) && !(inData && name === "model"));
  const notes: string[] = [...early];
  const series: Series[] = [];
  for (const input of model.inputs) {
    if (!names.includes(input.name)) throw fail(`data.${input.name} is required: the model reads ${model.inputs.map(named).join(", ")}, and data has ${names.join(", ") || "none of them"}`);
    // Compared with the units the model was trained on: said, not converted.
    const units = context.handles[`data.${input.name}`]?.units;
    if (units && units !== UNKNOWN_UNITS && input.units && parseUnits(units) && parseUnits(input.units) && parseUnits(units) !== parseUnits(input.units)) {
      notes.push(`The stored data.${input.name} is in ${units}, and the model was trained on it in ${input.units}: it was run as given.`);
    }
    series.push(seriesOf(fail, input.name, data[input.name]));
  }
  const extra = names.filter((name) => !model.inputs.some((i) => i.name === name));
  if (extra.length) notes.push(`${extra.map((e) => `data.${e}`).join(", ")} ${extra.length > 1 ? "are" : "is"} not among the model's inputs and ${extra.length > 1 ? "were" : "was"} not read.`);

  // A value at a time is read from the window to it, so the inputs go back a window before the
  // first time asked for, where they reach that far.
  const from = when(fail, args.start, "args.start");
  const to = until(fail, args.end, "args.end");
  const back = (model.lookback - 1) * model.step * 1000;
  let grid = gridOf(fail, series, from === undefined ? undefined : from - back, to);
  const agg = model.aggregate;
  if (agg) {
    // Brought to the model's step as its training inputs were, bins on the same phase.
    if (grid.step !== agg.inputStep) throw fail(`the inputs are ${grid.step} s apart, and the model was trained on inputs ${agg.inputStep} s apart (${duration(agg.inputStep)}), brought to ${duration(model.step)}. Give them on that step.`);
    grid = aggregated(grid, { methods: agg.methods, step: model.step, origin: Date.parse(agg.origin) });
  }
  if (grid.step !== model.step) throw fail(`the inputs are ${grid.step} s apart, and the model was trained on a step of ${model.step} s (${duration(model.step)}). Bring them to its step first.`);
  notes.push(...grid.notes);

  // Where an input leaves what the model saw of it, the model is extrapolating.
  for (const input of model.inputs) {
    const values = grid.inputs[input.name].filter((v): v is number => v !== null);
    let outside = 0, low = input.min, high = input.max;
    for (const v of values) {
      if (v < input.min || v > input.max) outside++;
      if (v < low) low = v;
      if (v > high) high = v;
    }
    if (outside) {
      const reach = [...(low < input.min ? [`down to ${sig(low)}`] : []), ...(high > input.max ? [`up to ${sig(high)}`] : [])].join(" and ");
      notes.push(`${input.name} goes outside what the model was trained on (${sig(input.min)} to ${sig(input.max)}) at ${outside} time(s), ${reach}: there the model extrapolates.`);
    }
  }
  const device = given(params.device) ? String(params.device) : NN_DEFAULTS.device;
  const batchSize = given(params.batchSize) ? number(fail, params.batchSize, "params.batchSize") : NN_DEFAULTS.predictBatchSize;
  const threads = given(params.threads) ? number(fail, params.threads, "params.threads") : null;
  return {
    fail,
    model,
    from,
    to,
    chose: given(params.device) || threads !== null,
    notes,
    defaulted: [...(given(params.device) ? [] : ["params.device"]), ...(given(params.batchSize) ? [] : ["params.batchSize"]), ...(given(args.start) ? [] : ["args.start"]), ...(given(args.end) ? [] : ["args.end"])],
    op: { model, series: { start: iso(grid.first), step: grid.step, inputs: grid.inputs }, settings: { device, batchSize, threads } },
  };
}

async function runPredict(call: Call, context: InvokeContext): Promise<GatewayResult> {
  const plan = planPredict(call, context);
  const { model } = plan;
  const s = (await callOp(plan.fail, "model.nnPredict", plan.op, undefined, plan.notes)) as unknown as { start: string; step: number; values: (number | null)[]; run: PredictRun };
  const first = Date.parse(s.start);
  const stepMs = s.step * 1000;
  // From the first time with a whole window, or the first asked for when that is later.
  const begin = Math.max(model.lookback - 1, plan.from === undefined ? 0 : Math.ceil((plan.from - first) / stepMs));
  const pairs = s.values.slice(begin).map((v, i): [string, number | null] => [iso(first + (begin + i) * stepMs), v]);
  if (!pairs.length) {
    throw plan.fail(`the inputs reach from ${s.start} over ${s.values.length} time(s), and the model reads the ${model.lookback} steps to each time it gives: no time asked for has a whole window. Give inputs that start ${model.lookback - 1} step(s) before the first time wanted.`);
  }
  const missing = pairs.filter(([, v]) => v === null).length;
  if (missing === pairs.length) throw plan.fail("every window has a missing input, so there is no time the model can give a value for. Fill the inputs (hydrolang:analyze.stats.gapremoval) or use a period without gaps.");
  const below = model.target.min >= 0 ? pairs.filter(([, v]) => v !== null && v < 0).length : 0;
  const firstGiven = first + begin * stepMs;
  const lastGiven = first + (s.values.length - 1) * stepMs;
  const t = model.trained;
  const notes = [
    ...plan.notes,
    ...(plan.from !== undefined && firstGiven > plan.from ? [`args.start, ${iso(plan.from)}, has no whole window of inputs before it: the first value is at ${iso(firstGiven)}.`] : []),
    // A whole step more would have fit before args.end (a date alone is its whole day).
    ...(plan.to !== undefined && lastGiven + stepMs <= plan.to ? [`The inputs end before args.end, ${iso(plan.to)}: the last value is at ${iso(lastGiven)}.`] : []),
    ...(t && pairs[0][0] <= (t.validationEnd ?? t.end) && pairs[pairs.length - 1][0] >= t.start ? [`Some of these times are ones the model was trained or validated on (${t.start} to ${t.validationEnd ?? t.end}): its values there are no test of it.`] : []),
    ...(missing ? [`${missing} time(s) have no value: an input is missing in the window to them.`] : []),
    ...(below ? [`${below} value(s) are below 0, which ${model.target.name} never was in training: the network has no rule against it; params.targetTransform 'sqrt' or 'log' in nn.train gives none.`] : []),
    ...(s.run.waited ? [`It waited ${s.run.waited} s for the runs ahead of it.`] : []),
  ];
  const note =
    `Gave ${named(model.target)} at ${pairs.length - missing} time(s), ${pairs[0][0]} to ${pairs[pairs.length - 1][0]}, from ${model.inputs.map((i) => i.name).join(", ")} with the stored model ` +
    `(LSTM of ${model.hidden} units, reading ${model.lookback} step(s) of ${duration(model.step)}${t ? `; trained on ${t.start} to ${t.end}` : ""}), ${onDevice(s.run, plan.chose)} in ${sig(s.run.seconds, 3)} s. ` +
    `Each value is the model's for that time from the window of ${model.lookback} step(s) of inputs to it. ` +
    notes.join(" ");
  const temporal = { start: pairs[0][0], end: pairs[pairs.length - 1][0], step: duration(model.step) };
  return outcome(pairs, {
    meta: {
      kind: "timeseries",
      units: model.target.units ?? UNKNOWN_UNITS,
      standard_name: model.target.standard_name ?? `unknown:${model.target.name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
      ...(model.target.cf_standard_name ? { cf_standard_name: model.target.cf_standard_name } : {}),
      temporal,
      method: `LSTM prediction (hydromcp:nn.predict${t ? `; model trained on ${t.start} to ${t.end}` : ""})`,
      forceHandle: true,
    },
    note,
    structured: {
      target: { name: model.target.name, ...(model.target.units ? { units: model.target.units } : {}), ...(model.target.standard_name ? { standard_name: model.target.standard_name } : {}) },
      inputs: model.inputs.map((i) => i.name),
      count: pairs.length - missing,
      missing,
      settings: { ...plan.op.settings, start: temporal.start, end: temporal.end, defaulted: plan.defaulted },
      run: s.run,
      ...(notes.length ? { notes } : {}),
    },
  });
}

/** A model as nn.train stores one, small enough to write out: one unit reading two days of
 *  rain. It is nn.predict's example, which a real call gives as the handle of a stored model. */
const EXAMPLE_MODEL = {
  format: "hydromcp-nn/1",
  kind: "lstm",
  hidden: 1,
  layers: 1,
  dropout: 0,
  lookback: 2,
  step: 86400,
  inputs: [{ name: "precipitation", mean: 4, std: 6.5, min: 0, max: 18 }],
  target: { name: "discharge", mean: 18, std: 6.4, min: 12, max: 30 },
  weights: {
    dtype: "float32",
    layout: [
      { name: "lstm.weight_ih_l0", shape: [4, 1] },
      { name: "lstm.weight_hh_l0", shape: [4, 1] },
      { name: "lstm.bias_ih_l0", shape: [4] },
      { name: "lstm.bias_hh_l0", shape: [4] },
      { name: "head.weight", shape: [1, 1] },
      { name: "head.bias", shape: [1] },
    ],
    data: Buffer.from(new Float32Array([0.5, 0.25, 1, 0.5, 0.25, 0.5, 0.5, 0.25, 0, 1, 0, 0, 0, 0, 0, 0, 2, 0]).buffer).toString("base64"),
  },
};

export const NN_PREDICT: OwnFunction = {
  name: "nn.predict",
  topic: "Fluxes, Process Methods & Modeling",
  remote: true,
  summary: "Runs a neural network that hydromcp:nn.train stored on series of its inputs, and gives the series it was trained to give: one value at each time, from the inputs over the steps before it.",
  inputs: [
    {
      name: "data",
      role: "data",
      type: "Object",
      required: true,
      description:
        "The model's inputs, by the names it was trained with, each a stored timeseries named by handle or [time, value] pairs, on the model's step and in its units. " +
        "The first value is given a window after the inputs begin (lookback − 1 steps), so they must start that much before the first time wanted. A time whose window has a missing input gets no value.",
    },
    {
      name: "args",
      role: "config",
      type: "Object",
      required: true,
      fields: [
        f("model", "string", "The handle of the stored model, as hydromcp:nn.train returned it. describe_handle shows what it gives and from what. (The example below writes a one-unit model out in place of a handle.)"),
        f("start", "string", "The first time to give a value for.", { default: "the first time with a whole window of inputs" }),
        f("end", "string", "The last time to give a value for.", { default: "the last time every input has" }),
      ],
    },
    {
      name: "params",
      role: "config",
      type: "Object",
      required: false,
      // settingsOf reads PyTorch's names for them and names any that is no setting.
      namesChecked: true,
      fields: [
        f("device", "string", "'auto': the GPU when the server has one, else the CPU. 'cpu' or 'gpu' to choose.", { default: `'${NN_DEFAULTS.device}'` }),
        f("batchSize", "number", "Windows run at once. It changes the memory a run takes and how long, and not what it gives.", { default: String(NN_DEFAULTS.predictBatchSize) }),
        f("threads", "number", "Threads on the CPU.", { default: "every core the server gives a run" }),
      ],
    },
  ],
  output: {
    kind: "[time, value][] | stored series",
    description: "A stored series of the target, in the units and under the name of the series the model was trained on, at the model's step. The reply's notes say where an input left the range the model was trained on, and how many times have no value.",
  },
  limits:
    "Needs PyTorch in the server's image, as hydromcp:nn.train does. The inputs must be the model's own: the same names and the model's step (or, for a model trained with args.aggregate, its inputs' step); stored series in other units are run as given and said. " +
    "The model gives a value at a time from inputs to that time, so it reaches no further than the inputs do. Outside the range of inputs it was trained on it extrapolates, and the reply says where; nothing keeps a value above 0. " +
    "The training reply's held-out scores also chose the epoch kept, so they flatter the model a little; hydrolang:analyze.stats.efficiencies scores values against observations of another period.",
  example: { data: { precipitation: [["2020-06-07", 0], ["2020-06-08", 9], ["2020-06-09", 3]] }, args: { model: EXAMPLE_MODEL } },
  run: runPredict,
};
