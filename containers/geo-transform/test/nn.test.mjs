// model.nnTrain and model.nnPredict (src/model/nn.mjs, nn.py): a network trained on series and
// run on them, by PyTorch.
//
//   - The network's arithmetic: a model with weights set by hand, predicted by the op and by an
//     LSTM written out here from its equations, which shares no code with PyTorch.
//   - Training: a relation that can be learned is learned, the same seed gives the same model,
//     and what a stored model predicts scores as the run said it did.
//   - What is missing, what is refused, and each way a run can end badly.
//
// The image holds PyTorch only when it was built with it (the Dockerfile's TORCH).
// Built without, the tests that need it are skipped, and the refusal of a call is tested.
// Everything runs on the CPU, where a seed repeats; one test lets the op choose.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getOp } from "../src/ops/index.mjs";
import { FORMAT, SETTINGS } from "../src/model/nn.mjs";

// The test files run at once, each in a process of its own, and a run takes every core it may
// unless told: two that each did held each other up a hundredfold. The service shares its cores
// among the runs it has under way; here each run is given two threads.
process.env.HYDRO_NN_THREADS ??= "2";

const BUILD = (await readFile(join(process.env.HYDRO_TORCH_DIR || "/opt/torch", "BUILD"), "utf8").catch(() => "none")).trim().split(/\s+/)[0];
const torch = { skip: BUILD === "cpu" || BUILD === "gpu" ? false : "the image has no PyTorch (built with TORCH=none)" };
const train = (params) => getOp("model.nnTrain")({ params, inputs: {} });
const predict = (params) => getOp("model.nnPredict")({ params, inputs: {} });

/** Numbers that repeat from a seed (mulberry32), so the series are the same every run. */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const START = "2001-01-01T00:00:00Z";
const DAY = 86400;
const SET = { kind: "lstm", hidden: 16, layers: 1, dropout: 0, lookback: 6, epochs: 60, batchSize: 64, learningRate: 0.01, gradientClip: 1, validationFraction: 0.2, seed: 7, device: "cpu", weightDecay: 0, targetTransform: "none" };
/** Rain and warmth, and a flow that is this day's rain, yesterday's and the day before's, less
 *  what the warmth of three days ago took: a relation a window of 6 days holds whole. */
function basin(rows = 700, seed = 1) {
  const r = random(seed);
  const rain = Array.from({ length: rows }, () => (r() < 0.4 ? 30 * r() ** 2 : 0));
  const warmth = Array.from({ length: rows }, (_, i) => 12 + 9 * Math.sin((2 * Math.PI * i) / 365) + 2 * (r() - 0.5));
  const flow = rain.map((_, i) => (i < 3 ? null : 5 + 0.5 * rain[i] + 0.3 * rain[i - 1] + 0.15 * rain[i - 2] - 0.1 * warmth[i - 3]));
  return { start: START, step: DAY, inputs: { rain, warmth }, target: flow, targetName: "flow" };
}
const nse = (obs, sim) => {
  const mean = obs.reduce((a, b) => a + b, 0) / obs.length;
  return 1 - obs.reduce((a, o, i) => a + (o - sim[i]) ** 2, 0) / obs.reduce((a, o) => a + (o - mean) ** 2, 0);
};

// ── the network's arithmetic ─────────────────────────────────────────────────────────

const sigmoid = (v) => 1 / (1 + Math.exp(-v));
/** An LSTM of `hidden` units read at its last step and one linear layer, from the equations
 *  (Hochreiter and Schmidhuber's cell with a forget gate, gates in the order PyTorch stores
 *  them: input, forget, cell, output). `w` holds each weight by PyTorch's name, row by row. */
function lstmByHand(window, w, hidden) {
  const features = window[0].length;
  let h = new Array(hidden).fill(0), c = new Array(hidden).fill(0);
  for (const x of window) {
    const gate = (g, j) => {
      const row = g * hidden + j;
      let s = w["lstm.bias_ih_l0"][row] + w["lstm.bias_hh_l0"][row];
      for (let k = 0; k < features; k++) s += w["lstm.weight_ih_l0"][row * features + k] * x[k];
      for (let k = 0; k < hidden; k++) s += w["lstm.weight_hh_l0"][row * hidden + k] * h[k];
      return s;
    };
    const next = h.map((_, j) => {
      const i = sigmoid(gate(0, j)), f = sigmoid(gate(1, j)), g = Math.tanh(gate(2, j)), o = sigmoid(gate(3, j));
      const cell = f * c[j] + i * g;
      return [o * Math.tanh(cell), cell];
    });
    h = next.map((n) => n[0]);
    c = next.map((n) => n[1]);
  }
  return w["head.bias"][0] + h.reduce((a, v, j) => a + w["head.weight"][j] * v, 0);
}

/** A model as model.nnTrain writes one, with these weights. */
function modelOf(w, { hidden, lookback, inputs, target }) {
  const features = inputs.length;
  const layout = [
    { name: "lstm.weight_ih_l0", shape: [4 * hidden, features] },
    { name: "lstm.weight_hh_l0", shape: [4 * hidden, hidden] },
    { name: "lstm.bias_ih_l0", shape: [4 * hidden] },
    { name: "lstm.bias_hh_l0", shape: [4 * hidden] },
    { name: "head.weight", shape: [1, hidden] },
    { name: "head.bias", shape: [1] },
  ];
  const flat = Float32Array.from(layout.flatMap((l) => w[l.name]));
  return { format: FORMAT, kind: "lstm", hidden, layers: 1, dropout: 0, lookback, step: DAY, inputs, target, weights: { dtype: "float32", layout, data: Buffer.from(flat.buffer).toString("base64") } };
}

test("a model with weights set by hand predicts what the LSTM's equations give, in the target's units", torch, async () => {
  const hidden = 3, lookback = 4;
  const r = random(42);
  const w = {};
  for (const [name, n] of [["lstm.weight_ih_l0", 4 * hidden * 2], ["lstm.weight_hh_l0", 4 * hidden * hidden], ["lstm.bias_ih_l0", 4 * hidden], ["lstm.bias_hh_l0", 4 * hidden], ["head.weight", hidden], ["head.bias", 1]]) {
    // As 32-bit numbers, which is what the model holds.
    w[name] = Array.from(Float32Array.from({ length: n }, () => 2 * r() - 1));
  }
  const inputs = [{ name: "rain", mean: 4, std: 6, min: 0, max: 30 }, { name: "warmth", mean: 12, std: 5, min: 0, max: 25 }];
  const target = { name: "flow", mean: 40, std: 15, min: 2, max: 300 };
  const rain = Array.from({ length: 12 }, () => 30 * r()), warmth = Array.from({ length: 12 }, () => 25 * r());
  const out = await predict({ model: modelOf(w, { hidden, lookback, inputs, target }), series: { start: START, step: DAY, inputs: { rain, warmth } }, settings: { device: "cpu", batchSize: 5 } });
  const s = out.summary;
  assert.deepEqual([s.start, s.step, s.values.length, s.run.predicted, s.run.device], [START, DAY, 12, 9, "cpu"]);
  assert.deepEqual(s.values.slice(0, 3), [null, null, null], "no value before the first whole window");
  for (let t = lookback - 1; t < 12; t++) {
    const window = Array.from({ length: lookback }, (_, k) => [(rain[t - lookback + 1 + k] - 4) / 6, (warmth[t - lookback + 1 + k] - 12) / 5]);
    const want = lstmByHand(window, w, hidden) * 15 + 40;
    assert.ok(Math.abs(s.values[t] - want) < 2e-4, `time ${t}: ${s.values[t]} is not ${want}`);
  }
});

test("a window with a missing input has no value, and the ones around it are as they were", torch, async () => {
  const b = basin(120);
  const model = (await train({ series: b, settings: { ...SET, epochs: 2 } })).summary.model;
  const whole = (await predict({ model, series: { start: b.start, step: DAY, inputs: b.inputs }, settings: { device: "cpu", batchSize: 256 } })).summary.values;
  const rain = b.inputs.rain.map((v, i) => (i === 40 ? null : v));
  const holed = (await predict({ model, series: { start: b.start, step: DAY, inputs: { ...b.inputs, rain } }, settings: { device: "cpu", batchSize: 256 } })).summary.values;
  holed.forEach((v, i) => {
    // A window is the 6 steps to its time: times 40 to 45 read the missing value.
    if (i >= 40 && i <= 45) assert.equal(v, null, `time ${i}`);
    else assert.equal(v, whole[i], `time ${i}`);
  });
});

// ── training ─────────────────────────────────────────────────────────────────────────

test("a relation a window holds is learned: the held-out fifth is given to an efficiency above 0.95", torch, async () => {
  const b = basin();
  const out = await train({ series: b, settings: SET });
  const { model, run } = out.summary;
  assert.equal(out.descriptor, null);
  // 695 times have a flow and the six steps to them (5 to 699): a fifth held out, the last ones.
  assert.deepEqual(run.samples, { training: 556, validation: 139, withGaps: 0, first: 5, lastTraining: 560, last: 699 });
  assert.deepEqual([run.device, run.epochs, run.stopped, run.history.loss.length, run.history.validationLoss.length], ["cpu", 60, null, 60, 60]);
  assert.ok(Number.isInteger(run.threads) && run.threads >= 1, `threads ${run.threads}`);
  assert.ok(run.history.loss[59] < run.history.loss[0] / 10, "the loss fell");
  assert.ok(run.scores.validation.nse > 0.95, `held-out efficiency ${run.scores.validation.nse}`);
  assert.ok(run.scores.training.nse > 0.95);
  assert.equal(run.scores.validation.n, 139);
  // The kept weights are the epoch's whose held-out loss was lowest.
  assert.equal(run.keptEpoch, run.history.validationLoss.indexOf(Math.min(...run.history.validationLoss)) + 1);

  assert.deepEqual([model.format, model.kind, model.hidden, model.layers, model.lookback, model.step], [FORMAT, "lstm", 16, 1, 6, DAY]);
  assert.deepEqual(model.inputs.map((i) => i.name), ["rain", "warmth"]);
  assert.equal(model.target.name, "flow");
  // The scaling is of the part trained on: the times to the last training window's.
  const seen = b.inputs.rain.slice(0, 561);
  const mean = seen.reduce((a, v) => a + v, 0) / seen.length;
  assert.ok(Math.abs(model.inputs[0].mean - mean) < 1e-9);
  assert.equal(model.inputs[0].max, Math.max(...seen));
  // Trained from the first time with a target and a whole window (the sixth day), its window from the first.
  assert.deepEqual([model.trained.start, model.trained.inputsFrom, model.trained.end, model.trained.validationEnd], ["2001-01-06T00:00:00Z", "2001-01-01T00:00:00Z", "2002-07-15T00:00:00Z", "2002-12-01T00:00:00Z"]);
  assert.deepEqual([model.trained.samples, model.trained.validationSamples, model.trained.seed, model.trained.device], [556, 139, 7, "cpu"]);
  // 4 gates of 16 units reading 2 inputs, 16 units and two biases, and the layer after them.
  assert.equal(run.weights, 4 * 16 * (2 + 16 + 2) + 16 + 1);
  assert.equal(Buffer.from(model.weights.data, "base64").length, run.weights * 4);
});

test("the same seed gives the same model, another seed another; what the model predicts scores as the run said", torch, async () => {
  const b = basin(400);
  const settings = { ...SET, epochs: 12 };
  const a = (await train({ series: b, settings })).summary;
  const again = (await train({ series: b, settings })).summary;
  assert.equal(again.model.weights.data, a.model.weights.data);
  assert.deepEqual(again.run.history, a.run.history);
  const other = (await train({ series: b, settings: { ...settings, seed: 8 } })).summary;
  assert.notEqual(other.model.weights.data, a.model.weights.data);

  // The stored model, run on the series it came from: the held-out times' values score as the
  // run reported, so the weights, the scaling and the windows are the ones it trained with.
  const values = (await predict({ model: a.model, series: { start: b.start, step: DAY, inputs: b.inputs }, settings: { device: "cpu", batchSize: 100 } })).summary.values;
  const held = Array.from({ length: a.run.samples.validation }, (_, k) => a.run.samples.last - k).reverse();
  assert.ok(Math.abs(nse(held.map((i) => b.target[i]), held.map((i) => values[i])) - a.run.scores.validation.nse) < 1e-5);
  const first = Array.from({ length: a.run.samples.training }, (_, k) => a.run.samples.first + k);
  assert.ok(Math.abs(nse(first.map((i) => b.target[i]), first.map((i) => values[i])) - a.run.scores.training.nse) < 1e-5);
});

test("times with no target are not trained on, nor are windows with a missing input; with nothing held out the last epoch is kept", torch, async () => {
  const b = basin(200);
  b.target = b.target.map((v, i) => (i % 10 === 0 ? null : v));
  b.inputs.warmth = b.inputs.warmth.map((v, i) => (i === 100 ? null : v));
  const { run, model } = (await train({ series: b, settings: { ...SET, epochs: 3, validationFraction: 0 } })).summary;
  // Times 5 to 199 that are not a tenth: 176. Of them 101 to 105 read the missing warmth.
  assert.deepEqual([run.samples.training, run.samples.validation, run.samples.withGaps], [171, 0, 5]);
  assert.deepEqual([run.keptEpoch, run.history.validationLoss, run.scores.validation, model.trained.validationEnd], [3, [], undefined, undefined]);
});

test("the op chooses where to run: the GPU when the container has one, and says why not otherwise", torch, async () => {
  const { run } = (await train({ series: basin(120), settings: { ...SET, epochs: 2, device: "auto" } })).summary;
  assert.ok(run.device === "gpu" || run.device === "cpu");
  assert.equal(run.build, BUILD);
  if (run.device === "gpu") assert.match(run.deviceWhy, /GB free of/);
  else assert.match(run.deviceWhy, BUILD === "cpu" ? /this image holds PyTorch's CPU build/ : /the container was given no GPU|GB free of/);

  // No GPU to see: asked for outright it is refused with the reason, and left to the op it is the CPU.
  const before = process.env.CUDA_VISIBLE_DEVICES;
  process.env.CUDA_VISIBLE_DEVICES = "";
  try {
    const why = BUILD === "cpu" ? /this image holds PyTorch's CPU build \(HYDRO_TORCH=cpu/ : /the container was given no GPU \(docker-compose\.gpu\.yml/;
    await assert.rejects(() => train({ series: basin(120), settings: { ...SET, epochs: 2, device: "gpu" } }), (e) => /model\.nnTrain: settings\.device is 'gpu', and /.test(e.message) && why.test(e.message));
    const cpu = (await train({ series: basin(120), settings: { ...SET, epochs: 2, device: "auto" } })).summary.run;
    assert.equal(cpu.device, "cpu");
    assert.match(cpu.deviceWhy, why);
  } finally {
    if (before === undefined) delete process.env.CUDA_VISIBLE_DEVICES;
    else process.env.CUDA_VISIBLE_DEVICES = before;
  }
});

// ── what is refused ──────────────────────────────────────────────────────────────────

test("a run too long for one call is not refused: it stops when the time is up, in an epoch if need be, with the best weights it has", torch, async () => {
  const before = process.env.HYDRO_GEO_OP_TIMEOUT_MS;
  // 20 s for the op leaves the run about 7.
  process.env.HYDRO_GEO_OP_TIMEOUT_MS = "20000";
  try {
    const began = Date.now();
    const { run, model } = (await train({ series: basin(3000), settings: { ...SET, hidden: 128, lookback: 200, epochs: 1000 } })).summary;
    assert.equal(run.stopped, "time");
    assert.ok(run.epochs >= 1 && run.epochs < 1000, `${run.epochs} epochs`);
    assert.ok(run.keptEpoch >= 1 && run.keptEpoch <= run.epochs);
    assert.ok(run.scores.validation && Number.isFinite(run.scores.validation.rmse));
    assert.ok(Buffer.from(model.weights.data, "base64").length > 0);
    assert.ok(Date.now() - began < 20000, "inside the op's time");
  } finally {
    if (before === undefined) delete process.env.HYDRO_GEO_OP_TIMEOUT_MS;
    else process.env.HYDRO_GEO_OP_TIMEOUT_MS = before;
  }
});

test("a run that turns out slower than it was measured stops with the epochs it has, and gives their model", torch, async () => {
  const before = process.env.HYDRO_GEO_OP_TIMEOUT_MS;
  // 13 s for the op leaves the training 1 s. An epoch here is one large batch, so there are
  // never the batches to measure a rate from, and the run is not refused: it starts, and stops.
  process.env.HYDRO_GEO_OP_TIMEOUT_MS = "13100";
  try {
    const { run, model } = (await train({ series: basin(800), settings: { ...SET, hidden: 128, lookback: 200, batchSize: 4096, epochs: 50, validationFraction: 0 } })).summary;
    assert.equal(run.stopped, "time");
    assert.ok(run.epochs >= 1 && run.epochs < 50, `${run.epochs} epochs`);
    assert.deepEqual([run.history.loss.length, run.keptEpoch, model.trained.epochs], [run.epochs, run.epochs, run.epochs]);
    assert.ok(Buffer.from(model.weights.data, "base64").length > 0);
  } finally {
    if (before === undefined) delete process.env.HYDRO_GEO_OP_TIMEOUT_MS;
    else process.env.HYDRO_GEO_OP_TIMEOUT_MS = before;
  }
});

test("settings outside what they may be, and series that cannot be trained on, are refused by name", async () => {
  const b = basin(120);
  const refused = (change, pattern) => {
    const params = structuredClone({ series: b, settings: { ...SET, epochs: 2 } });
    change(params);
    return assert.rejects(() => train(params), pattern);
  };
  // A setting is refused only where it could not mean anything: none has an upper limit but the
  // seed, which must be a whole number JSON carries exactly.
  const OPTIONAL = ["forgetBias", "patience", "threads"];
  for (const [name, { min, max, above, below, whole, ...other }] of Object.entries(SETTINGS)) {
    assert.deepEqual(other, {}, `${name} has a limit beyond what it must be`);
    assert.ok(max === undefined || name === "seed", `${name} has an upper limit`);
    if (min !== undefined) await refused((p) => (p.settings[name] = min - 1), new RegExp(`model\\.nnTrain: settings\\.${name} is ${min - 1}, and it must be ${min} or more`));
    if (max !== undefined) await refused((p) => (p.settings[name] = max * 2), new RegExp(`model\\.nnTrain: settings\\.${name} is .*, and it must be ${max} or less`));
    if (above !== undefined) await refused((p) => (p.settings[name] = above), new RegExp(`model\\.nnTrain: settings\\.${name} is ${above}, and it must be above ${above}`));
    if (below !== undefined) await refused((p) => (p.settings[name] = below), new RegExp(`model\\.nnTrain: settings\\.${name} is ${below}, and it must be below ${below}`));
    // An optional setting left out is no setting; the others must be given.
    if (!OPTIONAL.includes(name)) await refused((p) => delete p.settings[name], new RegExp(`model\\.nnTrain: settings\\.${name} must be a number \\(got undefined\\)`));
    if (whole) await refused((p) => (p.settings[name] = 1.5), new RegExp(`settings\\.${name} must be a whole number`));
  }
  await refused((p) => (p.settings.targetTransform = "exp"), /settings\.targetTransform must be one of none, log, sqrt \(got "exp"\)/);
  await refused((p) => (p.settings.learningRateSchedule = { 0: -1 }), /settings\.learningRateSchedule\[0\] is -1, and it must be above 0/);
  await refused((p) => (p.settings.learningRateSchedule = []), /settings\.learningRateSchedule must be \{epoch: rate\}/);
  await refused((p) => (p.settings.kind = "transformer"), /settings\.kind must be one of lstm \(got "transformer"\)/);
  await refused((p) => (p.settings.device = "tpu"), /settings\.device must be one of auto, cpu, gpu/);
  await refused((p) => delete p.settings, /'settings' is missing/);
  await refused((p) => (p.series.inputs = {}), /series\.inputs holds no series: a model needs one or more inputs/);
  await refused((p) => p.series.inputs.rain.pop(), /series\.inputs\.warmth has 120 values, and the series before it 119/);
  await refused((p) => p.series.target.pop(), /series\.target must be a list of 120 numbers/);
  await refused((p) => (p.series.start = "soon"), /series\.start is not a date and time/);
  await refused((p) => (p.settings.lookback = 121), /the series have 120 times, and a window is 121 steps \(settings\.lookback\): there is not one whole window to train on/);
});

test("settings far from the defaults run: the caller's to give, with no limit of the op's on them", torch, async () => {
  const b = basin(120);
  const { run, model } = (await train({ series: b, settings: { ...SET, hidden: 300, layers: 4, dropout: 0.95, lookback: 100, epochs: 1, batchSize: 100000, learningRate: 5, gradientClip: 5000, validationFraction: 0.9, seed: 2 ** 40 } })).summary;
  // 21 windows of 100 steps, of which nine tenths are held out.
  assert.deepEqual([run.samples.training, run.samples.validation, run.epochs, model.hidden, model.layers, model.trained.seed], [2, 19, 1, 300, 4, 2 ** 40]);
});

test("the settings beyond the basic ones run, and the model records each; early stopping stops early", torch, async () => {
  const b = basin(400);
  const { run, model } = (await train({ series: b, settings: { ...SET, epochs: 40, patience: 2, weightDecay: 0.001, learningRateSchedule: { 0: 0.02, 3: 0.005 }, forgetBias: 3, targetTransform: "sqrt", threads: 1 } })).summary;
  assert.equal(run.threads, 1);
  assert.deepEqual([model.trained.threads, model.trained.weightDecay, model.trained.learningRateSchedule, model.trained.forgetBias, model.trained.patience, model.target.transform], [1, 0.001, { 0: 0.02, 3: 0.005 }, 3, 2, "sqrt"]);
  if (run.stopped === "patience") assert.ok(run.epochs < 40 && run.epochs - run.keptEpoch >= 2, `${run.epochs} epochs, kept ${run.keptEpoch}`);
  // Scores in the target's own units, and a model that gives values in them, none below 0.
  assert.ok(run.scores.validation.nse > 0.5, `NSE ${run.scores.validation.nse}`);
  const values = (await predict({ model, series: { start: b.start, step: DAY, inputs: b.inputs }, settings: { device: "cpu", batchSize: 100 } })).summary.values;
  assert.ok(values.every((v) => v === null || v >= 0));
  // A transform the target cannot take is refused by the run.
  await assert.rejects(() => train({ series: { ...b, target: b.target.map((v) => v - 1000) }, settings: { ...SET, epochs: 2, targetTransform: "log" } }), /settings\.targetTransform is 'log', and the target has values below 0/);
});

test("the same seed and threads give the same weights, whatever else runs: runs take turns", torch, async () => {
  const b = basin(300);
  const settings = { ...SET, epochs: 4, threads: 2 };
  // Two at once: the second waits for the first, and both are what one alone gives.
  const [x, y] = await Promise.all([train({ series: b, settings }), train({ series: b, settings })]);
  assert.equal(x.summary.model.weights.data, y.summary.model.weights.data);
  assert.ok(x.summary.run.waited > 0 || y.summary.run.waited > 0, "one waited for the other");
  const alone = await train({ series: b, settings });
  assert.equal(alone.summary.model.weights.data, x.summary.model.weights.data);
});

test("a log or square-root transform gives no value below 0, wherever the network's own value falls", torch, async () => {
  const b = basin(400);
  // A target mostly 0, as a dry stream's flow is: the transforms are for such a target.
  const target = b.target.map((v, i) => (v === null ? null : b.inputs.rain[i] > 0 ? v : 0));
  for (const targetTransform of ["log", "sqrt"]) {
    const { model } = (await train({ series: { ...b, target }, settings: { ...SET, epochs: 10, targetTransform } })).summary;
    const values = (await predict({ model, series: { start: b.start, step: DAY, inputs: b.inputs }, settings: { device: "cpu", batchSize: 100 } })).summary.values.filter((v) => v !== null);
    assert.ok(values.every((v) => v >= 0), `${targetTransform}: least ${Math.min(...values)}`);
  }
});

test("values no network's numbers hold, and a seed past what JSON carries exactly, are refused in words", torch, async () => {
  const b = basin(120);
  await assert.rejects(() => train({ series: { ...b, inputs: { ...b.inputs, rain: b.inputs.rain.map((v, i) => (i === 7 ? 1e300 : v)) } }, settings: { ...SET, epochs: 2 } }), /series\.inputs\.rain has 1e\+300 at row 7, too large for the network's numbers \(float32\)/);
  await assert.rejects(() => train({ series: b, settings: { ...SET, epochs: 2, seed: 1e20 } }), /settings\.seed is 100000000000000000000, and it must be 9007199254740991 or less/);
});

test("no window with a target, and a target that never changes, are refused by the run", torch, async () => {
  const b = basin(120);
  // A few windows are enough to run, whatever they are worth.
  const few = (await train({ series: { ...b, target: b.target.map((v, i) => (i < 110 ? null : v)) }, settings: { ...SET, epochs: 2 } })).summary.run;
  assert.deepEqual([few.samples.training, few.samples.validation], [8, 2]);
  await assert.rejects(
    () => train({ series: { ...b, target: b.target.map((v, i) => (i < 5 ? v : null)) }, settings: { ...SET, epochs: 2 } }),
    /model\.nnTrain: 0 time\(s\) have a target value and the 6 steps of inputs to it: there is none to train on\. Give a longer record, a shorter settings\.lookback, or a smaller settings\.validationFraction\./
  );
  await assert.rejects(() => train({ series: { ...b, target: b.target.map(() => 3) }, settings: { ...SET, epochs: 2 } }), /model\.nnTrain: the target is 3\.0 at every time trained on: there is nothing to learn/);
});

test("a model that is not one, and inputs that are not the model's, are refused", torch, async () => {
  const b = basin(120);
  const model = (await train({ series: b, settings: { ...SET, epochs: 2 } })).summary.model;
  const series = { start: b.start, step: DAY, inputs: b.inputs };
  const settings = { device: "cpu", batchSize: 256 };
  await assert.rejects(() => predict({ model: { ...model, format: "keras" }, series, settings }), /model\.nnPredict: 'model' is not a model this function reads: its format is "keras", and the one read is 'hydromcp-nn\/1'/);
  await assert.rejects(() => predict({ model: { format: FORMAT }, series, settings }), /'model' lacks its inputs, target or weights/);
  // A model stored before the server was renamed (2026-10-28) passes the format check too.
  await assert.rejects(() => predict({ model: { format: "hydroagent-nn/1" }, series, settings }), /'model' lacks its inputs, target or weights/);
  await assert.rejects(() => predict({ model, series: { ...series, inputs: { rain: b.inputs.rain } }, settings }), /series\.inputs has no 'warmth', which the model reads/);
  await assert.rejects(() => predict({ model, series: { ...series, step: 3600 }, settings }), /the inputs are 3600 s apart, and the model was trained on a step of 86400 s/);
  await assert.rejects(() => predict({ model, series: { ...series, inputs: { rain: [1, 2], warmth: [1, 2] } }, settings }), /the inputs have 2 time\(s\), and the model reads the 6 steps to each time it predicts/);
  // Weights cut short, and weights that fit another network.
  const cut = { ...model, weights: { ...model.weights, data: Buffer.from(model.weights.data, "base64").subarray(0, 400).toString("base64") } };
  await assert.rejects(() => predict({ model: cut, series, settings }), /model\.nnPredict: the stored model holds 100 weights, and its own record of them describes 1297: it is not a model this function wrote, or it was changed/);
  await assert.rejects(() => predict({ model: { ...model, hidden: 8 }, series, settings }), /the stored model's weights do not fit the network its record describes/);
  // An input the model does not read is left out, and the rest give what they gave.
  const extra = (await predict({ model, series: { ...series, inputs: { ...b.inputs, wind: b.inputs.rain } }, settings })).summary.values;
  assert.deepEqual(extra, (await predict({ model, series, settings })).summary.values);
});

// ── an image without PyTorch, and a run that ends badly ──────────────────────────────

/** The op with these in the environment, which it reads at each call. */
async function withEnv(env, run) {
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    return await run();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("an image built without PyTorch: the call is refused in words for whoever runs the server", async () => {
  const dir = await mkdtemp(join(tmpdir(), "no-torch-"));
  try {
    const refusal = /this server's image was built without PyTorch, which the function runs on\. Whoever runs the server adds it: HYDRO_TORCH=cpu \(or gpu, for a machine with an NVIDIA GPU\) in the \.env beside docker-compose\.yml, then docker compose up -d --build\. A call cannot add it\./;
    const b = basin(120);
    // No folder at all, and a folder whose BUILD says none.
    await withEnv({ HYDRO_TORCH_DIR: join(dir, "absent") }, () => assert.rejects(() => train({ series: b, settings: SET }), refusal));
    await writeFile(join(dir, "BUILD"), "none\n");
    await withEnv({ HYDRO_TORCH_DIR: dir }, async () => {
      await assert.rejects(() => train({ series: b, settings: SET }), refusal);
      // A call that is wrong in itself is told so first.
      await assert.rejects(() => train({ series: b, settings: { ...SET, epochs: 0 } }), /settings\.epochs is 0, and it must be 1 or more/);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a run that ends badly says how: an error of its own, a fault, and its time running out", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nn-standin-"));
  try {
    await writeFile(join(dir, "BUILD"), "cpu 0\n");
    const standIn = async (body) => {
      const path = join(dir, "python");
      await writeFile(path, `#!/bin/sh\n${body}\n`);
      await chmod(path, 0o755);
      return { HYDRO_TORCH_DIR: dir, HYDRO_PYTHON: path };
    };
    const call = () => train({ series: basin(120), settings: SET });
    await withEnv(await standIn('echo "Traceback (most recent call last):"; echo "RuntimeError: something of PyTorch\'s own" >&2; exit 1'), () =>
      assert.rejects(call, /model\.nnTrain: the run stopped on an error of its own and gave no result\. It said: .*RuntimeError: something of PyTorch's own/)
    );
    await withEnv(await standIn("kill -SEGV $$"), () => assert.rejects(call, /model\.nnTrain: the run ended on a fault of its own \(SIGSEGV\), as one that runs out of memory does, and nothing was stored/));
    // A run that leaves a refusal of its own: its words, under the op's name.
    await withEnv(await standIn(`echo '{"error": "the target is 3 at every time trained on"}' > "$2/result.json"`), () => assert.rejects(call, /^Error: model\.nnTrain: the target is 3 at every time trained on$/));
    await withEnv({ ...(await standIn("sleep 30")), HYDRO_GEO_OP_TIMEOUT_MS: "7000" }, async () => {
      const began = Date.now();
      await assert.rejects(call, /model\.nnTrain: the run was stopped after 2 s, the time left of the 7 s a call is given, without finishing, and nothing was stored\. Give the run less to do: a shorter period, a shorter settings\.lookback/);
      assert.ok(Date.now() - began < 6000);
    });
    // Stopped from outside while it was scored: the weights it kept were written before the
    // scoring, and the model is given without scores.
    const partial = JSON.stringify({
      device: "cpu", deviceWhy: "", threads: 1, torch: "stand-in", epochs: 3, epochBatches: null, keptEpoch: 2, stopped: null, seconds: 1,
      samples: { training: 90, validation: 20, withGaps: 0, first: 5, lastTraining: 94, last: 114 },
      history: { loss: [1, 0.5, 0.4], validationLoss: [1, 0.6, 0.7] },
      scaling: { inputs: [{ mean: 0, std: 1, min: 0, max: 1 }, { mean: 0, std: 1, min: 0, max: 1 }], target: { mean: 0, std: 1, min: 0, max: 1, transform: "none" } },
      constantInputs: [], constantValues: [], weights: { layout: [{ name: "head.bias", shape: [1] }], count: 1 },
    });
    await withEnv({ ...(await standIn(`printf '\\0\\0\\0\\0' > "$2/weights.f32"; echo '${partial}' > "$2/partial.json"; sleep 30`)), HYDRO_GEO_OP_TIMEOUT_MS: "7000" }, async () => {
      const { run, model } = (await call()).summary;
      assert.deepEqual([run.scores, run.unscored, run.keptEpoch, model.trained.scores], [null, true, 2, null]);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a run that waited too long for its turn is refused at once, saying so; one whose caller went is not started, or is ended", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nn-turns-"));
  try {
    await writeFile(join(dir, "BUILD"), "cpu 0\n");
    // A stand-in for Python whose every run takes 12 s and then refuses, so the turns are timed.
    const path = join(dir, "python");
    await writeFile(path, `#!/bin/sh\nsleep 12\necho '{"error": "done"}' > "$2/result.json"\n`);
    await chmod(path, 0o755);
    const short = { series: basin(120), settings: SET };
    const run = (gone) => getOp("model.nnTrain")({ params: short, inputs: {}, gone });
    await withEnv({ HYDRO_TORCH_DIR: dir, HYDRO_PYTHON: path, HYDRO_GEO_OP_TIMEOUT_MS: "20000" }, async () => {
      // Behind a run of 12 s, the next has 3 s of its 20 left: it is told now, and not started
      // to be stopped with nothing.
      // Which of the two gets the turn first is the pool's, and on a loaded machine either may: one
      // runs, and the other waits for it and is refused.
      const settled = await Promise.allSettled([run(), run()]);
      const ranFirst = settled.findIndex((r) => /^model\.nnTrain: done$/.test(r.reason?.message));
      assert.ok(ranFirst >= 0, settled.map((r) => r.reason?.message).join(" | "));
      const [first, second] = [settled[ranFirst], settled[1 - ranFirst]];
      assert.match(first.reason.message, /^model\.nnTrain: done$/);
      assert.match(second.reason.message, /^model\.nnTrain: the service is busy: this run waited 1\d s for the 1 run\(s\) ahead of it, which left \d s of the 20 s a call is given, too little to start it\. Nothing was run: call again when those are done\.$/);
      // A caller gone while its run waits gives up its place at once.
      let leave;
      const running = run().catch((e) => e);
      // Give the first run its turn before the second asks for one: the two are not queued in the
      // order they are called, and on a loaded machine the second could go first.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const waiting = run(new Promise((resolve) => (leave = resolve)));
      setTimeout(leave, 300);
      const left = Date.now();
      await assert.rejects(waiting, /the caller stopped waiting before the run's turn came; it was not started/);
      assert.ok(Date.now() - left < 2000, "not held to the run ahead");
      await running;
      // A caller gone while its run is under way ends it, and the next has no wait.
      let quit;
      const began = Date.now();
      const ended = run(new Promise((resolve) => (quit = resolve)));
      setTimeout(quit, 1000);
      await assert.rejects(ended, /the caller stopped waiting, and the run was ended/);
      assert.ok(Date.now() - began < 4000, `ended after ${Date.now() - began} ms`);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a run followed as a job writes its epochs as it goes, has no call's time limit, and a cancel stops it with the best weights it has", torch, async () => {
  let dir;
  let stop;
  const cancelled = new Promise((resolve) => (stop = resolve));
  const hooks = { waiting: () => {}, started: (d) => (dir = d), cancelled };
  const running = getOp("model.nnTrain")({ params: { series: basin(400), settings: { ...SET, epochs: 5000 } }, inputs: {}, hooks });
  const seen = [];
  const giveUp = Date.now() + 120_000;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const p = dir ? JSON.parse(await readFile(join(dir, "progress.json"), "utf8").catch(() => "null")) : null;
    if (p) seen.push(p);
    if (p?.epochsDone >= 3) break;
    assert.ok(Date.now() < giveUp, "three epochs within two minutes");
  }
  stop();
  const { summary } = await running;
  assert.equal(summary.run.stopped, "cancelled");
  assert.ok(summary.run.epochs >= 3 && summary.run.epochs < 5000, `${summary.run.epochs} epochs`);
  assert.equal(summary.run.timeLimitS, null, "a job has no call's time limit");
  assert.ok(summary.model.weights.data.length > 0, "the weights it had are kept");
  assert.ok(summary.run.scores.training.n > 0, "and scored");
  const last = seen.at(-1);
  assert.deepEqual([last.phase, last.epochs], ["training", 5000]);
  assert.equal(last.loss.length, last.epochsDone, "a loss each epoch done");
  assert.ok(last.trainingSeconds > 0 && last.trainingSeconds <= last.seconds);
  assert.ok(seen.every((p, i) => i === 0 || p.epochsDone >= seen[i - 1].epochsDone), "epochs only go up");
});
