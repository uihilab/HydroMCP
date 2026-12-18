// hydromcp:model.noaaLstm (src/hydromcp/noaa-lstm.ts), the host's half: the two series read
// and put on the same hours, what their units have to be, the hours run before the first one
// given, and the flow worked out from the depth. Offline: a stand-in answers for the geo
// service, records what it was sent and gives back a result of the right shape. The model's
// own answers are tested where the model is (containers/geo-transform test/noaa-lstm.test.mjs,
// against what NOAA's code gave), and the two together by the live spec
// (geo-specs/noaa-lstm.ts).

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
import { NOAA_LSTM } from "../src/hydromcp/noaa-lstm.ts";

const ID = "hydromcp:model.noaaLstm";
let ctx: ServerContext;
let client: Client;
let blobRoot: string;
let service: Server;
let session: string;
/** What the stand-in was last sent, and what it answers with in place of a result. */
let sent: any;
let answer: ((body: any) => unknown) | undefined;
const before0 = process.env.GEO_CONTAINER_URL;

const MODEL = {
  name: "nh_AORC_hourly_slope_elev_precip_temp_seq999_seed101_2801_191806", commit: "9d21f2c2a5c93dae8a33796ed9bf63b790762e3c",
  inputs: ["APCP_surface", "TMP_2maboveground", "elev_mean", "slope_mean"], target: "QObs(mm/h)", hidden: 126, trainedOn: ["aorc_hourly"], basins: 515,
  trainStart: "01/10/2015", trainEnd: "30/09/2023", sequence: 999, neuralhydrology: "1.10.0",
  center: { elev_mean: 715, slope_mean: 45, APCP_surface: 0.14, TMP_2maboveground: 284.6, "QObs(mm/h)": 0.079 },
  scale: { elev_mean: 773, slope_mean: 47, APCP_surface: 0.87, TMP_2maboveground: 45.8, "QObs(mm/h)": 0.18 },
};
/** The reply the op gives: each hour's depth is a tenth of its place in the series sent. */
const result = (p: any) => ({
  descriptor: null,
  summary: {
    start: p.series.start, step: 3600, depth: p.series.precipitation.map((_: number, i: number) => i / 10), belowZero: 3, model: MODEL,
    run: { device: "cpu", deviceWhy: "this image holds PyTorch's CPU build", threads: 4, torch: "2.14.1+cpu", build: "cpu", seconds: 0.05 },
  },
});

before(async () => {
  service = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      sent = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(answer ? answer(sent) : result(sent.params)));
    });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  process.env.GEO_CONTAINER_URL = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
  blobRoot = await mkdtemp(join(tmpdir(), "noaa-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "noaa-test", version: "0.0.0" });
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

const invoke = (inputs: unknown) => client.callTool({ name: "invoke_analysis_function", arguments: { id: ID, inputs, session } }) as Promise<any>;
const text = (r: any): string => r.content[0].text;
const hour = (i: number, from = "2019-03-01T00:00:00Z") => new Date(Date.parse(from) + i * 3600e3).toISOString().replace(".000Z", "Z");
/** `n` hourly [time, value] pairs from `from`, each value `base` plus a hundredth of its place. */
const pairs = (n: number, base: number, from?: string): [string, number | null][] => Array.from({ length: n }, (_, i) => [hour(i, from), base + i / 100]);
const forcing = (n = 48) => ({ precipitation: pairs(n, 1), temperature: pairs(n, 280) });
const SITE = { elevation: 211, slope: 4.2 };
async function stored(series: [string, number | null][], units: string, standard_name: string): Promise<string> {
  const put = await ctx.store.put(session, series, { kind: "timeseries", units, standard_name, temporal: { start: series[0][0], end: series[series.length - 1][0], step: "PT1H" }, forceHandle: true });
  return put.kind === "handle" ? put.descriptor.handle : "";
}

test("described: a remote function with the two series in data, the basin in args, and where each comes from", async () => {
  const d = (await client.callTool({ name: "describe_analysis_function", arguments: { id: ID } }) as any).structuredContent.descriptor;
  assert.equal(d.runtime, "remote");
  assert.deepEqual(d.inputs.map((i: any) => i.name), ["data", "args", "params"]);
  const fields = (name: string) => d.inputs.find((i: any) => i.name === name).fields;
  assert.deepEqual(fields("data").map((x: any) => [x.name, x.required, x.units]), [["precipitation", true, "mm"], ["temperature", true, "K"]]);
  assert.deepEqual(fields("args").map((x: any) => [x.name, x.required]), [["elevation", true], ["slope", true], ["area", false], ["start", false], ["end", false]]);
  for (const x of fields("data")) assert.match(x.description, /aorc /, x.name);
  assert.match(d.limits, /515 CAMELS basins/);
  for (const filter of ["NOAA LSTM", "pretrained LSTM streamflow model", "nextgen lstm"]) {
    const listed = (await client.callTool({ name: "list_analysis_functions", arguments: { filter } }) as any).structuredContent.functions.map((x: any) => x.id);
    assert.ok(listed.indexOf(ID) >= 0 && listed.indexOf(ID) < 3, `'${filter}' finds it: ${listed.slice(0, 4)}`);
  }
});

test("stored series with the basin's area: the whole of the forcing is sent, and the flow is the depth times the area, stored as discharge", async () => {
  const f = forcing();
  const data = { precipitation: await stored(f.precipitation, "mm", "precipitation"), temperature: await stored(f.temperature, "K", "air_temperature") };
  const r = await invoke({ data, args: { ...SITE, area: 360, start: hour(24) } });
  assert.ok(!r.isError, text(r));
  assert.equal(sent.op, "model.noaaLstm");
  const p = sent.params;
  assert.deepEqual([p.series.start, p.series.step, p.series.precipitation.length, p.series.temperature[47], p.site, p.settings], ["2019-03-01T00:00:00Z", 3600, 48, 280.47, SITE, { device: "auto" }]);

  const s = r.structuredContent;
  assert.equal(s.kind, "handle");
  const d = await ctx.store.getDescriptor(s.descriptor.handle);
  assert.deepEqual([d.kind, d.units, d.standard_name], ["timeseries", "m3/s", "discharge"]);
  assert.deepEqual(d.temporal, { start: "2019-03-02T00:00:00Z", end: "2019-03-02T23:00:00Z", step: "PT1H" });
  assert.deepEqual([...(d.derived_from ?? [])].sort(), Object.values(data).sort());
  // A depth of 2.4 mm in the hour on 360 km2 is 240 m3/s: mm × km2 ÷ 3.6.
  const series = (await ctx.get(d.handle)) as [string, number][];
  assert.deepEqual([series.length, series[0], series[23]], [24, ["2019-03-02T00:00:00Z", 240], ["2019-03-02T23:00:00Z", 470]]);
  assert.deepEqual(s.run.warmupHours, 24);
  assert.deepEqual(s.settings, { ...SITE, area: 360, start: "2019-03-02T00:00:00Z", end: "2019-03-02T23:00:00Z", device: "auto", defaulted: ["args.end", "params.device"] });
  assert.deepEqual(s.model.commit, MODEL.commit);
  assert.match(text(r), /Ran NOAA's LSTM \(NOAA-OWP\/lstm 9d21f2c; trained on 515 CAMELS basins, hourly, 2015-10-01 to 2023-09-30, on AORC forcing\) for a basin of mean elevation 211 m and mean slope 4\.2 m\/km \(0\.42 %, 0\.241 degrees\), 360 km2: 24 hourly value\(s\), 2019-03-02T00:00:00Z to 2019-03-02T23:00:00Z, of flow at the outlet \(m3\/s\)/);
  assert.match(text(r), /The model ran from an empty state at 2019-03-01T00:00:00Z, 24 hour\(s\) before the first value given\./);
  assert.match(text(r), /In 3 hour\(s\) of the run the network gave less than 0, which NOAA's code sets to 0\./);
  // Inside every range of the basins trained on: nothing said of them. The stand-in's runoff is more than the rain.
  assert.doesNotMatch(text(r), /outside the .* of the basins it was trained on/);
  assert.match(text(r), /The runoff is more than the precipitation over the hours given/);
  assert.doesNotMatch(text(r), /HYDRO_TORCH|this image holds/, "the device's reason only when the call chose the device");
});

test("without the area the result is the depth over each hour, and with no start it says the first values are of a cold start", async () => {
  const r = await invoke({ data: forcing(6), args: SITE, params: { device: "cpu" } });
  assert.ok(!r.isError, text(r));
  assert.equal(sent.params.settings.device, "cpu");
  const s = r.structuredContent;
  const d = await ctx.store.getDescriptor(s.descriptor.handle);
  assert.deepEqual([d.kind, d.units, d.standard_name, d.temporal?.start], ["timeseries", "mm", "runoff", "2019-03-01T00:00:00Z"]);
  assert.deepEqual(((await ctx.get(d.handle)) as [string, number][])[5], ["2019-03-01T05:00:00Z", 0.5]);
  assert.deepEqual([s.run.warmupHours, s.settings.defaulted, s.totals.runoff_mm], [0, ["args.start", "args.end"], 1.5]);
  assert.match(text(r), /of runoff as a depth on the basin over each hour \(mm\); with args\.area it is a flow\./);
  assert.match(text(r), /The model starts from an empty state at the first hour, so the first values are of a cold start/);
});

test("units: a stored series in another unit, and values no weather has in the model's units, run as given and are said", async () => {
  const f = forcing();
  const warns = async (inputs: unknown, pattern: RegExp) => {
    const out = await invoke(inputs);
    assert.ok(!out.isError, text(out));
    assert.match(text(out), pattern);
    assert.ok(out.structuredContent.notes.some((n: string) => pattern.test(n)), "the warning is in the reply's notes too");
  };
  const celsius = await stored(pairs(48, 7), "degC", "air_temperature");
  await warns({ data: { ...f, temperature: celsius }, args: SITE }, /The stored data\.temperature is in degC, and the model takes air temperature in K: it was run as given\./);
  const rate = await stored(pairs(48, 0), "mm/s", "precipitation_rate");
  await warns({ data: { ...f, precipitation: rate }, args: SITE }, /The stored data\.precipitation is in mm\/s, and the model takes the hour's precipitation as a depth in mm: it was run as given\./);
  // Sent inline, with nothing to say what they are in: the values tell.
  await warns({ data: { ...f, temperature: pairs(48, 7) }, args: SITE }, /data\.temperature has 48 value\(s\) outside 170 to 340, the first 7 at 2019-03-01T00:00:00Z: the model takes air temperature in K, and this looks like degrees Celsius or Fahrenheit\. It was run as given\./);
  assert.equal(sent.params.series.temperature[0], 7, "sent as given");
  await warns({ data: { ...f, temperature: pairs(48, 21.850000000000023) }, args: SITE }, /the first 21\.85 at/);
  // A stored series whose units the function does not know runs, and the reply says so.
  const unknown = await stored(f.precipitation, "unknown", "precipitation");
  let warned = await invoke({ data: { ...f, precipitation: unknown }, args: SITE });
  assert.ok(!warned.isError, text(warned));
  assert.match(text(warned), /The stored data\.precipitation carries no units this function knows \("unknown"\): it was run as the hour's precipitation as a depth in mm\./);
  // An elevation or slope no basin has in the model's units runs, and the reply says so.
  warned = await invoke({ data: f, args: { ...SITE, elevation: 9200, slope: 1500 } });
  assert.ok(!warned.isError, text(warned));
  assert.match(text(warned), /args\.elevation, 9200, is outside the -500 to 7000 m any basin's mean is; args\.slope, 1500, is outside the 0 to 1000 m\/km any basin's mean is: is it in another unit\? It was run as given\./);
  warned = await invoke({ data: f, args: { ...SITE, elevation: -450, slope: -1 } });
  assert.ok(!warned.isError, text(warned));
  assert.doesNotMatch(text(warned), /args\.elevation, -450, is outside the -500/,"the Dead Sea's shore is a basin's possible elevation");
  assert.match(text(warned), /args\.slope, -1, is outside the 0 to 1000 m\/km any basin's mean is/);
  await warns({ data: { ...f, precipitation: pairs(48, -2) }, args: SITE }, /data\.precipitation has 48 value\(s\) outside 0 to 360, the first -2 at 2019-03-01T00:00:00Z: the model takes the hour's precipitation as a depth in mm\. It was run as given\./);
  // The hour's depth stored as mm an hour is the same thing, and runs.
  const perHour = await stored(f.precipitation, "mm/h", "precipitation_rate");
  const ok = await invoke({ data: { ...f, precipitation: perHour }, args: SITE });
  assert.ok(!ok.isError, text(ok));
});

test("series that do not match: the shared hours are used and said; a gap, another step or a missing value is refused", async () => {
  const f = forcing();
  // Temperature starts 5 hours late and precipitation ends 3 early.
  const r = await invoke({ data: { precipitation: f.precipitation.slice(0, 45), temperature: f.temperature.slice(5) }, args: { ...SITE, end: hour(40) } });
  assert.ok(!r.isError, text(r));
  assert.deepEqual([sent.params.series.start, sent.params.series.precipitation.length, sent.params.series.precipitation[0], sent.params.series.temperature[0]], ["2019-03-01T05:00:00Z", 36, 1.05, 280.05]);
  assert.match(text(r), /The two series cover different periods; the run is over the hours they share, from 2019-03-01T05:00:00Z\./);

  sent = undefined;
  const refused = async (inputs: unknown, pattern: RegExp) => {
    const out = await invoke(inputs);
    assert.ok(out.isError, text(out));
    assert.match(text(out), pattern);
  };
  const daily = Array.from({ length: 10 }, (_, i) => [hour(24 * i), 2]);
  await refused({ data: { ...f, precipitation: daily }, args: SITE }, /data\.precipitation is 86400 s apart, and the model runs by the hour: it was trained on hourly values\. Bring the series to an hourly step first\./);
  await refused({ data: { ...f, temperature: f.temperature.filter((_, i) => i !== 9) }, args: SITE }, /data\.temperature has no value at 2019-03-01T09:00:00Z, a missing value or a break in its hours: the model carries its state from hour to hour and cannot run across a gap/);
  await refused({ data: { ...f, temperature: f.temperature.map(([t, v], i) => [t, i === 12 ? null : v]) }, args: SITE }, /data\.temperature has no value at 2019-03-01T12:00:00Z, a missing value or a break in its hours: the model carries its state from hour to hour and cannot run across a gap\. Fill it \(hydrolang:analyze\.stats\.gapfiller for missing hours, then gapremoval\)/);
  await refused({ data: { ...f, temperature: f.temperature.map(([t, v], i) => [i === 3 ? "2019-03-01T03:30:00Z" : t, v]) }, args: SITE }, /data\.temperature has a time off its hours: 2019-03-01T03:30:00Z/);
  await refused({ data: { ...f, temperature: pairs(48, 280, "2019-03-01T00:30:00Z") }, args: SITE }, /the two series must fall on the same hours: data\.temperature starts 2019-03-01T00:30:00Z and data\.precipitation 2019-03-01T00:00:00Z/);
  await refused({ data: { precipitation: f.precipitation }, args: SITE }, /data\.temperature is required: air temperature in K, hourly \(aorc TMP_2maboveground\)/);
  await refused({ data: f, args: { elevation: 211 } }, /args\.slope is required: the mean slope of the basin in m per km \(CAMELS's slope_mean\)/);
  await refused({ data: f, args: { ...SITE, area: 0 } }, /args\.area is 0, and a basin's area in km2 is above 0/);
  await refused({ data: f, args: { ...SITE, start: hour(100) } }, /no hour of the series is inside the period asked for: they run from 2019-03-01T00:00:00Z to 2019-03-02T23:00:00Z, and args\.start is 2019-03-05T04:00:00Z/);
  assert.equal(sent, undefined, "each refused before the service is called");
});

test("the period: a gap before the start moves the warm-up after it, an off-hour start is said, and so are values outside the basins trained on", async () => {
  const f = forcing();
  // A missing hour of temperature at 05:00 and a break in precipitation at 08:00, both before args.start: the model starts after the later.
  const gappy = { precipitation: f.precipitation.filter((_, i) => i !== 8), temperature: f.temperature.map(([t, v], i) => [t, i === 5 ? null : v]) };
  let r = await invoke({ data: gappy, args: { ...SITE, start: hour(20) } });
  assert.ok(!r.isError, text(r));
  assert.deepEqual([sent.params.series.start, sent.params.series.precipitation.length], [hour(9), 39]);
  assert.match(text(r), /The series have no value at 2019-03-01T08:00:00Z, before args\.start: the model started after it, at 2019-03-01T09:00:00Z\./);
  assert.equal(r.structuredContent.run.warmupHours, 11);

  r = await invoke({ data: f, args: { ...SITE, start: "2019-03-01T05:30:00Z" } });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /args\.start, 2019-03-01T05:30:00Z, falls between the series' hours: the first value is at 2019-03-01T06:00:00Z\./);

  // Outside the trained basins' ranges: said, and the run goes ahead.
  r = await invoke({ data: f, args: { elevation: 4200, slope: 300, area: 8000 } });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /args\.elevation, 4200 m, is outside the 13\.84 to 3457\.46 of the basins it was trained on; args\.slope, 300 m\/km, is outside the 0\.82221 to 255\.6884 of the basins it was trained on; args\.area, 8000 km2, is outside the 4\.03 to 1980\.08 of the basins it was trained on \(USGS's drainage areas are in square miles\): the model was not trained on such a basin, or the value is in another unit\./);

  // Precipitation in mm/s over 100 days: far drier than anywhere in the contiguous US.
  const days = 100 * 24;
  const slow = { precipitation: pairs(days, 0).map(([t]) => [t, 0.00004]), temperature: pairs(days, 280).map(([t]) => [t, 280]) };
  r = await invoke({ data: slow, args: SITE });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /data\.precipitation comes to 0\.35 mm a year, drier than anywhere in the contiguous US: the model takes the hour's depth in mm/);

  // A dry summer of true data, one storm in it: dry by its total, and wet in that storm's hour.
  const summer = { precipitation: pairs(days, 0).map(([t], i) => [t, i === 900 ? 6 : 0]), temperature: slow.temperature };
  r = await invoke({ data: summer, args: SITE });
  assert.ok(!r.isError, text(r));
  assert.doesNotMatch(text(r), /drier than anywhere/);

  // The slope as the model read it, in each unit a caller might have meant: 4.2 m/km is 0.42 %.
  assert.match(text(r), /mean slope 4\.2 m\/km \(0\.42 %, 0\.241 degrees\)/);
});

test("the op's refusals read in the call's names, and a service that is down, older, or built without PyTorch says so", async () => {
  const base = { data: forcing(), args: SITE };
  answer = () => ({ error: { message: "model.noaaLstm: site.slope must be a number (got null)", kind: "refusal" } });
  let r = await invoke(base);
  assert.ok(r.isError);
  assert.match(text(r), /failed: args\.slope must be a number \(got null\)/);
  answer = () => ({ error: { message: "model.noaaLstm: series.temperature has no number at 2019-03-01T07:00:00Z (null): the model carries its state from hour to hour and cannot run across a gap" } });
  assert.match(text(await invoke(base)), /failed: data\.temperature has no number at 2019-03-01T07:00:00Z/);
  answer = () => ({ error: { message: "model.noaaLstm: settings.device is 'gpu', and the container was given no GPU (docker-compose.gpu.yml gives it the machine's). 'auto' runs on the CPU when there is no GPU to use." } });
  assert.match(text(await invoke({ ...base, params: { device: "gpu" } })), /failed: params\.device is 'gpu', and the container was given no GPU/);

  const none = "this server's image was built without PyTorch, which the function runs on. Whoever runs the server adds it: HYDRO_TORCH=cpu (or gpu, for a machine with an NVIDIA GPU) in the .env beside docker-compose.yml, then docker compose up -d --build. A call cannot add it.";
  answer = () => ({ error: { message: `model.noaaLstm: ${none}`, kind: "refusal" } });
  assert.ok(text(await invoke(base)).includes(`invoke ${ID} failed: ${none}`));
  answer = () => ({ error: { message: "unknown op 'model.noaaLstm'", op: "model.noaaLstm" } });
  assert.match(text(await invoke(base)), /does not have this model: its image predates it\. Rebuild it \(docker compose up -d --build\)\./);
  answer = undefined;

  const url = process.env.GEO_CONTAINER_URL;
  process.env.GEO_CONTAINER_URL = "http://127.0.0.1:9";
  try {
    r = await invoke(base);
    assert.ok(r.isError);
    assert.match(text(r), /the model runs in the geo service, which is not answering at http:\/\/127\.0\.0\.1:9 .*Is the container running\?/);
  } finally {
    process.env.GEO_CONTAINER_URL = url;
  }
});

test("the example of the description runs as written", async () => {
  const r = await invoke(NOAA_LSTM.example);
  assert.ok(!r.isError, text(r));
  assert.deepEqual([sent.params.series.precipitation, sent.params.site], [[0, 1.2, 3.4, 0.6], SITE]);
});
