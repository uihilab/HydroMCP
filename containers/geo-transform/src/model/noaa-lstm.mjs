// NOAA's LSTM for streamflow, run over hourly series: the op behind the gateway
// function hydromcp:model.noaaLstm. The model is NOAA-OWP/lstm's, at the commit the image
// pins (Dockerfile, stage noaa-lstm): /opt/noaa-lstm holds the class that defines its network,
// the weights NOAA trained and model.json, which says what the model reads, in what order, and
// the scaling it was trained under. The work is PyTorch's, in the script beside this file
// (noaa_lstm.py), run as nn.mjs runs its own.
//
// The model is a trained one and takes what it was trained on: hourly precipitation and air
// temperature, the mean elevation of the basin and its mean slope. It carries its state from
// hour to hour, starting from none, so it runs over the series whole and cannot cross a gap.
// It gives the runoff over each hour as a depth on the basin, in mm; the flow is the caller's
// area times that, which the gateway function works out.
//
// The op reads the forcing as it is given: what a value's unit must be is said by the gateway
// function, which holds a stored series to its units. NOAA's own test sends the model
// temperature in degrees Celsius, and the op gives what NOAA's code gives for it.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cell, iso, isObject, number, runScript, torchBuild } from "./nn.mjs";

const home = () => process.env.HYDRO_NOAA_LSTM_DIR || "/opt/noaa-lstm";
const SCRIPT = fileURLToPath(new URL("./noaa_lstm.py", import.meta.url));
const fail = (message) => new Error(`model.noaaLstm: ${message}`);

/** The model's step: it was trained on hourly values, and NOAA's code runs it by the hour. */
const STEP = 3600;
/** What the op is sent for each input the model names, by the model's own names for them
 *  (AORC's for the forcing, CAMELS's for the basin). */
const SENT = {
  APCP_surface: { from: "series", name: "precipitation" },
  TMP_2maboveground: { from: "series", name: "temperature" },
  elev_mean: { from: "site", name: "elevation" },
  slope_mean: { from: "site", name: "slope" },
};

/** The model the image holds, as its model.json describes it. */
export async function installed() {
  const text = await readFile(join(home(), "model.json"), "utf8").catch(() => null);
  if (text === null) throw fail(`the model is not installed at ${home()}: this server's image predates the function. Whoever runs the server rebuilds it (docker compose up -d --build).`);
  const m = JSON.parse(text);
  const inputs = [...m.dynamic_inputs, ...m.static_attributes];
  const unknown = inputs.filter((name) => !SENT[name]);
  if (unknown.length) throw fail(`the installed model (${m.name}) reads ${unknown.join(", ")}, which this op does not supply: it was written for a model of ${Object.keys(SENT).join(", ")}`);
  return { ...m, inputs, target: m.target_variables[0] };
}

export async function noaaLstm({ params, gone }) {
  const p = params ?? {};
  for (const part of ["series", "site", "settings"]) {
    if (!isObject(p[part])) throw fail(`'${part}' is missing; the op takes series, site and settings`);
  }
  const start = typeof p.series.start === "string" ? Date.parse(p.series.start) : NaN;
  if (!Number.isFinite(start)) throw fail(`series.start is not a date and time (${JSON.stringify(p.series.start)})`);
  if (p.series.step !== STEP) throw fail(`series.step is ${JSON.stringify(p.series.step)} s, and the model runs by the hour (${STEP} s): it was trained on hourly values`);
  let rows;
  for (const name of ["precipitation", "temperature"]) {
    const values = p.series[name];
    if (!Array.isArray(values) || !values.length) throw fail(`series.${name} must be a list of numbers, one an hour`);
    if (rows !== undefined && values.length !== rows) throw fail(`series.${name} has ${values.length} values, and series.precipitation ${rows}`);
    rows = values.length;
    const gap = values.findIndex((v) => typeof v !== "number" || !Number.isFinite(v));
    if (gap >= 0) throw fail(`series.${name} has no number at ${iso(start + gap * STEP * 1000)} (${JSON.stringify(values[gap])}): the model carries its state from hour to hour and cannot run across a gap`);
  }
  const site = { elevation: number(fail, p.site.elevation, "site.elevation"), slope: number(fail, p.site.slope, "site.slope") };
  if (!["auto", "cpu", "gpu"].includes(p.settings.device)) throw fail(`settings.device must be one of auto, cpu, gpu (got ${JSON.stringify(p.settings.device)})`);

  const model = await installed();
  const build = await torchBuild(fail);
  const value = (name) => (SENT[name].from === "site" ? () => site[SENT[name].name] : (i) => cell(p.series[SENT[name].name][i]));
  const columns = model.inputs.map(value);
  const x = new Float64Array(rows * columns.length);
  for (let i = 0; i < rows; i++) for (let k = 0; k < columns.length; k++) x[i * columns.length + k] = columns[k](i);

  return runScript(
    fail,
    SCRIPT,
    {
      build, home: home(), rows, inputs: model.inputs, hidden: model.hidden_size, weights: model.weights, device: p.settings.device,
      center: model.inputs.map((name) => model.center[name]), scale: model.inputs.map((name) => model.scale[name]),
      targetCenter: model.center[model.target], targetScale: model.scale[model.target],
    },
    (dir) => writeFile(join(dir, "x.f64"), Buffer.from(x.buffer)),
    async (dir, r) => {
      const bytes = await readFile(join(dir, "depth.f64"));
      const depth = new Float64Array(bytes.buffer, bytes.byteOffset, bytes.length / 8);
      if (depth.length !== rows) throw new Error(`model.noaaLstm: the run wrote ${depth.length} values for ${rows} hours`);
      return {
        descriptor: null,
        summary: {
          start: iso(start),
          step: STEP,
          // The runoff over each hour, as a depth on the basin in mm.
          depth: Array.from(depth, (v) => Number(v.toPrecision(9))),
          belowZero: r.belowZero,
          model: {
            name: model.name, commit: model.commit, inputs: model.inputs, target: model.target, hidden: model.hidden_size, trainedOn: model.forcings,
            basins: model.number_of_basins, trainStart: model.train_start_date, trainEnd: model.train_end_date, sequence: model.seq_length, neuralhydrology: model.package_version,
            center: model.center, scale: model.scale,
          },
          run: { device: r.device, deviceWhy: r.deviceWhy, threads: r.threads, torch: r.torch, build, seconds: r.seconds, waited: r.waited },
        },
      };
    },
    { gone, advice: "Run a shorter period." }
  );
}
