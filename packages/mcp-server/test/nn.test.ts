// hydromcp:nn.train and hydromcp:nn.predict (src/hydromcp/nn.ts), the host's half: the
// series read and put on one set of times, the settings a call leaves out, the model stored and
// read back, and the prediction stored as a series. Offline: a stand-in answers for the geo
// service, records what it was sent and gives back a result of the right shape. The network's
// own answers are tested where PyTorch is (containers/geo-transform test/nn.test.mjs), and the
// two together by the live spec (geo-specs/nn.ts).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer as httpServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { NN_DEFAULTS, NN_PREDICT, NN_TRAIN } from "../src/hydromcp/nn.ts";

const TRAIN = "hydromcp:nn.train";
const PREDICT = "hydromcp:nn.predict";
let ctx: ServerContext;
let client: Client;
let blobRoot: string;
let service: Server;
let session: string;
/** What the stand-in was last sent, and what it answers with in place of a result. */
let sent: any;
let answer: ((body: any) => unknown) | undefined;
/** The stand-in's jobs (a training run is started in the background): done at once,
 *  unless `holding`, when they stay running until a test moves them on. */
interface Held { state: string; progress?: unknown; reply: any; cancelled: boolean; estimate?: { seconds: number; runs: number }; ranSeconds?: number }
/** The estimate the next job is given, as the service gives one from earlier runs. */
let nextEstimate: { seconds: number; runs: number } | undefined;
const held = new Map<string, Held>();
let holding = false;
const before0 = process.env.GEO_CONTAINER_URL;

const DAY = 86400;
const day = (i: number, from = "2010-01-01T00:00:00Z") => new Date(Date.parse(from) + i * DAY * 1000).toISOString().replace(".000Z", "Z");

/** The reply the ops give for what they were sent: a model of the settings, or a value a time. */
function result(body: any) {
  const p = body.params;
  if (body.op === "model.nnPredict") {
    const rows = Object.values(p.series.inputs as Record<string, unknown[]>)[0].length;
    return {
      descriptor: null,
      summary: {
        start: p.series.start,
        step: p.series.step,
        // Each time's value is its place in the inputs sent, so a test can tell which it is.
        values: Array.from({ length: rows }, (_, i) => (i < p.model.lookback - 1 ? null : i)),
        run: { device: "cpu", deviceWhy: "this image holds PyTorch's CPU build", threads: 4, torch: "2.14.1+cpu", build: "cpu", seconds: 0.2, predicted: rows - p.model.lookback + 1 },
      },
    };
  }
  const { series, settings } = p;
  const rows = series.target.length;
  const withTarget = series.target.filter((v: unknown) => v !== null).length;
  const held = Math.round(withTarget * settings.validationFraction);
  const at = (i: number) => new Date(Date.parse(series.start) + i * series.step * 1000).toISOString().replace(".000Z", "Z");
  const scores = { training: { nse: 0.91, rmse: 3.2, bias: 0.1, n: withTarget - held }, ...(held ? { validation: { nse: 0.8123456, rmse: 4.5, bias: -0.3, n: held } } : {}) };
  const model = {
    format: "hydromcp-nn/1", kind: settings.kind, hidden: settings.hidden, layers: settings.layers, dropout: settings.dropout, lookback: settings.lookback, step: series.step,
    inputs: Object.keys(series.inputs).map((name) => ({ name, mean: 2, std: 3, min: 0, max: 40 })),
    target: { name: series.targetName, mean: 50, std: 20, min: 1, max: 400 },
    trained: { start: at(0), end: at(rows - 1 - held), ...(held ? { validationEnd: at(rows - 1) } : {}), samples: withTarget - held, validationSamples: held, epochs: settings.epochs, keptEpoch: 3, seed: settings.seed, device: "cpu", torch: "2.14.1+cpu", scores },
    weights: { dtype: "float32", layout: [{ name: "head.bias", shape: [1] }], data: Buffer.from(new Float32Array([0.5]).buffer).toString("base64") },
  };
  return {
    descriptor: null,
    summary: {
      model,
      run: {
        device: "cpu", deviceWhy: "this image holds PyTorch's CPU build", threads: 4, torch: "2.14.1+cpu", build: "cpu", seconds: 1.234, epochs: settings.epochs, keptEpoch: 3, stopped: null,
        samples: { training: withTarget - held, validation: held, withGaps: 0 }, constantInputs: [], weights: 1,
        history: { loss: Array.from({ length: settings.epochs }, (_, i) => 1 / (i + 1)), validationLoss: held ? Array.from({ length: settings.epochs }, (_, i) => 1.2 / (i + 1)) : [] },
        scores,
      },
    },
  };
}

before(async () => {
  service = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      const reply = (status: number, body: unknown) => {
        res.statusCode = status;
        res.end(JSON.stringify(body));
      };
      const at = /^\/job\/([^/]+)(\/result|\/cancel)?$/.exec(req.url ?? "");
      if (at) {
        const job = held.get(at[1]);
        if (!job) return reply(404, { error: { message: "no job" } });
        if (at[2] === "/result") return job.state === "running" ? reply(409, { error: { message: "not ended" } }) : reply(job.reply.error ? 400 : 200, job.reply);
        if (at[2] === "/cancel") job.cancelled = true;
        return reply(200, {
          job: at[1], op: "model.nnTrain", state: job.state, seconds: 1,
          ...(job.estimate ? { estimate: job.estimate } : {}), ...(job.ranSeconds !== undefined ? { ranSeconds: job.ranSeconds } : {}),
          ...(job.state === "running" ? { progress: job.progress ?? null, ...(job.cancelled ? { cancelling: true } : {}) } : {}),
        });
      }
      sent = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const out = answer ? answer(sent) : result(sent);
      if (!sent.background) return reply(200, out);
      const id = `job${held.size + 1}-${Date.now()}`;
      held.set(id, { state: holding ? "running" : (out as any).error ? "failed" : "done", reply: out, cancelled: false, ...(nextEstimate ? { estimate: nextEstimate } : {}) });
      reply(202, { job: id });
    });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  process.env.GEO_CONTAINER_URL = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
  blobRoot = await mkdtemp(join(tmpdir(), "nn-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "nn-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
  session = await ctx.store.createSession();
});

after(async () => {
  await client.close();
  await ctx.close();
  await new Promise((resolve) => service.close(resolve));
  await rm(blobRoot, { recursive: true, force: true });
  if (before0 === undefined) delete process.env.GEO_CONTAINER_URL;
  else process.env.GEO_CONTAINER_URL = before0;
});

const invoke = (id: string, inputs: unknown) => client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs, session } }) as Promise<any>;
const text = (r: any): string => r.content[0].text;
/** `n` daily [time, value] pairs from `from`, each value `base` plus its place. */
const pairs = (n: number, base: number, from?: string): [string, number | null][] => Array.from({ length: n }, (_, i) => [day(i, from), base + i]);
async function stored(series: [string, number | null][], units: string, standard_name: string, step = "P1D"): Promise<string> {
  const put = await ctx.store.put(session, series, { kind: "timeseries", units, standard_name, temporal: { start: series[0][0], end: series[series.length - 1][0], step }, forceHandle: true });
  return put.kind === "handle" ? put.descriptor.handle : "";
}
/** A basin's three series, 60 days of each. */
const basin = () => ({ flow: pairs(60, 100), rain: pairs(60, 0), warmth: pairs(60, 10) });
const SMALL = { lookback: 5, epochs: 4 };

test("described: two remote functions, with every setting's default in the description, found by what they do", async () => {
  for (const [id, fn] of [[TRAIN, NN_TRAIN], [PREDICT, NN_PREDICT]] as const) {
    const d = (await client.callTool({ name: "describe_analysis_function", arguments: { id } }) as any).structuredContent.descriptor;
    assert.equal(d.runtime, "remote");
    assert.deepEqual(d.inputs.map((i: any) => i.name), ["data", "args", "params"]);
    for (const field of d.inputs.find((i: any) => i.name === "params").fields) assert.ok(field.default !== undefined, `${id} params.${field.name} has no default`);
    assert.match(d.limits, /PyTorch in the server's image/);
    assert.equal(fn.remote, true);
  }
  const fields = (fn: typeof NN_TRAIN, name: string) => fn.inputs.find((i) => i.name === name)!.fields!;
  assert.deepEqual(fields(NN_TRAIN, "args").map((x) => [x.name, x.required]), [["target", true], ["start", false], ["end", false], ["aggregate", false], ["wait", false]]);
  assert.deepEqual(fields(NN_TRAIN, "params").map((x) => x.name), ["kind", "lookback", "hidden", "layers", "dropout", "epochs", "batchSize", "learningRate", "gradientClip", "validationFraction", "patience", "weightDecay", "learningRateSchedule", "forgetBias", "targetTransform", "seed", "threads", "device"]);
  assert.deepEqual(fields(NN_PREDICT, "args").map((x) => [x.name, x.required]), [["model", true], ["start", false], ["end", false]]);
  for (const filter of ["train a neural network", "LSTM", "machine learning", "data driven model"]) {
    const listed = (await client.callTool({ name: "list_analysis_functions", arguments: { filter } }) as any).structuredContent.functions.map((x: any) => x.id);
    assert.ok(listed.indexOf(TRAIN) >= 0 && listed.indexOf(TRAIN) < 2, `'${filter}' finds nn.train: ${listed.slice(0, 4)}`);
  }
  // The two are found together: a caller with a trained model is shown both, and reads which is which.
  const listed = (await client.callTool({ name: "list_analysis_functions", arguments: { filter: "predict with a trained model" } }) as any).structuredContent.functions.map((x: any) => x.id);
  assert.ok(listed.indexOf(PREDICT) >= 0 && listed.indexOf(PREDICT) < 2, `'predict with a trained model' finds nn.predict: ${listed.slice(0, 4)}`);
});

test("train: stored series are sent on the times they share, every setting left out is sent and named, and the model is stored", async () => {
  const b = basin();
  const data = { flow: await stored(b.flow, "m3/s", "discharge"), rain: await stored(b.rain, "mm", "precipitation"), warmth: await stored(b.warmth, "degC", "air_temperature") };
  const r = await invoke(TRAIN, { data, args: { target: "flow" } });
  assert.ok(!r.isError, text(r));
  assert.equal(sent.op, "model.nnTrain");
  const { series, settings } = sent.params;
  assert.deepEqual([series.start, series.step, series.targetName, Object.keys(series.inputs)], ["2010-01-01T00:00:00Z", DAY, "flow", ["rain", "warmth"]]);
  assert.deepEqual([series.inputs.rain.length, series.inputs.rain[59], series.inputs.warmth[0], series.target[0], series.target[59]], [60, 59, 10, 100, 159]);
  const { seed, ...rest } = settings;
  const { predictBatchSize: _, ...defaults } = NN_DEFAULTS;
  // Every default, as the op takes none of its own; the settings that are off unless given, null.
  assert.deepEqual(rest, { ...defaults, learningRateSchedule: null, forgetBias: null, patience: null, threads: null }, "every default, as the op takes none of its own");
  assert.ok(Number.isInteger(seed) && seed >= 0);

  const s = r.structuredContent;
  assert.equal(s.kind, "handle");
  const d = s.descriptor;
  assert.deepEqual([d.kind, d.dtype, d.method], ["model", "hydromcp-nn/1", "LSTM trained by hydromcp:nn.train (PyTorch 2.14.1+cpu)"]);
  assert.deepEqual([...d.derived_from].sort(), Object.values(data).sort());
  assert.deepEqual(d.summary, { keys: 11, inputs: 2, lookback: 365, hidden: 64, layers: 1, weights: 1, trainedOn: 48, heldOutNse: 0.8123 });
  assert.deepEqual(d.preview, { gives: "flow (m3/s)", from: ["rain (mm)", "warmth (degC)"], step: "P1D", lookback: 365, trained: "2010-01-01T00:00:00Z to 2010-02-17T00:00:00Z", use: "hydromcp:nn.predict, as args.model" });
  // What the store holds: the model with what each series said of itself, weights and all.
  const model: any = await ctx.get(d.handle);
  assert.deepEqual(model.inputs, [{ name: "rain", mean: 2, std: 3, min: 0, max: 40, units: "mm", standard_name: "precipitation" }, { name: "warmth", mean: 2, std: 3, min: 0, max: 40, units: "degC", standard_name: "air_temperature" }]);
  assert.deepEqual(model.target, { name: "flow", mean: 50, std: 20, min: 1, max: 400, units: "m3/s", standard_name: "discharge" });
  assert.equal(model.weights.data, Buffer.from(new Float32Array([0.5]).buffer).toString("base64"));
  // The reply carries the model's record and not its weights.
  assert.equal(s.model.weights, undefined);
  assert.equal(s.model.target.units, "m3/s");
  assert.deepEqual(s.settings.defaulted, ["params.kind", "params.hidden", "params.layers", "params.dropout", "params.lookback", "params.epochs", "params.batchSize", "params.learningRate", "params.gradientClip", "params.validationFraction", "params.seed", "params.device", "params.weightDecay", "params.targetTransform", "args.start", "args.end"]);
  assert.equal(s.settings.seed, seed);
  assert.deepEqual([s.history.loss.length, s.history.loss[2], s.scores.validation.nse], [30, 0.333333, 0.8123456]);
  assert.match(text(r), /Trained an LSTM of 64 units to give flow \(m3\/s\) from rain \(mm\), warmth \(degC\), reading the 365 step\(s\) of P1D to each time\./);
  // Where the run went, without the server's build: that is the device's reason, said when the call chose it.
  assert.match(text(r), /30 epoch\(s\) on the CPU, 4 thread\(s\) in 1\.23 s\./);
  assert.doesNotMatch(text(r), /HYDRO_TORCH|this image holds/);
  assert.match(text(r), /Kept the weights of epoch 3, whose loss on the held-out \(validation\) times was the lowest\. On the held-out times, which chose that epoch and so flatter it a little: efficiency \(NSE\) 0\.8123, RMSE 4\.5 m3\/s, bias \(model minus observed\) -0\.3 over/);
  assert.match(text(r), /pass its handle as args\.model to hydromcp:nn\.predict/);
  assert.match(text(r), new RegExp(`Not given and taken by default: kind, hidden, .*targetTransform, start, end\\. Seed ${seed} repeats the run on the same device, threads \\(4\\) and PyTorch \\(2\\.14\\.1\\+cpu\\)`));
});

test("train: every setting the description names is read: given, it changes what the op is sent and is not called a default", async () => {
  const base = { data: basin(), args: { target: "flow" }, params: { seed: 5 } };
  await invoke(TRAIN, base);
  const plain = JSON.stringify(sent.params);
  const VALUES: Record<string, unknown> = {
    kind: "gru", lookback: 7, hidden: 32, layers: 2, dropout: 0.3, epochs: 9, batchSize: 16, learningRate: 0.01, gradientClip: 5, validationFraction: 0.1, seed: 6, device: "cpu", start: day(3), end: day(50),
    patience: 3, weightDecay: 0.01, learningRateSchedule: { 0: 0.01, 5: 0.001 }, forgetBias: 3, targetTransform: "log", threads: 2,
  };
  for (const input of NN_TRAIN.inputs.filter((i) => i.name !== "data")) {
    for (const field of input.fields!) {
      // args.aggregate changes a call only where the target is on a longer step: its own test,
      // below. args.wait changes how long the call waits, not the run: the jobs' tests.
      if (field.required || field.name === "aggregate" || field.name === "wait") continue;
      const r = await invoke(TRAIN, { ...base, [input.name]: { ...(base as any)[input.name], [field.name]: VALUES[field.name] } });
      assert.ok(!r.isError, `${input.name}.${field.name}: ${text(r)}`);
      assert.notEqual(JSON.stringify(sent.params), plain, `${input.name}.${field.name} = ${JSON.stringify(VALUES[field.name])} changed nothing`);
      assert.ok(!r.structuredContent.settings.defaulted.includes(`${input.name}.${field.name}`), `${input.name}.${field.name} was given and is listed as defaulted`);
    }
  }
  // A run the service stopped short when the call's time was up: the reply says how far it got and what gives it more.
  answer = (body) => {
    const out: any = result(body);
    Object.assign(out.summary.run, { epochs: 12, stopped: "time", epochBatches: { done: 3, of: 7 }, timeLimitS: 115, waited: 4.2 });
    return out;
  };
  const short = await invoke(TRAIN, base);
  answer = undefined;
  assert.match(text(short), /12 epoch\(s\) on the CPU, 4 thread\(s\) in 1\.23 s, the last 3 of its 7 batches: stopped there, short of the 30 asked for, as the call's time \(115 s\) ran out, and kept the best weights it had\. Fewer windows/);
  assert.match(text(short), /It waited 4\.2 s for the runs ahead of it\./);
  assert.deepEqual([short.structuredContent.run.epochs, short.structuredContent.run.stopped, short.structuredContent.run.epochBatches], [12, "time", { done: 3, of: 7 }]);
  // Stopped early on the held-out loss.
  answer = (body) => {
    const out: any = result(body);
    Object.assign(out.summary.run, { epochs: 8, stopped: "patience" });
    return out;
  };
  assert.match(text(await invoke(TRAIN, { ...base, params: { seed: 5, patience: 3 } })), /8 epoch\(s\) on the CPU, 4 thread\(s\) in 1\.23 s: stopped there, short of the 30 asked for, as the held-out loss had not improved for params\.patience epochs\./);
  answer = undefined;
  // The device's reason is said when the call chose the device.
  assert.match(text(await invoke(TRAIN, { ...base, params: { seed: 5, device: "cpu" } })), /on the CPU, 4 thread\(s\) \(this image holds PyTorch's CPU build\)/);

  // Settings by PyTorch's and neuralhydrology's names are read as ours; any other is said.
  const aliased = await invoke(TRAIN, { ...base, params: { seed: 5, lr: 0.02, batch_size: 8, hidden_size: 16, seq_length: 4, initial_forget_bias: 3, colour: "blue" } });
  assert.ok(!aliased.isError, text(aliased));
  assert.deepEqual([sent.params.settings.learningRate, sent.params.settings.batchSize, sent.params.settings.hidden, sent.params.settings.lookback, sent.params.settings.forgetBias], [0.02, 8, 16, 4, 3]);
  assert.match(text(aliased), /params\.colour is no setting of this function and was not read; the settings are kind, lookback, /);

  // The same seed is sent as given, so the run is the one asked for.
  await invoke(TRAIN, base);
  assert.equal(sent.params.settings.seed, 5);
  assert.match(text(await invoke(TRAIN, { ...base, params: { seed: 1.5 } })), /seed must be a whole number/);
  assert.match(text(await invoke(TRAIN, { ...base, params: { epochs: "many" } })), /params\.epochs must be a number/);
});

test("train: series that do not line up: the shared period is used and said, the target's missing times are not trained on, and the rest is refused", async () => {
  const b = basin();
  // Rain starts 4 days late and warmth ends 6 early; the flow lacks two days and has a missing value.
  const flow = b.flow.filter((_, i) => i !== 20 && i !== 21).map(([t, v], i): [string, number | null] => [t, i === 30 ? null : v]);
  let r = await invoke(TRAIN, { data: { flow, rain: b.rain.slice(4), warmth: b.warmth.slice(0, 54) }, args: { target: "flow" }, params: SMALL });
  assert.ok(!r.isError, text(r));
  let s = sent.params.series;
  assert.deepEqual([s.start, s.inputs.rain.length, s.inputs.rain[0], s.inputs.warmth[49], s.target.length], ["2010-01-05T00:00:00Z", 50, 4, 63, 50]);
  // Days 20 and 21 are rows 16 and 17 of the shared period; the missing value was the 31st the flow has, day 32.
  assert.deepEqual([s.target[0], s.target[15], s.target[16], s.target[17], s.target[18], s.target[28]], [104, 119, null, null, 122, null]);
  assert.match(text(r), /The inputs cover different periods; the one they share is 2010-01-05T00:00:00Z to 2010-02-23T00:00:00Z\./);
  assert.match(text(r), /1 time\(s\) of data\.flow in the period have no value and were not trained on\./);
  assert.deepEqual(r.structuredContent.notes.length, 2);

  // A period asked for: the targets from its start, the inputs from a window before it, where they reach.
  r = await invoke(TRAIN, { data: b, args: { target: "flow", start: "2010-01-10T12:00:00Z", end: day(40) }, params: SMALL });
  s = sent.params.series;
  assert.deepEqual([s.start, s.inputs.rain.length, s.target[3], s.target[4], s.target[34]], ["2010-01-07T00:00:00Z", 35, null, 110, 140]);

  // A break outside the period asked for is no matter: years fetched to train on and a later
  // year, with the years between left out. Inside it, it is refused as before.
  const broken = { flow: [...b.flow.slice(0, 40), ...pairs(20, 200, day(100))], rain: [...b.rain.slice(0, 40), ...pairs(20, 0, day(100))], warmth: [...b.warmth.slice(0, 40), ...pairs(20, 10, day(100))] };
  r = await invoke(TRAIN, { data: broken, args: { target: "flow", end: day(39) }, params: SMALL });
  assert.ok(!r.isError, text(r));
  assert.deepEqual([sent.params.series.start, sent.params.series.inputs.rain.length], ["2010-01-01T00:00:00Z", 40]);
  const model = r.structuredContent.descriptor.handle;
  r = await invoke(PREDICT, { data: { rain: broken.rain, warmth: broken.warmth }, args: { model, start: day(110) } });
  assert.ok(!r.isError, text(r));
  // The window before 2010-04-21 reaches back four days, to the 17th, inside the later part.
  assert.deepEqual([sent.params.series.start, sent.params.series.inputs.rain.length], [day(106), 14]);
  r = await invoke(TRAIN, { data: broken, args: { target: "flow" }, params: SMALL });
  assert.ok(r.isError);
  assert.match(text(r), /data\.rain is not evenly spaced: 2010-02-09T00:00:00Z is followed by 2010-04-11T00:00:00Z/);
  r = await invoke(TRAIN, { data: broken, args: { target: "flow", start: day(70), end: day(80) }, params: SMALL });
  assert.ok(r.isError);
  assert.match(text(r), /data\.rain has no time inside the period asked for, from 2010-03-12T00:00:00Z to 2010-03-22T00:00:00Z; it runs 2010-01-01T00:00:00Z to 2010-04-30T00:00:00Z/);

  sent = undefined;
  const refused = async (inputs: unknown, pattern: RegExp) => {
    const out = await invoke(TRAIN, inputs);
    assert.ok(out.isError, text(out));
    assert.match(text(out), pattern);
  };
  await refused({ data: b, args: {} }, /args\.target is required: the name in data of the series the model learns to give \(data has flow, rain, warmth\)/);
  await refused({ data: b, args: { target: "discharge" } }, /args\.target is 'discharge', and data has no series of that name \(it has flow, rain, warmth\)/);
  await refused({ data: { flow: b.flow }, args: { target: "flow" } }, /data holds the target, flow, and nothing to give it from/);
  await refused({ data: { ...b, rain: b.rain.filter((_, i) => i !== 9) }, args: { target: "flow" } }, /data\.rain is not evenly spaced: 2010-01-09T00:00:00Z is followed by 2010-01-11T00:00:00Z, and its step is 86400 s\. A network reads its inputs as steps of one length: put the series on a regular step first \(hydrolang:analyze\.stats\.gapfiller\)/);
  await refused({ data: { ...b, warmth: b.warmth.filter((_, i) => i % 2 === 0) }, args: { target: "flow" } }, /the inputs must share one step: data\.rain is 86400 s apart and data\.warmth 172800 s/);
  await refused({ data: { ...b, warmth: pairs(60, 10, "2010-01-01T06:00:00Z") }, args: { target: "flow" } }, /the inputs must fall on the same times: data\.warmth starts 2010-01-01T06:00:00Z, which is not a whole number of steps \(86400 s\) from data\.rain's 2010-01-01T00:00:00Z/);
  await refused({ data: { ...b, flow: pairs(60, 100, "2010-01-01T06:00:00Z") }, args: { target: "flow" } }, /data\.flow has a value at 2010-01-01T06:00:00Z, which is not one of the inputs' times: they are 86400 s apart from 2010-01-01T00:00:00Z\. Bring the target and the inputs to the same times first, or give args\.aggregate\./);
  await refused({ data: { ...b, flow: pairs(10, 100, "2012-01-01T00:00:00Z") }, args: { target: "flow" } }, /data\.flow has no value inside the inputs' period, 2010-01-01T00:00:00Z to 2010-03-01T00:00:00Z/);
  await refused({ data: { ...b, rain: [1, 2, 3] }, args: { target: "flow" } }, /data\.rain must be a series with times/);
  await refused({ data: { ...b, rain: [...b.rain.slice(0, 5), b.rain[2]] }, args: { target: "flow" } }, /data\.rain is not in time order: 2010-01-05T00:00:00Z is followed by 2010-01-03T00:00:00Z/);
  await refused({ data: b, args: { target: "flow", start: "soon" } }, /args\.start is not a date and time/);
  await refused({ data: b, args: { target: "flow", start: "2011-01-01" } }, /data\.rain has no time inside the period asked for, from 2011-01-01T00:00:00Z; it runs 2010-01-01T00:00:00Z to 2010-03-01T00:00:00Z/);
  assert.equal(sent, undefined, "each refused before the service is called");
});

test("train: a daily target from hourly inputs is said, and args.aggregate brings the inputs to its step, as predict does after", async () => {
  // Twenty days of hours: rain 1 an hour, warmth the hour's place; flow once a day at midnight.
  const hours = 20 * 24;
  const at = (i: number) => new Date(Date.parse("2010-01-01T00:00:00Z") + i * 3600e3).toISOString().replace(".000Z", "Z");
  const rain = Array.from({ length: hours }, (_, i): [string, number] => [at(i), 1]);
  const warmth = Array.from({ length: hours }, (_, i): [string, number] => [at(i), i]);
  const flow = pairs(20, 100);
  let r = await invoke(TRAIN, { data: { flow, rain, warmth }, args: { target: "flow" }, params: SMALL });
  assert.ok(!r.isError, text(r));
  assert.equal(sent.params.series.step, 3600);
  assert.match(text(r), /data\.flow is a value every P1D and the inputs every PT1H: the model learns flow at its times from the inputs' steps before each, and nn\.predict gives a value every PT1H\. args\.aggregate \(e\.g\. \{"rain": "sum"\}\) brings the inputs to flow's step first\./);

  r = await invoke(TRAIN, { data: { flow, rain, warmth }, args: { target: "flow", aggregate: { rain: "sum" } }, params: SMALL });
  assert.ok(!r.isError, text(r));
  const s = sent.params.series;
  // A day counts its own 24 hours: rain sums to 24, warmth (not named) averages.
  assert.deepEqual([s.step, s.start, s.inputs.rain.length, s.inputs.rain[0], s.inputs.warmth[0], s.inputs.warmth[1], s.target[0], s.target[19]], [86400, "2010-01-01T00:00:00Z", 20, 24, 11.5, 35.5, 100, 119]);
  assert.match(text(r), /The inputs were brought to P1D \(rain sum, warmth mean\): a step counts the values from its time to the next\./);
  assert.match(text(r), /args\.aggregate does not name warmth: averaged to the target's step\./);
  assert.doesNotMatch(text(r), /is a value every P1D and the inputs every PT1H/);
  const model = r.structuredContent.descriptor.handle;
  const held: any = await ctx.get(model);
  assert.deepEqual(held.aggregate, { methods: { rain: "sum", warmth: "mean" }, inputStep: 3600, origin: "2010-01-01T00:00:00Z" });
  // The model's predictions take hourly inputs and bring them to days the same way.
  const later = (i: number) => new Date(Date.parse("2010-03-01T00:00:00Z") + i * 3600e3).toISOString().replace(".000Z", "Z");
  const p = await invoke(PREDICT, { data: { rain: Array.from({ length: 240 }, (_, i) => [later(i), 2]), warmth: Array.from({ length: 240 }, (_, i) => [later(i), 1]) }, args: { model } });
  assert.ok(!p.isError, text(p));
  assert.deepEqual([sent.params.series.step, sent.params.series.inputs.rain.length, sent.params.series.inputs.rain[0], sent.params.series.inputs.warmth[3]], [86400, 10, 48, 1]);
  const hourlyAgain = await invoke(PREDICT, { data: { rain: pairs(15, 0), warmth: pairs(15, 10) }, args: { model } });
  assert.match(text(hourlyAgain), /the inputs are 86400 s apart, and the model was trained on inputs 3600 s apart \(PT1H\), brought to P1D\. Give them on that step\./);
});

test("train: times with a space and no zone are UTC, a date alone as args.end is its whole day, and what was found before a run goes with its failure", async () => {
  const hours = 20 * 24;
  const at = (i: number) => new Date(Date.parse("2010-01-01T00:00:00Z") + i * 3600e3).toISOString().replace(".000Z", "Z");
  // Rain with its times as CSV files and pandas write them; warmth and flow with a zone.
  const rain = Array.from({ length: hours }, (_, i): [string, number] => [at(i).replace("T", " ").replace("Z", ""), i % 24]);
  const warmth = Array.from({ length: hours }, (_, i): [string, number] => [at(i), 1]);
  const flow = pairs(20, 100);
  let r = await invoke(TRAIN, { data: { flow, rain, warmth }, args: { target: "flow", aggregate: { rain: "sum" }, end: "2010-01-20" }, params: SMALL });
  assert.ok(!r.isError, text(r));
  const s = sent.params.series;
  // Read in the server's own zone, the rain would be hours off the others. Each day is its own
  // 24 hours, 0 to 23, the last day whole.
  assert.deepEqual([s.start, s.inputs.rain.length, s.inputs.rain[0], s.inputs.rain[19], s.target[19]], ["2010-01-01T00:00:00Z", 20, 276, 276, 119]);

  // A run that fails: the warning found before it goes with the failure, as it may be why.
  answer = () => ({ error: { message: "model.nnTrain: the run was stopped after 60 s, the time left of the 115 s a call is given, without finishing, and nothing was stored. Give the run less to do." } });
  r = await invoke(TRAIN, { data: { flow, rain, warmth }, args: { target: "flow" }, params: SMALL });
  answer = undefined;
  assert.ok(r.isError);
  assert.match(text(r), /the run was stopped after 60 s.* Found before the run: data\.flow is a value every P1D and the inputs every PT1H/);

  // Stopped while it was scored: the weights it kept, without scores, said so.
  answer = (body) => {
    const out: any = result(body);
    Object.assign(out.summary.run, { scores: null, unscored: true, stopped: "time" });
    out.summary.model.trained.scores = null;
    return out;
  };
  r = await invoke(TRAIN, { data: basin(), args: { target: "flow" }, params: SMALL });
  answer = undefined;
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /The call's time ran out while the model was being scored, so it has no scores: score it with nn\.predict and hydrolang:analyze\.stats\.efficiencies\./);
  assert.match(text(r), /where a run stopped for time ends depends on how busy the machine is, so this one may not be repeated\./);
  assert.equal(r.structuredContent.descriptor.summary.heldOutNse, undefined);
});

test("train: what the data itself gives away is said: an input that is the target, one that never changes, and records of time and value", async () => {
  const b = basin();
  // The target given again as an input: the window to each time holds the answer.
  let r = await invoke(TRAIN, { data: { ...b, again: b.flow }, args: { target: "flow" }, params: SMALL });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /data\.again is the same series as the target, data\.flow: the window to each time holds that time's own value, so the model reads the answer and its scores say nothing of how it does without it\./);
  assert.doesNotMatch(text(r), /data\.rain is the same series/);

  // An input the run found constant.
  answer = (body) => {
    const out: any = result(body);
    Object.assign(out.summary.run, { constantInputs: ["warmth"], constantValues: [10] });
    return out;
  };
  r = await invoke(TRAIN, { data: b, args: { target: "flow" }, params: SMALL });
  answer = undefined;
  assert.match(text(r), /data\.warmth is 10 at every time trained on: the model learned nothing from it, and a prediction where it differs is not to be trusted\./);

  // Records of a time and a value are read as pairs.
  const records = (xs: [string, number | null][]) => xs.map(([time, value]) => ({ time, value }));
  r = await invoke(TRAIN, { data: { flow: records(b.flow), rain: records(b.rain), warmth: b.warmth }, args: { target: "flow" }, params: SMALL });
  assert.ok(!r.isError, text(r));
  assert.deepEqual([sent.params.series.inputs.rain[5], sent.params.series.target[5]], [5, 105]);
});

test("predict: the stored model is read by handle and sent whole, the inputs go by its names, and the values are stored as the series it gives", async () => {
  const b = basin();
  const data = { flow: await stored(b.flow, "m3/s", "discharge"), rain: await stored(b.rain, "mm", "precipitation"), warmth: await stored(b.warmth, "degC", "air_temperature") };
  const trained = await invoke(TRAIN, { data, args: { target: "flow" }, params: { ...SMALL, seed: 11 } });
  const model = trained.structuredContent.descriptor.handle;

  // New inputs, of which rain goes past what the model saw of it (0 to 40).
  const later = { rain: await stored(pairs(20, 30, day(100)), "mm", "precipitation"), warmth: await stored(pairs(20, 10, day(100)), "degC", "air_temperature") };
  const r = await invoke(PREDICT, { data: later, args: { model } });
  assert.ok(!r.isError, text(r));
  assert.equal(sent.op, "model.nnPredict");
  const p = sent.params;
  assert.deepEqual([p.model.format, p.model.lookback, p.model.inputs.map((i: any) => i.name), p.model.target.units, p.model.weights.data.length > 0], ["hydromcp-nn/1", 5, ["rain", "warmth"], "m3/s", true]);
  assert.deepEqual([p.series.start, p.series.step, p.series.inputs.rain.length, Object.keys(p.series.inputs)], ["2010-04-11T00:00:00Z", DAY, 20, ["rain", "warmth"]]);
  assert.deepEqual(p.settings, { device: "auto", batchSize: 1024, threads: null });

  const s = r.structuredContent;
  assert.equal(s.kind, "handle");
  const d = await ctx.store.getDescriptor(s.descriptor.handle);
  assert.deepEqual([d.kind, d.units, d.standard_name], ["timeseries", "m3/s", "discharge"]);
  // The first value is a window after the inputs begin: the fifth day.
  assert.deepEqual(d.temporal, { start: "2010-04-15T00:00:00Z", end: "2010-04-30T00:00:00Z", step: "P1D" });
  assert.deepEqual([...(d.derived_from ?? [])].sort(), [model, later.rain, later.warmth].sort());
  const series = (await ctx.get(d.handle)) as [string, number][];
  assert.deepEqual([series.length, series[0], series[15]], [16, ["2010-04-15T00:00:00Z", 4], ["2010-04-30T00:00:00Z", 19]]);
  assert.deepEqual([s.count, s.missing, s.inputs, s.target], [16, 0, ["rain", "warmth"], { name: "flow", units: "m3/s", standard_name: "discharge" }]);
  assert.deepEqual(s.settings.defaulted, ["params.device", "params.batchSize", "args.start", "args.end"]);
  assert.match(text(r), /Gave flow \(m3\/s\) at 16 time\(s\), 2010-04-15T00:00:00Z to 2010-04-30T00:00:00Z, from rain, warmth with the stored model \(LSTM of 64 units, reading 5 step\(s\) of P1D; trained on 2010-01-01T00:00:00Z to/);
  assert.match(text(r), /Each value is the model's for that time from the window of 5 step\(s\) of inputs to it\./);
  assert.match(text(r), /rain goes outside what the model was trained on \(0 to 40\) at 9 time\(s\), up to 49: there the model extrapolates\./);

  // A period asked for: the inputs sent go back a window before it, and the values start at it.
  const again = await invoke(PREDICT, { data: later, args: { model, start: day(110), end: day(115) }, params: { device: "cpu", batchSize: 50000 } });
  assert.ok(!again.isError, text(again));
  assert.deepEqual([sent.params.series.start, sent.params.series.inputs.rain.length, sent.params.settings], ["2010-04-17T00:00:00Z", 10, { device: "cpu", batchSize: 50000, threads: null }]);
  const cut = (await ctx.get(again.structuredContent.descriptor.handle)) as [string, number][];
  assert.deepEqual([cut.length, cut[0], cut[5]], [6, ["2010-04-21T00:00:00Z", 4], ["2010-04-26T00:00:00Z", 9]]);
  assert.deepEqual(again.structuredContent.settings.defaulted, []);
});

test("predict: what the reply says of the values: windows with a gap, values below 0, an input the model does not read", async () => {
  const b = basin();
  const trained = await invoke(TRAIN, { data: b, args: { target: "flow" }, params: SMALL });
  const model = trained.structuredContent.descriptor.handle;
  // Series sent inline were never described: the model holds no units for them.
  const held: any = await ctx.get(model);
  assert.deepEqual([held.inputs[0].units, held.target.units, held.target.standard_name], [undefined, undefined, undefined]);

  answer = (body) => {
    const out: any = result(body);
    out.summary.values = out.summary.values.map((v: number | null, i: number) => (i === 8 || i === 9 ? null : v === null ? null : i === 12 ? -3 : v));
    return out;
  };
  const r = await invoke(PREDICT, { data: { rain: pairs(15, 0), warmth: pairs(15, 10), wind: pairs(15, 2) }, args: { model } });
  answer = undefined;
  assert.ok(!r.isError, text(r));
  assert.deepEqual(Object.keys(sent.params.series.inputs), ["rain", "warmth"]);
  const s = r.structuredContent;
  assert.deepEqual([s.count, s.missing], [9, 2]);
  assert.match(text(r), /data\.wind is not among the model's inputs and was not read\./);
  assert.match(text(r), /2 time\(s\) have no value: an input is missing in the window to them\./);
  assert.match(text(r), /1 value\(s\) are below 0, which flow never was in training: the network has no rule against it; params\.targetTransform 'sqrt' or 'log' in nn\.train gives none\./);
  const d = await ctx.store.getDescriptor(s.descriptor.handle);
  assert.deepEqual([d.units, d.standard_name], ["unknown", "unknown:flow"]);
  const series = (await ctx.get(d.handle)) as [string, number | null][];
  assert.deepEqual([series.length, series[4], series[8]], [11, ["2010-01-09T00:00:00Z", null], ["2010-01-13T00:00:00Z", -3]]);

  // The model sent beside the inputs, in data, is taken from there.
  const inData = await invoke(PREDICT, { data: { model, rain: pairs(15, 0), warmth: pairs(15, 10) }, args: {} });
  assert.ok(!inData.isError, text(inData));
  assert.deepEqual(Object.keys(sent.params.series.inputs), ["rain", "warmth"]);
});

test("predict: inputs that are not the model's: another unit is said, and another step, one left out, a handle that is no model are refused", async () => {
  const b = basin();
  const data = { flow: await stored(b.flow, "m3/s", "discharge"), rain: await stored(b.rain, "mm", "precipitation"), warmth: await stored(b.warmth, "degC", "air_temperature") };
  const model = (await invoke(TRAIN, { data, args: { target: "flow" }, params: SMALL })).structuredContent.descriptor.handle;
  sent = undefined;
  const refused = async (inputs: unknown, pattern: RegExp) => {
    const out = await invoke(PREDICT, inputs);
    assert.ok(out.isError, text(out));
    assert.match(text(out), pattern);
  };
  const inches = await stored(pairs(15, 0), "in", "precipitation");
  const said = await invoke(PREDICT, { data: { rain: inches, warmth: data.warmth }, args: { model } });
  assert.ok(!said.isError, text(said));
  assert.match(text(said), /The stored data\.rain is in in, and the model was trained on it in mm: it was run as given\./);
  sent = undefined;
  const hourly = (base: number): [string, number][] => Array.from({ length: 30 }, (_, i) => [new Date(Date.parse("2010-01-01T00:00:00Z") + i * 3600e3).toISOString(), base + i]);
  await refused({ data: { rain: hourly(0), warmth: hourly(10) }, args: { model } }, /the inputs are 3600 s apart, and the model was trained on a step of 86400 s \(P1D\)\. Bring them to its step first\./);
  await refused({ data: { rain: data.rain }, args: { model } }, /data\.warmth is required: the model reads rain \(mm\), warmth \(degC\), and data has rain/);
  await refused({ data: { rain: data.rain, warmth: data.warmth }, args: {} }, /args\.model is required: the handle of a model hydromcp:nn\.train stored/);
  await refused({ data: { rain: data.rain, warmth: data.warmth }, args: { model: data.flow } }, /args\.model is not a model hydromcp:nn\.train stored: the handle holds a timeseries/);
  await refused({ data: { rain: data.rain, warmth: data.warmth }, args: { model: "the one from before" } }, /args\.model is not a model hydromcp:nn\.train stored: "the one from before" is not a handle of this session/);
  await refused({ data: { rain: pairs(3, 0), warmth: pairs(3, 10) }, args: { model } }, /the inputs reach from 2010-01-01T00:00:00Z over 3 time\(s\), and the model reads the 5 steps to each time it gives: no time asked for has a whole window\. Give inputs that start 4 step\(s\) before the first time wanted\./);
});

test("the op's refusals read in the call's names, and a service that is down, older, or built without PyTorch says so", async () => {
  const base = { data: basin(), args: { target: "flow" }, params: SMALL };
  answer = () => ({ error: { message: "model.nnTrain: settings.hidden is 0, and it must be 1 or more", kind: "refusal" } });
  let r = await invoke(TRAIN, { ...base, params: { hidden: 0 } });
  assert.ok(r.isError);
  assert.match(text(r), /failed: params\.hidden is 0, and it must be 1 or more/);
  answer = () => ({ error: { message: "model.nnTrain: the series have 60 times, and a window is 365 steps (settings.lookback): there is not one whole window to train on. Give a longer record or a shorter lookback." } });
  assert.match(text(await invoke(TRAIN, { data: basin(), args: { target: "flow" } })), /failed: the series have 60 times, and a window is 365 steps \(params\.lookback\)/);
  answer = () => ({ error: { message: "model.nnTrain: series.inputs.rain has 59 values, and the series before it 60" } });
  assert.match(text(await invoke(TRAIN, base)), /failed: data\.rain has 59 values/);
  answer = () => ({ error: { message: "model.nnTrain: the call's time ran out before one batch of 256 windows was trained (107 s): a smaller settings.batchSize, a shorter settings.lookback or fewer settings.hidden units takes less a batch" } });
  assert.match(text(await invoke(TRAIN, base)), /before one batch of 256 windows was trained \(107 s\): a smaller params\.batchSize, a shorter params\.lookback or fewer params\.hidden units takes less a batch/);
  answer = () => ({ error: { message: "model.nnTrain: the run ended on a fault of its own (SIGKILL), as one that runs out of memory does, and nothing was stored. A smaller settings.batchSize, settings.lookback or settings.hidden takes less memory, and the server's HYDRO_MEMORY_LIMIT gives a run more. It said: nothing" } });
  assert.match(text(await invoke(TRAIN, base)), /A smaller params\.batchSize, params\.lookback or params\.hidden takes less memory, and the server's HYDRO_MEMORY_LIMIT gives a run more\./);

  // Built without PyTorch: the service's words reach the caller whole, for it to pass on.
  const none = "this server's image was built without PyTorch, which the function runs on. Whoever runs the server adds it: HYDRO_TORCH=cpu (or gpu, for a machine with an NVIDIA GPU) in the .env beside docker-compose.yml, then docker compose up -d --build. A call cannot add it.";
  answer = (body) => ({ error: { message: `${body.op}: ${none}`, kind: "refusal" } });
  r = await invoke(TRAIN, base);
  assert.ok(r.isError);
  assert.ok(text(r).includes(`invoke hydromcp:nn.train failed: ${none}`), text(r));
  answer = undefined;
  const model = (await invoke(TRAIN, base)).structuredContent.descriptor.handle;
  answer = (body) => ({ error: { message: `${body.op}: ${none}`, kind: "refusal" } });
  assert.ok(text(await invoke(PREDICT, { data: { rain: pairs(15, 0), warmth: pairs(15, 10) }, args: { model } })).includes(`invoke hydromcp:nn.predict failed: ${none}`));

  answer = () => ({ error: { message: "unknown op 'model.nnTrain'", op: "model.nnTrain" } });
  assert.match(text(await invoke(TRAIN, base)), /does not have this function: its image predates it\. Rebuild it \(docker compose up -d --build\)\./);
  answer = undefined;

  const url = process.env.GEO_CONTAINER_URL;
  process.env.GEO_CONTAINER_URL = "http://127.0.0.1:9";
  try {
    r = await invoke(TRAIN, base);
    assert.ok(r.isError);
    assert.match(text(r), /the network runs in the geo service, which is not answering at http:\/\/127\.0\.0\.1:9 .*Is the container running\?/);
  } finally {
    process.env.GEO_CONTAINER_URL = url;
  }

  // A service that is up and does not answer in the time this server waits: said as that, not
  // as a service that is down.
  const silent = httpServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const wait = process.env.GEO_OP_TIMEOUT_MS;
  process.env.GEO_CONTAINER_URL = `http://127.0.0.1:${(silent.address() as { port: number }).port}`;
  process.env.GEO_OP_TIMEOUT_MS = "1500";
  try {
    r = await invoke(TRAIN, base);
    assert.ok(r.isError);
    assert.match(text(r), /did not answer within the 2 s this server waits for it \(GEO_OP_TIMEOUT_MS\), and the run was ended\./);
  } finally {
    process.env.GEO_CONTAINER_URL = url;
    if (wait === undefined) delete process.env.GEO_OP_TIMEOUT_MS;
    else process.env.GEO_OP_TIMEOUT_MS = wait;
    silent.closeAllConnections();
    await new Promise((resolve) => silent.close(resolve));
  }
});

// ── jobs ──────────────────────────────────────────────────────────────────

const checkJob = (args: Record<string, unknown>) => client.callTool({ name: "check_job", arguments: args }) as Promise<any>;
const trainCall = (extra: Record<string, unknown> = {}) => ({
  data: { flow: pairs(60, 10), rain: pairs(60, 0) },
  args: { target: "flow", wait: 0, ...extra },
  params: { lookback: 5, epochs: 10, seed: 3 },
});
/** The job the stand-in holds for the latest run started. */
const latest = (): Held => [...held.values()].at(-1)!;
const models = async (): Promise<number> => (await ctx.store.listArtifacts(session)).filter((d) => d.kind === "model").length;

test("a run not done within args.wait goes on as a job, handed back to follow with check_job", async () => {
  holding = true;
  try {
    const before = await models();
    const r = await invoke(TRAIN, trainCall());
    assert.ok(!r.isError, text(r));
    const job = r.structuredContent.job;
    assert.match(job.job, /^job-[0-9a-z]{8}$/);
    assert.deepEqual([job.state, job.done, job.total, job.unit], ["running", 0, 10, "epochs"]);
    assert.match(text(r), new RegExp(`Training goes on past this call, as a job: 10 epoch\\(s\\) of an LSTM giving flow from rain\\..*To carry on when it ends, in this turn, call check_job with job '${job.job}' and wait: 50`));
    assert.equal(await models(), before, "nothing is stored until the run is done");
    assert.equal(sent.background, true);
  } finally {
    holding = false;
  }
});

test("check_job gives the epochs done and the time left at the rate so far, and stores the model once when the run is done", async () => {
  holding = true;
  try {
    const before = await models();
    const id = (await invoke(TRAIN, trainCall())).structuredContent.job.job;
    const run = latest();
    // Three epochs and half the fourth in 35 s of training: 6.5 epochs left at that rate.
    run.progress = { phase: "training", epochsDone: 3, epochs: 10, epoch: 4, batch: 5, batches: 10, loss: [1, 0.8, 0.6], validationLoss: [1.1, 0.9, 0.5], trainingSeconds: 35, seconds: 40 };
    const running = (await checkJob({ job: id })).structuredContent.jobs[0];
    assert.deepEqual([running.state, running.done, running.secondsLeft], ["running", 3, 65]);
    assert.equal(running.detail, "epoch 4: batch 5 of 10 · held-out loss 0.5");

    run.state = "done";
    // Two checks at once: one stores the model, the other finds it stored.
    const [a, b] = await Promise.all([checkJob({ job: id }), checkJob({ job: id })]);
    const views = [a, b].map((r) => r.structuredContent.jobs[0]);
    const done = views.find((v) => v.state === "done" && v.result)!;
    assert.ok(done, JSON.stringify(views));
    assert.match(done.result.handle, /^ws:\/\/[0-9a-z]{7}$/);
    assert.match(done.result.text, /^Model stored as ws:\/\/[0-9a-z]{7}: kept epoch 3 of 10, held-out NSE 0\.812\.$/);
    assert.equal(await models(), before + 1, "stored once");
    const again = await checkJob({ job: id });
    assert.equal(again.structuredContent.jobs[0].result.handle, done.result.handle);
    assert.match(text(again), /Done in \d+ s\. Trained an LSTM of 64 units to give flow/);
    const d = await ctx.store.getDescriptor(done.result.handle);
    assert.equal(d.kind, "model");
  } finally {
    holding = false;
  }
});

test("a job stopped with check_job's cancel keeps the model it has, and says the user stopped it", async () => {
  holding = true;
  try {
    const id = (await invoke(TRAIN, trainCall())).structuredContent.job.job;
    const run = latest();
    run.progress = { phase: "training", epochsDone: 4, epochs: 10, epoch: 5, batch: 0, batches: 10, loss: [1, 1, 1, 1], validationLoss: [], trainingSeconds: 8, seconds: 9 };
    const asked = (await checkJob({ job: id, cancel: true })).structuredContent.jobs[0];
    assert.equal(run.cancelled, true);
    assert.deepEqual([asked.state, asked.cancelling], ["running", true]);
    // The run stops after its batch with what it has.
    run.reply.summary.run = { ...run.reply.summary.run, epochs: 4, stopped: "cancelled" };
    run.state = "done";
    const stopped = await checkJob({ job: id });
    const v = stopped.structuredContent.jobs[0];
    assert.equal(v.state, "cancelled");
    assert.equal(v.done, 4);
    assert.match(v.result.handle, /^ws:\/\//);
    assert.match(text(stopped), /Stopped by the user after 4 of 10 epochs.*stopped there by the user, short of the 10 asked for, keeping the best weights it had/);
  } finally {
    holding = false;
  }
});

test("a job whose run is refused fails in the function's words, and one the service lost is said to be lost", async () => {
  holding = true;
  try {
    answer = () => ({ descriptor: null, summary: null, error: { message: "model.nnTrain: settings.hidden is 0, and it must be 1 or more" } });
    const id = (await invoke(TRAIN, trainCall())).structuredContent.job.job;
    answer = undefined;
    latest().state = "failed";
    const failed = (await checkJob({ job: id })).structuredContent.jobs[0];
    assert.equal(failed.state, "failed");
    assert.equal(failed.error, "params.hidden is 0, and it must be 1 or more");

    const lost = (await invoke(TRAIN, trainCall())).structuredContent.job.job;
    held.delete([...held.keys()].at(-1)!);
    const v = (await checkJob({ job: lost })).structuredContent.jobs[0];
    assert.equal(v.state, "lost");
    assert.match(v.error, /no longer knows the run: it was restarted/);
  } finally {
    answer = undefined;
    holding = false;
  }
});

test("a run that ends while nobody asks after it is stored by the server's own watch", async () => {
  holding = true;
  try {
    const before = await models();
    const id = (await invoke(TRAIN, trainCall())).structuredContent.job.job;
    latest().state = "done";
    ctx.jobs.watch(ctx, 100);
    let row: any;
    for (let i = 0; i < 50 && row?.state !== "done"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      row = (await ctx.store.pool.query("SELECT state, result FROM job WHERE id = $1", [id])).rows[0];
    }
    assert.equal(row.state, "done", "stored with no check_job");
    assert.match(row.result.handle, /^ws:\/\//);
    assert.equal(await models(), before + 1);
    assert.deepEqual(row.result.structured.history.loss.length, 10, "the reply's structured content kept with the job");
    const stored: any = await ctx.store.get(row.result.handle);
    assert.equal(stored.trained.history.loss.length, 10, "and the loss of each epoch kept with the model");
  } finally {
    ctx.jobs.stop();
    holding = false;
  }
});

test("a run done within the wait gives the model in the call, as before; a wait below 0 is refused", async () => {
  const r = await invoke(TRAIN, trainCall({ wait: 30 }));
  assert.ok(!r.isError, text(r));
  assert.equal(r.structuredContent.job, undefined);
  assert.match(r.structuredContent.handle ?? r.structuredContent.descriptor?.handle ?? "", /^ws:\/\//);
  const refused = await invoke(TRAIN, trainCall({ wait: -1 }));
  assert.equal(refused.isError, true);
  assert.match(text(refused), /args\.wait is -1/);
});

test("a job is handed back with the time earlier runs say it takes, and its time left is from that until its own epochs give a rate", async () => {
  holding = true;
  nextEstimate = { seconds: 100, runs: 2 };
  try {
    const r = await invoke(TRAIN, trainCall());
    assert.match(text(r), /From 2 earlier run\(s\) of it on this machine, it should take about 1 min 40 s in all\./);
    const id = r.structuredContent.job.job;
    const run = latest();
    run.ranSeconds = 30;
    const v = (await checkJob({ job: id })).structuredContent.jobs[0];
    assert.deepEqual([v.secondsLeft, v.estimated, v.estimate], [70, true, { seconds: 100, runs: 2 }]);
    // Its own epochs give a rate: that, and no more the estimate.
    run.progress = { phase: "training", epochsDone: 5, epochs: 10, epoch: 6, batch: 0, batches: 10, loss: [], validationLoss: [], trainingSeconds: 20, seconds: 25 };
    const own = (await checkJob({ job: id })).structuredContent.jobs[0];
    assert.deepEqual([own.secondsLeft, own.estimated], [20, undefined]);
  } finally {
    nextEstimate = undefined;
    holding = false;
  }
});
