// model.noaaLstm (src/model/noaa-lstm.mjs, noaa_lstm.py): NOAA's trained LSTM for streamflow,
// run over hourly series.
//
//   - The model's answers: what NOAA's own code gave for the sample forcing its repository
//     ships, run apart from the image with the packages NOAA's code asks for
//     (test/generate/noaa-lstm.sh wrote test/data/noaa-lstm-reference.json), and the 24 values
//     NOAA's own integration test expects.
//   - What the op refuses, and an image without the model or without PyTorch.
//
// The image holds the model at the commit the reference was run at, and PyTorch only when it
// was built with it: built without, the tests that run the model are skipped.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getOp } from "../src/ops/index.mjs";
import { installed } from "../src/model/noaa-lstm.mjs";

// As in nn.test.mjs: the test files run at once, so each run here is given two threads.
process.env.HYDRO_NN_THREADS ??= "2";

const R = JSON.parse(await readFile(new URL("./data/noaa-lstm-reference.json", import.meta.url), "utf8"));
const BUILD = (await readFile(join(process.env.HYDRO_TORCH_DIR || "/opt/torch", "BUILD"), "utf8").catch(() => "none")).trim().split(/\s+/)[0];
const torch = { skip: BUILD === "cpu" || BUILD === "gpu" ? false : "the image has no PyTorch (built with TORCH=none)" };
const run = (params) => getOp("model.noaaLstm")({ params, inputs: {} });
const START = "2000-10-01T00:00:00Z";
const SITE = { elevation: R.site.elevation, slope: R.site.slope };
/** The op's params for the reference forcing, with the temperature as given. */
const call = (temperature, change = () => {}) => {
  const params = structuredClone({ series: { start: START, step: 3600, precipitation: R.precipitation, temperature }, site: SITE, settings: { device: "cpu" } });
  change(params);
  return params;
};
const kelvin = R.temperature.map((v) => v + 273.15);
/** Equal as the 32-bit numbers the network computes with, times the target's scale. */
const same = (got, want, what) => assert.ok(Math.abs(got - want) <= 2e-6, `${what}: ${got} is not ${want}`);

test("the image holds NOAA's model at the commit the reference was run at, and what it reads", async () => {
  const m = await installed();
  assert.equal(m.commit, R.commit);
  assert.equal(m.name, R.model);
  assert.deepEqual(m.inputs, R.inputs);
  assert.deepEqual([m.target, m.hidden_size, m.forcings, m.number_of_basins], [R.target, 126, ["aorc_hourly"], 515]);
  // Temperature is centred near 284: the model was trained on kelvin.
  assert.ok(m.center.TMP_2maboveground > 280 && m.center.TMP_2maboveground < 290);
});

test("the sample forcing gives what NOAA's own code gave, hour by hour, and the 24 values NOAA's test expects", torch, async () => {
  // As NOAA's test sends it, the temperature in degrees Celsius.
  const out = await run(call(R.temperature));
  const s = out.summary;
  assert.equal(out.descriptor, null);
  assert.deepEqual([s.start, s.step, s.depth.length, s.run.device], [START, 3600, R.precipitation.length, "cpu"]);
  R.asNoaaTests.depth_m.forEach((want, i) => same(s.depth[i], want * 1000, `hour ${i}`));
  R.noaaExpected_mm_h.forEach((want, i) => same(s.depth[i], want, `NOAA's expected value ${i}`));
  // NOAA's code lets no runoff below 0: the hours the network gave less are counted.
  const zeros = R.asNoaaTests.depth_m.filter((v) => v === 0).length;
  assert.ok(zeros > 2000 && s.belowZero >= zeros - 5 && s.belowZero <= zeros, `${s.belowZero} hours below zero, ${zeros} at zero in the reference`);
  assert.deepEqual([s.model.commit, s.model.name, s.model.inputs, s.model.target, s.model.sequence], [R.commit, R.model, R.inputs, R.target, 999]);

  // With the temperature in kelvin, which the model was trained on: runoff in every hour.
  const k = (await run(call(kelvin))).summary;
  R.kelvin.depth_m.forEach((want, i) => same(k.depth[i], want * 1000, `hour ${i}, kelvin`));
  assert.equal(k.belowZero, 0);
  assert.ok(Math.min(...k.depth) > 0.03);
});

test("the model carries its state: a run begun later gives other values at first, and comes nearer the longer run with the hours", torch, async () => {
  const whole = (await run(call(kelvin))).summary.depth;
  const from = 1200;
  const later = (await run(call(kelvin, (p) => {
    p.series.start = new Date(Date.parse(START) + from * 3600e3).toISOString();
    p.series.precipitation = p.series.precipitation.slice(from);
    p.series.temperature = p.series.temperature.slice(from);
  }))).summary.depth;
  assert.equal(later.length, whole.length - from);
  // From a state of zeros the first day is far off the longer run. Seven weeks on it is several
  // times nearer, and still not on it: on this forcing a cold start was 5% off after 1,200 hours
  //, so the hours before the first one wanted are the caller's to give.
  const off = (a, b) => {
    let sum = 0;
    for (let h = a; h < b; h++) sum += Math.abs(later[h] - whole[from + h]) / whole[from + h];
    return sum / (b - a);
  };
  const first = off(0, 24), last = off(later.length - 200, later.length);
  assert.ok(first > 0.1, `the first day is ${(100 * first).toFixed(1)}% off`);
  assert.ok(last < first / 3, `the last 200 hours are ${(100 * last).toFixed(1)}% off, the first day ${(100 * first).toFixed(1)}%`);
});

test("what the op refuses: a gap, another step, lists that do not match, a site that is no number", async () => {
  const refused = (change, pattern) => assert.rejects(() => run(call(kelvin, change)), pattern);
  await refused((p) => (p.series.temperature[7] = null), /model\.noaaLstm: series\.temperature has no number at 2000-10-01T07:00:00Z \(null\): the model carries its state from hour to hour and cannot run across a gap/);
  await refused((p) => (p.series.step = 86400), /model\.noaaLstm: series\.step is 86400 s, and the model runs by the hour \(3600 s\): it was trained on hourly values/);
  await refused((p) => p.series.temperature.pop(), /series\.temperature has 2399 values, and series\.precipitation 2400/);
  await refused((p) => (p.series.start = "soon"), /series\.start is not a date and time/);
  await refused((p) => delete p.site.slope, /site\.slope must be a number \(got undefined\)/);
  await refused((p) => (p.settings.device = "tpu"), /settings\.device must be one of auto, cpu, gpu/);
  await refused((p) => delete p.site, /'site' is missing; the op takes series, site and settings/);
});

/** The op with these in the environment, which it reads at each call. */
async function withEnv(env, body) {
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    return await body();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("an image without the model, one whose model reads something else, and one without PyTorch each say so", async () => {
  const dir = await mkdtemp(join(tmpdir(), "no-noaa-"));
  try {
    await withEnv({ HYDRO_NOAA_LSTM_DIR: join(dir, "absent") }, () =>
      assert.rejects(() => run(call(kelvin)), /model\.noaaLstm: the model is not installed at .*absent: this server's image predates the function\. Whoever runs the server rebuilds it \(docker compose up -d --build\)\./)
    );
    const m = await installed();
    await writeFile(join(dir, "model.json"), JSON.stringify({ ...m, dynamic_inputs: [...m.dynamic_inputs, "DSWRF_surface"] }));
    await withEnv({ HYDRO_NOAA_LSTM_DIR: dir }, () =>
      assert.rejects(() => run(call(kelvin)), /the installed model \(nh_AORC.*\) reads DSWRF_surface, which this op does not supply/)
    );
    await writeFile(join(dir, "BUILD"), "none\n");
    await withEnv({ HYDRO_TORCH_DIR: dir }, () =>
      assert.rejects(() => run(call(kelvin)), /model\.noaaLstm: this server's image was built without PyTorch, which the function runs on\. Whoever runs the server adds it: HYDRO_TORCH=cpu/)
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
