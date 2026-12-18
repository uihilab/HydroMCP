// How invoke_analysis_function reads a call sent in another shape than it asks for:
// the inputs beside id, the id under another name, an input as JSON text, a field in another case
// or input. Found by the client tests of 2026-10-15 (test/client-test), where each of these was
// dropped without a word or refused with a message that didn't say where the input belonged.
// Offline: in-memory MCP client and Postgres.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { HydrolangProvider } from "../src/gateway/hydrolang-provider.ts";
import { HydromcpProvider } from "../src/gateway/hydromcp-provider.ts";
import { placeFields, textInputs } from "../src/gateway/placement.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "gw-args-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "gw-args-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

const call = (args: Record<string, unknown>): Promise<any> => client.callTool({ name: "invoke_analysis_function", arguments: args });
const text = (r: any): string => r.content.map((p: any) => p.text).join("\n");
const EVENTS = "hydrolang:analyze.hydro.detectPrecipEvents";
const RAIN = [0, 6, 9, 0, 7, 0, 0, 0, 12, 8];

test("inputs sent beside id are read as inputs, and the id under another name as the id", async () => {
  // Before: the schema dropped `data`, and the reply was "'data' is required".
  const beside = await call({ id: "hydrolang:analyze.stats.mean", data: [1, 2, 3, 4] });
  assert.equal(beside.isError, undefined, text(beside));
  assert.equal(beside.structuredContent.value, 2.5);
  const named = await call({ function: "hydrolang:analyze.stats.mean", inputs: { data: [1, 2, 3, 4] } });
  assert.equal(named.structuredContent.value, 2.5);
  const none = await call({ inputs: { data: [1, 2] } });
  assert.equal(none.isError, true);
  assert.match(text(none), /needs id: the function's id/);
});

test("anything else beside id is refused with where it goes or what it most likely meant", async () => {
  const field = await call({ id: EVENTS, threshold: 5, data: RAIN });
  assert.equal(field.isError, true);
  assert.match(text(field), /'threshold' goes inside inputs\.args: inputs: \{args: \{threshold: …\}\}/);
  const typo = await call({ id: EVENTS, inputz: { data: RAIN } });
  assert.match(text(typo), /has no argument 'inputz'; did you mean 'inputs'\?/);
  const twice = await call({ id: "hydrolang:analyze.stats.mean", data: [1], inputs: { data: [2] } });
  assert.match(text(twice), /'data' was sent both beside id and inside inputs/);
});

test("an input or the inputs sent as JSON text are read as what the text holds; text that isn't JSON is named", async () => {
  // Before: params as text was walked one character at a time ("params.0" …), and the defaults ran.
  const asObject = await call({ id: EVENTS, inputs: { args: { threshold: 5, dryGap: 2 }, data: RAIN } });
  const asText = await call({ id: EVENTS, inputs: { args: '{"threshold": 5, "dryGap": 2}', data: RAIN } });
  assert.equal(asText.isError, undefined, text(asText));
  assert.deepEqual(asText.structuredContent.value, asObject.structuredContent.value);
  const whole = await call({ id: EVENTS, inputs: JSON.stringify({ args: { threshold: 5, dryGap: 2 }, data: RAIN }) });
  assert.deepEqual(whole.structuredContent.value, asObject.structuredContent.value);
  const broken = await call({ id: EVENTS, inputs: { args: "{threshold: 5}", data: RAIN } });
  assert.equal(broken.isError, true);
  assert.match(text(broken), /args is text that isn't JSON .*send it as an object/);
  const words = await call({ id: EVENTS, inputs: { args: "threshold=5", data: RAIN } });
  assert.match(text(words), /args must be an object such as \{"threshold": …\}, not text/);
});

test("a field in another input or case is read where it belongs, and the reply says so; an unknown one is named", async () => {
  const right = await call({ id: EVENTS, inputs: { args: { threshold: 5 }, data: RAIN } });
  // Before: a threshold in params was dropped, and the default of 10 ran.
  const moved = await call({ id: EVENTS, inputs: { params: { threshold: 5 }, data: RAIN } });
  assert.deepEqual(moved.structuredContent.value, right.structuredContent.value);
  assert.deepEqual(moved.structuredContent.notes, ["params.threshold is a field of args, and was read as args.threshold."]);
  assert.match(text(moved), /^params\.threshold is a field of args, and was read as args\.threshold\./);
  const cased = await call({ id: EVENTS, inputs: { args: { Threshold: 5 }, data: RAIN } });
  assert.deepEqual(cased.structuredContent.value, right.structuredContent.value);
  assert.deepEqual(cased.structuredContent.notes, ["args.Threshold was read as args.threshold."]);
  const typo = await call({ id: EVENTS, inputs: { args: { threshhold: 5 }, data: RAIN } });
  assert.equal(typo.isError, undefined, text(typo));
  assert.deepEqual(typo.structuredContent.notes, [
    "args.threshhold is not a field of this function, so it was not used. Did you mean args.threshold? describe_analysis_function lists its fields.",
  ]);
});

test("names a function reads beside its fields, or checks itself, draw no note; a near name is suggested; an input nothing reads is said", async () => {
  const hydromcp = new HydromcpProvider();
  // Found by re-running the client tests: nn's PyTorch names were called unused, and noted twice
  // (nn says itself which settings it doesn't have).
  const train = await hydromcp.describe("hydromcp:nn.train");
  assert.deepEqual(placeFields(train, { params: { lr: 0.01, num_epochs: 3, early_stopping: 5 }, args: { target: "flow" } }).notes, []);
  // A distribution's parameters beside `parameters` are read (distributionOf), and give the same value.
  const flat = await call({ id: "hydromcp:distribution.evaluate", inputs: { params: { distribution: "normal", mean: 0, sd: 1 }, data: 1.96 } });
  const nested = await call({ id: "hydromcp:distribution.evaluate", inputs: { params: { distribution: "normal", parameters: { mean: 0, sd: 1 } }, data: 1.96 } });
  assert.equal(flat.structuredContent.value, nested.structuredContent.value);
  assert.equal(flat.structuredContent.notes, undefined);
  // A name another starts: precip for precipitation.
  const noaa = await hydromcp.describe("hydromcp:model.noaaLstm");
  assert.match(placeFields(noaa, { data: { precip: [1] } }).notes[0], /data\.precip is not a field .* Did you mean data\.precipitation\?/);
  // detectPrecipEvents' params is HydroLang's, and ours reads nothing there.
  const events = await new HydrolangProvider().describe(EVENTS);
  assert.deepEqual(placeFields(events, { params: { foo: 1 }, data: RAIN }).notes, ["params.foo was not used: this function reads nothing in params."]);
});

test("what the function says of its result is in the structured content, which Claude Code shows", async () => {
  // Until 2026-10-15 it was in the text alone (client tests, analysis-hydro Gap A).
  const r = await call({ id: "hydromcp:distribution.sample", inputs: { params: { distribution: "gamma", parameters: { shape: 2, scale: 5 }, n: 5, seed: 42 } } });
  assert.equal(r.structuredContent.note, "5 draw(s) with seed 42; send params.seed: 42 to repeat them.");
});

test("a failed call's message is closed before what was not sent", async () => {
  const r = await call({ id: "hydromcp:model.noaaLstm", inputs: { params: { device: "cpu" } } });
  assert.equal(r.isError, true);
  assert.doesNotMatch(text(r), /[^.!?] Not sent/);
});

test("every function's own example draws no note: the fields the descriptions give are the ones they send", async () => {
  const descriptors = [...(await new HydrolangProvider().index()), ...(await new HydromcpProvider().index())];
  let checked = 0;
  for (const d of descriptors) {
    for (const example of d.examples ?? []) {
      let inputs;
      try {
        inputs = JSON.parse(example.replace(/^inputs:\s*/, ""));
      } catch {
        continue; // a JSDoc example in HydroLang's own words
      }
      if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) continue;
      const read = textInputs(d, inputs);
      assert.deepEqual(read.problems, [], d.id);
      assert.deepEqual(placeFields(d, read.inputs).notes, [], `${d.id}: ${example}`);
      checked++;
    }
  }
  assert.ok(checked > 80, `only ${checked} examples checked`);
});
