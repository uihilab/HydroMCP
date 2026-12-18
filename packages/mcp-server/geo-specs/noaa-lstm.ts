// hydromcp:model.noaaLstm against the model itself: the gateway function
// called as a model would call it, the geo service running NOAA's LSTM, and the answers held
// to what NOAA's own code gave for the sample forcing its repository ships
// (containers/geo-transform/test/data/noaa-lstm-reference.json, written by
// test/generate/noaa-lstm.sh there). Needs the geo service with the model and PyTorch in its
// image (docker compose up -d --build) and Postgres; not part of `npm test`.
//
//   npm run test:noaa-lstm                          (from packages/mcp-server)
//
// The op alone is tested in the service's own suite (test/noaa-lstm.test.mjs), and this
// function's reading of a call against a stand-in for the service (test/noaa-lstm.test.ts).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext, sharedBlobRoot } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { containerUrl } from "../src/geo/remote.ts";
import { NOAA_LSTM } from "../src/hydromcp/noaa-lstm.ts";

const ID = "hydromcp:model.noaaLstm";
const R = JSON.parse(readFileSync(new URL("../../../containers/geo-transform/test/data/noaa-lstm-reference.json", import.meta.url), "utf8"));
const START = Date.parse("2000-10-01T00:00:00Z");
const hour = (i: number): string => new Date(START + i * 3600e3).toISOString().replace(".000Z", "Z");
/** NOAA's sample forcing as the function takes it, the temperature in kelvin. */
const forcing = () => ({
  precipitation: (R.precipitation as number[]).map((v, i): [string, number] => [hour(i), v]),
  temperature: (R.temperature as number[]).map((v, i): [string, number] => [hour(i), v + 273.15]),
});
const SITE = { elevation: R.site.elevation, slope: R.site.slope };

let ctx: ServerContext;
let client: Client;
let session: string;

before(async () => {
  const health: any = await fetch(`${containerUrl()}/health`).then((r) => r.json()).catch(() => null);
  if (!health) throw new Error(`The geo-transform service isn't answering at ${containerUrl()}: docker compose up -d first.`);
  if (!health.ops.includes("model.noaaLstm")) throw new Error(`The geo-transform service at ${containerUrl()} has no such model: rebuild its image (docker compose up -d --build).`);
  ctx = new ServerContext({ blobRoot: sharedBlobRoot() });
  await ctx.init();
  const server = await createServer(ctx);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "noaa-lstm-specs", version: "0.0.0" });
  await Promise.all([client.connect(clientT), server.connect(serverT)]);
  session = await ctx.store.createSession();
});

after(async () => {
  await client?.close();
  await ctx?.close();
});

const invoke = (inputs: unknown) => client.callTool({ name: "invoke_analysis_function", arguments: { id: ID, inputs, session } }) as Promise<any>;
const text = (r: any): string => r.content[0].text;
const same = (got: number, want: number, tolerance: number, what: string) => assert.ok(Math.abs(got - want) <= tolerance, `${what}: ${got} is not ${want}`);

test("NOAA's sample forcing through the gateway: the flow NOAA's own code gave, at every hour", async () => {
  const r = await invoke({ data: forcing(), args: { ...SITE, area: R.site.area }, params: { device: "cpu" } });
  assert.ok(!r.isError, text(r));
  const s = r.structuredContent;
  assert.equal(s.kind, "handle");
  assert.deepEqual([s.model.commit, s.model.name, s.model.inputs], [R.commit, R.model, R.inputs], "the service's model is the commit the reference was run at");
  const d = s.descriptor;
  assert.deepEqual([d.kind, d.units, d.standard_name, d.temporal], ["timeseries", "m3/s", "discharge", { start: hour(0), end: hour(R.precipitation.length - 1), step: "PT1H" }]);
  const series = (await ctx.get(d.handle)) as [string, number][];
  assert.equal(series.length, R.precipitation.length);
  // The flow is the depth times the area: a difference in the depth of 2e-6 mm is 8e-5 m3/s here.
  (R.kelvin.discharge_m3_s as number[]).forEach((want, i) => same(series[i][1], want, 1e-4, `flow at ${series[i][0]}`));
  assert.deepEqual([s.run.hours, s.run.warmupHours, s.run.belowZero, s.run.device], [2400, 0, 0, "cpu"]);
  assert.match(text(r), /Ran NOAA's LSTM \(NOAA-OWP\/lstm 9d21f2c; trained on 515 CAMELS basins, hourly, 2015-10-01 to 2023-09-30, on AORC forcing\) for a basin of mean elevation 145\.18 m and mean slope 47\.2961 m\/km \(4\.73 %, 2\.71 degrees\), 142\.18 km2: 2400 hourly value\(s\)/);
});

test("stored series, no area, a later start: the depth NOAA's code gave from that hour, and the hours before it said", async () => {
  const f = forcing();
  const put = async (series: [string, number][], units: string, standard_name: string) => {
    const res = await ctx.store.put(session, series, { kind: "timeseries", units, standard_name, temporal: { start: series[0][0], end: series[series.length - 1][0], step: "PT1H" }, forceHandle: true });
    return res.kind === "handle" ? res.descriptor.handle : "";
  };
  const data = { precipitation: await put(f.precipitation, "mm", "precipitation"), temperature: await put(f.temperature, "K", "air_temperature") };
  const r = await invoke({ data, args: { ...SITE, start: hour(2000) }, params: { device: "cpu" } });
  assert.ok(!r.isError, text(r));
  const d = r.structuredContent.descriptor;
  assert.deepEqual([d.kind, d.units, d.standard_name, d.temporal.start], ["timeseries", "mm", "runoff", hour(2000)]);
  const series = (await ctx.get(d.handle)) as [string, number][];
  assert.equal(series.length, 400);
  // The whole of the forcing was run, so the values are those of the long run and not of a cold start.
  series.forEach(([t, v], i) => same(v, R.kelvin.depth_m[2000 + i] * 1000, 2e-6, `depth at ${t}`));
  assert.equal(r.structuredContent.run.warmupHours, 2000);
  assert.match(text(r), /The model ran from an empty state at 2000-10-01T00:00:00Z, 2000 hour\(s\) before the first value given\./);
});

test("the forcing as NOAA's sample holds it, in degrees Celsius, runs as given and is said: what NOAA's code gave from it, almost nothing", async () => {
  const f = forcing();
  const r = await invoke({ data: { ...f, temperature: (R.temperature as number[]).map((v, i) => [hour(i), v]) }, args: SITE });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /data\.temperature has \d+ value\(s\) outside 170 to 340, the first .* at 2000-10-01T00:00:00Z: the model takes air temperature in K, and this looks like degrees Celsius or Fahrenheit\. It was run as given\./);
  const series = (await ctx.get(r.structuredContent.descriptor.handle)) as [string, number][];
  // The run is NOAA's own on the same forcing, as its test sends it.
  series.forEach(([t, v], i) => same(v, R.asNoaaTests.depth_m[i] * 1000, 2e-6, `depth at ${t}`));
});

test("the example of the description runs as written", async () => {
  const r = await invoke(NOAA_LSTM.example);
  assert.ok(!r.isError, text(r));
  const series = (await ctx.get(r.structuredContent.descriptor.handle)) as [string, number][];
  assert.deepEqual(series.map(([t]) => t), ["2019-03-01T00:00:00Z", "2019-03-01T01:00:00Z", "2019-03-01T02:00:00Z", "2019-03-01T03:00:00Z"]);
  assert.ok(series.every(([, v]) => Number.isFinite(v) && v >= 0));
});
