// A network trained on series, and run on them: the ops behind the gateway
// functions hydromcp:nn.train and hydromcp:nn.predict. The work is PyTorch's, in a Python
// script beside this file (nn.py). An op here checks what it was sent, writes the series and
// the settings to a folder, runs the script on it with a time limit, and reads what it left.
//
// The image holds PyTorch only when its builder asked for it (the Dockerfile's TORCH argument):
// /opt/torch, with a BUILD file that says which build it is. A call to an image
// without it is refused in words for whoever runs the server, since a caller cannot add it.
//
// As model.noahmp, the ops take every setting they run with and have no defaults of their own:
// the gateway functions hold them (the server's src/hydromcp/nn.ts) and state each in a reply.
// Nor do they cap a setting: how large a network is and how long it trains are the caller's to
// say. What a run can have is what the machine it is on has, found out when it runs: the cores
// and memory Docker allows, the GPU, the time the server gives a call. A setting is refused
// only where it could not mean anything, such as a network of no units.

import { spawn } from "node:child_process";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { opTimeoutMs } from "../pool.mjs";
import { memoryBytes } from "../ops/memory.mjs";

const home = () => process.env.HYDRO_TORCH_DIR || "/opt/torch";
const python = () => process.env.HYDRO_PYTHON || "python3";
const SCRIPT = fileURLToPath(new URL("./nn.py", import.meta.url));

/** The format of a stored model: what nn.predict reads is what nn.train of the same format wrote. */
export const FORMAT = "hydromcp-nn/1";
/** The format's name before the server was renamed (2026-10-28): a model stored then is read too. */
const FORMATS = new Set([FORMAT, "hydroagent-nn/1"]);
export const KINDS = ["lstm"];
/** What a setting has to be to mean anything: a count is a whole number of one or more, a rate
 *  is above 0, a share is from 0 to under 1. None has an upper limit but the seed, which is a
 *  whole number JSON carries exactly. */
export const SETTINGS = {
  hidden: { min: 1, whole: true },
  layers: { min: 1, whole: true },
  dropout: { min: 0, below: 1 },
  lookback: { min: 1, whole: true },
  epochs: { min: 1, whole: true },
  batchSize: { min: 1, whole: true },
  learningRate: { above: 0 },
  gradientClip: { above: 0 },
  validationFraction: { min: 0, below: 1 },
  seed: { min: 0, whole: true, max: Number.MAX_SAFE_INTEGER },
  weightDecay: { min: 0 },
  forgetBias: {},
  patience: { min: 1, whole: true },
  threads: { min: 1, whole: true },
};
const DEVICES = ["auto", "cpu", "gpu"];
export const TRANSFORMS = ["none", "log", "sqrt"];

/** Threads a run takes on the CPU: the call's settings.threads, else every core Docker allows
 *  it, unless whoever runs the server sets fewer (HYDRO_NN_THREADS). Which count is fastest is the machine's: on one with 8 fast
 *  cores and 16 slow ones, 12 threads were faster than 24. */
const maxThreads = () => Number(process.env.HYDRO_NN_THREADS) || null;
/** Memory the service holds for each value of a call's series while it passes them on: the text
 *  they arrive as, the numbers read from it, and the file written for the run. */
const BYTES_PER_VALUE = 64;
/** The most values a call's series hold, rows times inputs, on this machine: what a quarter of
 *  the memory the service may use holds, or what whoever runs the server sets. */
const maxValues = () => Number(process.env.HYDRO_NN_MAX_VALUES) || Math.floor(memoryBytes() / 4 / BYTES_PER_VALUE);

export const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");

/** Which PyTorch the image holds: "cpu" or "gpu", or a refusal that says how it gets one. */
export async function torchBuild(fail) {
  const text = await readFile(join(home(), "BUILD"), "utf8").catch(() => "none");
  const build = text.trim().split(/\s+/)[0];
  if (build !== "cpu" && build !== "gpu") {
    throw fail(
      "this server's image was built without PyTorch, which the function runs on. Whoever runs the server adds it: HYDRO_TORCH=cpu (or gpu, for a machine with an NVIDIA GPU) " +
        "in the .env beside docker-compose.yml, then docker compose up -d --build. A call cannot add it."
    );
  }
  return build;
}

export function number(fail, v, what, { min, max, above, below, whole = false } = {}) {
  if (typeof v !== "number" || !Number.isFinite(v)) throw fail(`${what} must be a number (got ${JSON.stringify(v)})`);
  if (whole && !Number.isInteger(v)) throw fail(`${what} must be a whole number (got ${v})`);
  if (min !== undefined && v < min) throw fail(`${what} is ${v}, and it must be ${min} or more`);
  if (max !== undefined && v > max) throw fail(`${what} is ${v}, and it must be ${max} or less`);
  if (above !== undefined && !(v > above)) throw fail(`${what} is ${v}, and it must be above ${above}`);
  if (below !== undefined && !(v < below)) throw fail(`${what} is ${v}, and it must be below ${below}`);
  return v;
}

/** The series of a call: a start, a step, and a list of numbers an input, all of one length. A
 *  missing value is null. */
function readSeries(fail, series, names) {
  if (!isObject(series) || !isObject(series.inputs)) throw fail("'series' must hold start, step and inputs");
  const start = typeof series.start === "string" ? Date.parse(series.start) : NaN;
  if (!Number.isFinite(start)) throw fail(`series.start is not a date and time (${JSON.stringify(series.start)})`);
  const step = number(fail, series.step, "series.step", { min: 1, whole: true });
  const given = Object.keys(series.inputs);
  const inputs = names ?? given;
  if (!inputs.length) throw fail("series.inputs holds no series: a model needs one or more inputs");
  for (const name of inputs) if (!given.includes(name)) throw fail(`series.inputs has no '${name}', which the model reads`);
  let rows;
  for (const name of inputs) {
    const values = series.inputs[name];
    if (!Array.isArray(values) || !values.length) throw fail(`series.inputs.${name} must be a list of numbers`);
    if (rows !== undefined && values.length !== rows) throw fail(`series.inputs.${name} has ${values.length} values, and the series before it ${rows}`);
    rows = values.length;
  }
  if (rows * inputs.length > maxValues()) {
    throw fail(`${rows} times of ${inputs.length} input(s) is ${rows * inputs.length} values, over the ${maxValues()} the service can pass on with the memory it has (the server's HYDRO_MEMORY_LIMIT gives it more). Use a shorter period (args.start, args.end).`);
  }
  return { start, step, inputs, rows };
}

export const cell = (v) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);

/** The inputs as the script reads them: a row a time, a value an input. */
function matrix(series, inputs, rows) {
  const x = new Float64Array(rows * inputs.length);
  inputs.forEach((name, k) => {
    const values = series.inputs[name];
    for (let i = 0; i < rows; i++) x[i * inputs.length + k] = cell(values[i]);
  });
  return Buffer.from(x.buffer);
}

/** Run the script on `dir`, its words going to run.log. Resolves with how it ended; a caller
 *  gone (`gone` resolved) ends the script, so a run nobody waits for holds no turn. */
function execute(script, dir, timeoutMs, gone) {
  return new Promise((resolve, reject) => {
    open(join(dir, "run.log"), "w").then((log) => {
      const child = spawn(python(), [script, dir], {
        cwd: dir,
        // cuBLAS gives the same sums run to run only with a fixed workspace (PyTorch's notes on
        // reproducibility): the GPU's LSTM kernels need it to be repeatable.
        env: { ...process.env, PYTHONPATH: home(), PYTHONDONTWRITEBYTECODE: "1", CUBLAS_WORKSPACE_CONFIG: ":4096:8" },
        stdio: ["ignore", log.fd, log.fd],
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      });
      let cancelled = false;
      gone?.then(() => {
        cancelled = true;
        child.kill("SIGKILL");
      });
      child.once("error", (e) => log.close().then(() => reject(e)));
      child.once("close", (code, signal) => log.close().then(() => resolve({ code, signal, cancelled })));
    }, reject);
  });
}

/** Runs take turns, one at a time in this service, each with the same threads (nn.py): a run
 *  given a share of the cores by how many others were under way got other weights from the same
 *  seed, and two at once on every core held each other up a hundredfold. `ready` gives the
 *  turn's release, or null when the caller went (`gone`) before the turn came: its place is
 *  passed on as soon as it comes. `ahead` is the runs before it, the one under way among them. */
let queue = Promise.resolve();
let pending = 0;
function turn(gone) {
  const ahead = pending++;
  let done;
  const mine = new Promise((resolve) => (done = resolve));
  const before = queue;
  queue = queue.then(() => mine);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    pending--;
    done();
  };
  let acquired = false;
  const ready = before.then(() => {
    acquired = true;
    return release;
  });
  if (!gone) return { ahead, ready };
  const left = gone.then(() => {
    if (acquired) return new Promise(() => {});
    before.then(release);
    return null;
  });
  return { ahead, ready: Promise.race([ready, left]) };
}

/** The least time the script has taken to start (Python, PyTorch, the data read) before its
 *  work, measured on this machine by the runs so far; a run with less than twice it left after
 *  its wait is not started. Before any run, a guess of 5 s. */
let startS = null;

/** The last the script said: the reason a run stopped. */
async function lastWords(dir) {
  const text = await readFile(join(dir, "run.log"), "utf8").catch(() => "");
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.slice(-3).join(" | ").slice(0, 600);
}

/**
 * One run of the script: `write` fills the folder, and the script's result.json comes back
 * with the folder still there for `read` to take the rest from. Each way a run can end badly
 * has its own words.
 *
 * `hooks`, for a run followed as a job (../jobs.mjs): told how many runs are ahead of it and the
 * folder it runs in once its turn comes, and `cancelled`, a promise, asks it to stop. A job has
 * no call's time limit: it runs its epochs, and is stopped by a cancel, which the script reads
 * between batches and stops on with the best weights it has, as it does when time is up.
 */
export async function runScript(fail, script, job, write, read, { gone, hooks, advice = "Give the run less to do: a shorter period." } = {}) {
  const began = Date.now();
  const background = Boolean(hooks);
  const limit = background ? Infinity : opTimeoutMs();
  const { ahead, ready } = turn(gone);
  hooks?.waiting(ahead);
  const release = await ready;
  const waited = (Date.now() - began) / 1000;
  if (!release) throw fail("the caller stopped waiting before the run's turn came; it was not started");
  const after = waited >= 0.5 ? ` after it waited ${Math.round(waited)} s for the ${ahead} run(s) ahead of it` : "";
  // The call's time counts from its start, the wait in it: a run that waited too long for what
  // is left to start it in is refused now, and not started to be stopped with nothing. One that
  // did not wait runs in what the server gives a call, however short.
  const left = limit - (Date.now() - began) - 5000;
  if (!background && waited >= 0.5 && left / 1000 - 8 < 2 * (startS ?? 5)) {
    release();
    throw fail(`the service is busy: this run waited ${Math.round(waited)} s for the ${ahead} run(s) ahead of it, which left ${Math.max(0, Math.round(left / 1000))} s of the ${Math.round(limit / 1000)} s a call is given, too little to start it. Nothing was run: call again when those are done.`);
  }
  const dir = await mkdtemp(join(tmpdir(), "nn-")).catch((e) => {
    release();
    throw e;
  });
  try {
    await write(dir);
    // The script stops itself short of the limit, with what it has, where it can.
    await writeFile(join(dir, "job.json"), JSON.stringify({ ...job, maxThreads: maxThreads(), timeLimitS: background ? null : Math.max(1, left / 1000 - 8) }));
    hooks?.started(dir);
    hooks?.cancelled?.then(() => writeFile(join(dir, "cancel"), "").catch(() => {}));
    const started = Date.now();
    const ended = await execute(script, dir, background ? 0 : left, gone);
    if (ended.cancelled) throw fail("the caller stopped waiting, and the run was ended");
    let result = null;
    if (ended.signal && Date.now() - started >= left) {
      // Stopped from outside while it was scored: the weights it kept were written first.
      const partial = await readFile(join(dir, "partial.json"), "utf8").catch(() => null);
      if (partial === null) {
        throw fail(`the run was stopped after ${Math.round(left / 1000)} s, the time left of the ${Math.round(limit / 1000)} s a call is given${after}, without finishing, and nothing was stored. ${advice}`);
      }
      result = { ...JSON.parse(partial), scores: null, unscored: true };
    } else if (ended.signal) {
      throw fail(`the run ended on a fault of its own (${ended.signal}), as one that runs out of memory does, and nothing was stored. A smaller settings.batchSize, settings.lookback or settings.hidden takes less memory, and the server's HYDRO_MEMORY_LIMIT gives a run more. It said: ${(await lastWords(dir)) || "nothing"}`);
    } else {
      const text = await readFile(join(dir, "result.json"), "utf8").catch(() => null);
      if (ended.code !== 0 || text === null) throw fail(`the run stopped on an error of its own and gave no result. It said: ${(await lastWords(dir)) || "nothing"}`);
      result = JSON.parse(text);
      if (result.error) throw fail(result.error);
    }
    if (typeof result.startS === "number" && result.startS > 0) startS = startS === null ? result.startS : Math.min(startS, result.startS);
    // The time it waited for the runs before it, which came off the time it had.
    return await read(dir, { ...result, waited: waited >= 0.05 ? Math.round(waited * 10) / 10 : 0, timeLimitS: background ? null : Math.round(left / 1000) });
  } finally {
    release();
    await rm(dir, { recursive: true, force: true });
  }
}

/** The settings of a network, checked: the ones training and prediction share. */
function network(fail, s) {
  if (!KINDS.includes(s.kind)) throw fail(`settings.kind must be one of ${KINDS.join(", ")} (got ${JSON.stringify(s.kind)})`);
  const out = { kind: s.kind };
  for (const name of ["hidden", "layers", "dropout", "lookback"]) out[name] = number(fail, s[name], `settings.${name}`, SETTINGS[name]);
  return out;
}

function device(fail, v) {
  if (!DEVICES.includes(v)) throw fail(`settings.device must be one of ${DEVICES.join(", ")} (got ${JSON.stringify(v)})`);
  return v;
}

export async function nnTrain({ params, gone, hooks }) {
  const fail = (message) => new Error(`model.nnTrain: ${message}`);
  const p = params ?? {};
  if (!isObject(p.settings)) throw fail("'settings' is missing; the op takes series and settings");
  const { start, step, inputs, rows } = readSeries(fail, p.series);
  const target = p.series.target;
  if (!Array.isArray(target) || target.length !== rows) throw fail(`series.target must be a list of ${rows} numbers, one a time of the inputs, null where there is none`);
  if (typeof p.series.targetName !== "string" || !p.series.targetName) throw fail("series.targetName is missing");
  const net = network(fail, p.settings);
  const settings = { ...net, device: device(fail, p.settings.device) };
  for (const name of ["epochs", "batchSize", "learningRate", "gradientClip", "validationFraction", "seed", "weightDecay"]) settings[name] = number(fail, p.settings[name], `settings.${name}`, SETTINGS[name]);
  // Settings with no value unless given: none is assumed for them.
  for (const name of ["forgetBias", "patience", "threads"]) settings[name] = p.settings[name] === null || p.settings[name] === undefined ? null : number(fail, p.settings[name], `settings.${name}`, SETTINGS[name]);
  if (!TRANSFORMS.includes(p.settings.targetTransform)) throw fail(`settings.targetTransform must be one of ${TRANSFORMS.join(", ")} (got ${JSON.stringify(p.settings.targetTransform)})`);
  settings.targetTransform = p.settings.targetTransform;
  const schedule = p.settings.learningRateSchedule ?? null;
  if (schedule !== null) {
    if (!isObject(schedule) || !Object.keys(schedule).length) throw fail("settings.learningRateSchedule must be {epoch: rate}, such as {\"0\": 0.001, \"10\": 0.0005}");
    for (const [k, v] of Object.entries(schedule)) {
      number(fail, Number(k), `settings.learningRateSchedule's epoch '${k}'`, { min: 0, whole: true });
      number(fail, v, `settings.learningRateSchedule[${k}]`, { above: 0 });
    }
  }
  settings.learningRateSchedule = schedule;
  if (rows < net.lookback) {
    throw fail(`the series have ${rows} times, and a window is ${net.lookback} steps (settings.lookback): there is not one whole window to train on. Give a longer record or a shorter lookback.`);
  }
  const build = await torchBuild(fail);

  const y = Float64Array.from(target, cell);
  return runScript(
    fail,
    SCRIPT,
    { mode: "train", build, inputs, rows, ...settings },
    async (dir) => {
      await writeFile(join(dir, "x.f64"), matrix(p.series, inputs, rows));
      await writeFile(join(dir, "y.f64"), Buffer.from(y.buffer));
    },
    async (dir, r) => {
      const weights = await readFile(join(dir, "weights.f32"));
      if (weights.length !== r.weights.count * 4) throw new Error(`model.nnTrain: the run wrote ${weights.length} bytes of weights for ${r.weights.count} of them`);
      const at = (row) => iso(start + row * step * 1000);
      const model = {
        format: FORMAT,
        ...net,
        step,
        inputs: inputs.map((name, k) => ({ name, ...r.scaling.inputs[k] })),
        target: { name: p.series.targetName, ...r.scaling.target },
        trained: {
          // The period the weights saw, and the one they were chosen on.
          start: at(r.samples.first),
          // The first input the first window read.
          inputsFrom: at(r.samples.first - net.lookback + 1),
          end: at(r.samples.lastTraining),
          ...(r.samples.validation ? { validationEnd: at(r.samples.last) } : {}),
          samples: r.samples.training,
          validationSamples: r.samples.validation,
          epochs: r.epochs,
          keptEpoch: r.keptEpoch,
          seed: settings.seed,
          learningRate: settings.learningRate,
          learningRateSchedule: settings.learningRateSchedule,
          weightDecay: settings.weightDecay,
          forgetBias: settings.forgetBias,
          patience: settings.patience,
          batchSize: settings.batchSize,
          gradientClip: settings.gradientClip,
          validationFraction: settings.validationFraction,
          // What the same seed repeats on: the device, its threads and the PyTorch build.
          device: r.device,
          threads: r.threads,
          torch: r.torch,
          scores: r.scores,
        },
        weights: { dtype: "float32", layout: r.weights.layout, data: weights.toString("base64") },
      };
      return {
        descriptor: null,
        summary: {
          model,
          run: {
            device: r.device, deviceWhy: r.deviceWhy, threads: r.threads, torch: r.torch, build, seconds: r.seconds,
            epochs: r.epochs, epochBatches: r.epochBatches, keptEpoch: r.keptEpoch, stopped: r.stopped, samples: r.samples, constantInputs: r.constantInputs,
            constantValues: r.constantValues, weights: r.weights.count, history: r.history, scores: r.scores, waited: r.waited, timeLimitS: r.timeLimitS, unscored: r.unscored ?? false,
          },
        },
      };
    },
    { gone, hooks, advice: "Give the run less to do: a shorter period, a shorter settings.lookback, fewer settings.epochs or fewer settings.hidden units." }
  );
}

export async function nnPredict({ params, gone }) {
  const fail = (message) => new Error(`model.nnPredict: ${message}`);
  const p = params ?? {};
  if (!isObject(p.settings)) throw fail("'settings' is missing; the op takes model, series and settings");
  const m = p.model;
  if (!isObject(m) || !FORMATS.has(m.format)) {
    throw fail(`'model' is not a model this function reads: its format is ${JSON.stringify(m?.format)}, and the one read is '${FORMAT}', which hydromcp:nn.train writes`);
  }
  if (!Array.isArray(m.inputs) || !isObject(m.target) || !isObject(m.weights) || typeof m.weights.data !== "string" || !Array.isArray(m.weights.layout)) {
    throw fail("'model' lacks its inputs, target or weights: it is not whole");
  }
  const net = network(fail, m);
  const names = m.inputs.map((i) => i.name);
  const { start, step, inputs, rows } = readSeries(fail, p.series, names);
  if (step !== m.step) throw fail(`the inputs are ${step} s apart, and the model was trained on a step of ${m.step} s`);
  if (rows < net.lookback) throw fail(`the inputs have ${rows} time(s), and the model reads the ${net.lookback} steps to each time it predicts: there is not one whole window`);
  const settings = {
    device: device(fail, p.settings.device),
    batchSize: number(fail, p.settings.batchSize, "settings.batchSize", SETTINGS.batchSize),
    threads: p.settings.threads === null || p.settings.threads === undefined ? null : number(fail, p.settings.threads, "settings.threads", SETTINGS.threads),
  };
  const build = await torchBuild(fail);

  return runScript(
    fail,
    SCRIPT,
    { mode: "predict", build, inputs, rows, ...net, ...settings, scaling: { inputs: m.inputs, target: m.target }, weights: { layout: m.weights.layout } },
    async (dir) => {
      await writeFile(join(dir, "x.f64"), matrix(p.series, inputs, rows));
      await writeFile(join(dir, "weights.f32"), Buffer.from(m.weights.data, "base64"));
    },
    async (dir, r) => {
      const bytes = await readFile(join(dir, "pred.f64"));
      const values = new Float64Array(bytes.buffer, bytes.byteOffset, bytes.length / 8);
      if (values.length !== rows) throw new Error(`model.nnPredict: the run wrote ${values.length} values for ${rows} times`);
      return {
        descriptor: null,
        summary: {
          start: iso(start),
          step,
          // A value a time of the inputs; null where the window to that time is not whole.
          values: Array.from(values, (v) => (Number.isFinite(v) ? Number(v.toPrecision(9)) : null)),
          run: { device: r.device, deviceWhy: r.deviceWhy, threads: r.threads, torch: r.torch, build, seconds: r.seconds, predicted: r.predicted, waited: r.waited },
        },
      };
    },
    { gone, advice: "Predict a shorter period." }
  );
}
