// hydromcp:nn.train and hydromcp:nn.predict against PyTorch itself: the
// gateway functions called as a model would call them, and the geo service training and running
// the network. Needs the geo service with PyTorch in its image (HYDRO_TORCH=cpu or gpu in the
// .env beside docker-compose.yml, then docker compose up -d --build) and Postgres; not part of
// `npm test`.
//
//   npm run test:nn                                 (from packages/mcp-server)
//
// The ops alone are tested in the service's own suite (test/nn.test.mjs), where a model with
// weights set by hand is held to an LSTM written out from its equations, and these functions'
// reading of a call against a stand-in for the service (test/nn.test.ts).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext, sharedBlobRoot } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { containerUrl } from "../src/geo/remote.ts";
import { seeded } from "../src/lib/random.ts";
import { NN_PREDICT, NN_TRAIN } from "../src/hydromcp/nn.ts";

const TRAIN = "hydromcp:nn.train";
const PREDICT = "hydromcp:nn.predict";
const DAY = 86400e3;
const day = (i: number) => new Date(Date.parse("2001-01-01T00:00:00Z") + i * DAY).toISOString().replace(".000Z", "Z");

/** Rain and warmth, and a flow that is this day's rain and the two before it, less what the
 *  warmth of three days ago took: a relation a window of six days holds whole. */
function basin(rows: number, seed: number, from = 0) {
  const r = seeded(seed);
  const rain = Array.from({ length: rows }, () => (r() < 0.4 ? 30 * r() ** 2 : 0));
  const warmth = Array.from({ length: rows }, (_, i) => 12 + 9 * Math.sin((2 * Math.PI * (from + i)) / 365) + 2 * (r() - 0.5));
  const flow = rain.map((_, i) => (i < 3 ? null : 5 + 0.5 * rain[i] + 0.3 * rain[i - 1] + 0.15 * rain[i - 2] - 0.1 * warmth[i - 3]));
  const series = (values: (number | null)[]): [string, number | null][] => values.map((v, i) => [day(from + i), v]);
  return { rain: series(rain), warmth: series(warmth), flow: series(flow) };
}
const SETTINGS = { lookback: 6, hidden: 16, epochs: 60, batchSize: 64, learningRate: 0.01, seed: 7, device: "cpu" };

let ctx: ServerContext;
let client: Client;
let session: string;

before(async () => {
  const health: any = await fetch(`${containerUrl()}/health`).then((r) => r.json()).catch(() => null);
  if (!health) throw new Error(`The geo-transform service isn't answering at ${containerUrl()}: docker compose up -d first.`);
  if (!health.ops.includes("model.nnTrain")) throw new Error(`The geo-transform service at ${containerUrl()} predates these functions: rebuild its image (docker compose up -d --build).`);
  ctx = new ServerContext({ blobRoot: sharedBlobRoot() });
  await ctx.init();
  const server = await createServer(ctx);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "nn-specs", version: "0.0.0" });
  await Promise.all([client.connect(clientT), server.connect(serverT)]);
  session = await ctx.store.createSession();
  // An image built without PyTorch refuses every call the same way: said here, once.
  const probe: any = await invoke(TRAIN, { data: basin(40, 1), args: { target: "flow" }, params: { ...SETTINGS, epochs: 1 } });
  if (probe.isError && /built without PyTorch/.test(text(probe))) throw new Error(`The geo-transform service at ${containerUrl()} was built without PyTorch: ${text(probe)}`);
});

after(async () => {
  await client?.close();
  await ctx?.close();
});

const invoke = (id: string, inputs: unknown) => client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs, session } }) as Promise<any>;
const text = (r: any): string => r.content[0].text;
async function stored(series: [string, number | null][], units: string, standard_name: string): Promise<string> {
  const put = await ctx.store.put(session, series, { kind: "timeseries", units, standard_name, temporal: { start: series[0][0], end: series[series.length - 1][0], step: "P1D" }, forceHandle: true });
  return put.kind === "handle" ? put.descriptor.handle : "";
}
const nse = (obs: number[], sim: number[]): number => {
  const mean = obs.reduce((a, b) => a + b, 0) / obs.length;
  return 1 - obs.reduce((a, o, i) => a + (o - sim[i]) ** 2, 0) / obs.reduce((a, o) => a + (o - mean) ** 2, 0);
};

test("train on stored series, then predict a later period the model never saw: its values are the relation's", async () => {
  const b = basin(700, 1);
  const data = { flow: await stored(b.flow, "m3/s", "discharge"), rain: await stored(b.rain, "mm", "precipitation"), warmth: await stored(b.warmth, "degC", "air_temperature") };
  const trained = await invoke(TRAIN, { data, args: { target: "flow" }, params: SETTINGS });
  assert.ok(!trained.isError, text(trained));
  const s = trained.structuredContent;
  assert.deepEqual([s.kind, s.descriptor.kind, s.descriptor.dtype], ["handle", "model", "hydromcp-nn/1"]);
  assert.deepEqual([s.run.device, s.run.epochs, s.run.stopped, s.run.samples], ["cpu", 60, null, { training: 556, validation: 139, withGaps: 0, first: 5, lastTraining: 560, last: 699 }]);
  assert.ok(s.scores.validation.nse > 0.95, `held-out efficiency ${s.scores.validation.nse}`);
  assert.deepEqual(s.settings.defaulted, ["params.kind", "params.layers", "params.dropout", "params.gradientClip", "params.validationFraction", "params.weightDecay", "params.targetTransform", "args.start", "args.end"]);
  assert.deepEqual([s.model.target.units, s.model.inputs.map((i: any) => [i.name, i.units])], ["m3/s", [["rain", "mm"], ["warmth", "degC"]]]);
  assert.match(text(trained), /Trained an LSTM of 16 units to give flow \(m3\/s\) from rain \(mm\), warmth \(degC\), reading the 6 step\(s\) of P1D to each time\. Trained on 556 time\(s\), 2001-01-06T00:00:00Z to 2002-07-15T00:00:00Z; the 139 after them, to 2002-12-01T00:00:00Z, were held out/);

  // Two more years, drawn afresh: the model has seen none of it.
  const later = basin(400, 2, 800);
  const inputs = { rain: await stored(later.rain, "mm", "precipitation"), warmth: await stored(later.warmth, "degC", "air_temperature") };
  const predicted = await invoke(PREDICT, { data: inputs, args: { model: s.descriptor.handle }, params: { device: "cpu" } });
  assert.ok(!predicted.isError, text(predicted));
  const d = predicted.structuredContent.descriptor;
  assert.deepEqual([d.kind, d.units, d.standard_name, d.temporal], ["timeseries", "m3/s", "discharge", { start: day(805), end: day(1199), step: "P1D" }]);
  assert.deepEqual([...d.derived_from].sort(), [s.descriptor.handle, inputs.rain, inputs.warmth].sort());
  const values = (await ctx.get(d.handle)) as [string, number][];
  assert.equal(values.length, 395);
  const truth = later.flow.slice(5).map(([, v]) => v as number);
  assert.ok(nse(truth, values.map(([, v]) => v)) > 0.95, `efficiency on the later period ${nse(truth, values.map(([, v]) => v))}`);

  // The same call again gives the same model: the seed, on the same device.
  const again = await invoke(TRAIN, { data, args: { target: "flow" }, params: SETTINGS });
  assert.deepEqual(again.structuredContent.history, s.history);
  assert.equal(((await ctx.get(again.structuredContent.descriptor.handle)) as any).weights.data, ((await ctx.get(s.descriptor.handle)) as any).weights.data);
});

test("the server's machine chooses where a run goes and the reply says where; why, when the call chose", async () => {
  const b = basin(200, 3);
  const r = await invoke(TRAIN, { data: b, args: { target: "flow" }, params: { lookback: 6, hidden: 8, epochs: 3, seed: 1 } });
  assert.ok(!r.isError, text(r));
  const run = r.structuredContent.run;
  assert.ok(run.device === "gpu" || run.device === "cpu");
  // Not chosen by the call: where it ran, and not why, since the server's build is no call's to change.
  assert.match(text(r), run.device === "gpu" ? /3 epoch\(s\) on the GPU in / : /3 epoch\(s\) on the CPU, \d+ thread\(s\) in /);
  assert.ok(r.structuredContent.settings.defaulted.includes("params.device"));
  assert.ok(run.deviceWhy, "the why is in the structured reply");
  // Chosen by the call: the why too.
  const cpu = await invoke(TRAIN, { data: b, args: { target: "flow" }, params: { lookback: 6, hidden: 8, epochs: 3, seed: 1, device: "cpu", threads: 2 } });
  assert.ok(!cpu.isError, text(cpu));
  assert.match(text(cpu), /3 epoch\(s\) on the CPU, 2 thread\(s\) \(.+\) in /);
});

test("what the run refuses reads in the call's names", async () => {
  const b = basin(200, 4);
  const call = (params: Record<string, unknown>, data: unknown = b) => invoke(TRAIN, { data, args: { target: "flow" }, params: { ...SETTINGS, epochs: 2, ...params } });
  let r = await call({ hidden: 0 });
  assert.ok(r.isError);
  assert.match(text(r), /failed: params\.hidden is 0, and it must be 1 or more/);
  r = await call({ lookback: 365 });
  assert.match(text(r), /failed: the series have 200 times, and a window is 365 steps \(params\.lookback\): there is not one whole window to train on/);
  r = await call({ kind: "transformer" });
  assert.match(text(r), /failed: params\.kind must be one of lstm \(got "transformer"\)/);
  r = await call({}, { ...b, flow: b.flow.map(([t]) => [t, 3]) });
  assert.match(text(r), /failed: the target is 3\.0 at every time trained on: there is nothing to learn/);
  r = await call({}, { ...b, flow: b.flow.map(([t, v], i) => [t, i < 5 ? v : null]) });
  assert.match(text(r), /failed: 0 time\(s\) have a target value and the 6 steps of inputs to it: there is none to train on\. Give a longer record, a shorter params\.lookback, or a smaller params\.validationFraction\./);
});

test("the two examples of the descriptions run as written", async () => {
  const trained = await invoke(TRAIN, NN_TRAIN.example);
  assert.ok(!trained.isError, text(trained));
  // Five windows of two days, of which the last is held out.
  assert.deepEqual([trained.structuredContent.run.samples.training, trained.structuredContent.run.samples.validation, trained.structuredContent.run.epochs], [4, 1, 5]);
  const predicted = await invoke(PREDICT, NN_PREDICT.example);
  assert.ok(!predicted.isError, text(predicted));
  const series = (await ctx.get(predicted.structuredContent.descriptor.handle)) as [string, number][];
  assert.deepEqual(series.map(([t]) => t), ["2020-06-08T00:00:00Z", "2020-06-09T00:00:00Z"]);
  assert.ok(series.every(([, v]) => Number.isFinite(v)));
});

test("settings far from the defaults are the caller's to give: a large network, a long window, many units", async () => {
  const b = basin(300, 5);
  const r = await invoke(TRAIN, { data: b, args: { target: "flow" }, params: { lookback: 200, hidden: 400, layers: 4, epochs: 2, batchSize: 100000, validationFraction: 0.5, seed: 3 } });
  assert.ok(!r.isError, text(r));
  const s = r.structuredContent;
  assert.deepEqual([s.model.hidden, s.model.layers, s.model.lookback, s.run.epochs, s.run.samples.training, s.run.samples.validation], [400, 4, 200, 2, 51, 50]);
});
