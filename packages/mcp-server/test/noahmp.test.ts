// hydromcp:model.noahmp (src/hydromcp/noahmp.ts), the host's half: the stored series read
// as forcing, the settings a call leaves out, and the result stored. Offline: a stand-in
// answers for the geo service, records what it was sent and gives back a result of the right
// shape. The model's own answers are tested where the model is (containers/geo-transform
// test/noahmp.test.mjs), and the two together by the live spec (geo-specs/noahmp.ts).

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
import { NOAHMP, NOAHMP_DEFAULTS } from "../src/hydromcp/noahmp.ts";

const ID = "hydromcp:model.noahmp";
let ctx: ServerContext;
let client: Client;
let blobRoot: string;
let service: Server;
let session: string;
/** What the stand-in was last sent, and what it answers with in place of a result. */
let sent: any;
let answer: ((body: any) => unknown) | undefined;
/** The stand-in's jobs (a run is started in the background): done at once, unless
 *  `holding`, when they stay running until a test moves them on. */
interface Held { state: string; progress?: unknown; reply: any; cancelled: boolean }
const held = new Map<string, Held>();
let holding = false;
const before0 = process.env.GEO_CONTAINER_URL;

/** The reply the op gives for the params it was sent: a row per output time, each column the row's number. */
function result(p: any) {
  // Rows from run.report, as the op gives them; the model ran from run.start.
  const begin = Date.parse(p.run.start);
  const start = Date.parse(p.run.report ?? p.run.start);
  const rows = (Date.parse(p.run.end) - start) / (p.run.outputStep * 1000) + 1;
  const columns = p.run.outputs.flatMap((name: string) =>
    name.startsWith("SOIL_")
      ? p.options.soilLayers.map((_: number, k: number) => ({ name: `${name}_${k + 1}`, variable: name, layer: k + 1, units: "m3/m3", description: "volumetric soil moisture", accumulated: false }))
      : [{ name, variable: name, units: name.endsWith("RNOFF") ? "mm" : "mm/s", description: name.endsWith("RNOFF") ? "Accumulated runoff" : "a rate", accumulated: name.endsWith("RNOFF") }]
  );
  return {
    descriptor: null,
    summary: {
      times: Array.from({ length: rows }, (_, i) => new Date(start + i * p.run.outputStep * 1000).toISOString().replace(".000Z", "Z")),
      columns,
      values: Object.fromEntries(columns.map((c: any) => [c.name, Array.from({ length: rows }, (_, i) => i)])),
      run: { start: p.run.start, report: p.run.report, end: p.run.end, steps: ((Date.parse(p.run.end) - begin) / 1000 / p.options.timeStep) * (1 + p.run.spinupLoops), timeStep: p.options.timeStep, outputStep: p.run.outputStep, spinupLoops: p.run.spinupLoops, forcingFiles: 0, seconds: 0.1 },
      model: { hrldas: "cd96df470220f7d7133cdbccd5f9c5355cf173e2", noahmp: "17751dcd7a2442a3c57138f530f523daf08dc1c5" },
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
        return reply(200, { job: at[1], op: "model.noahmp", state: job.state, seconds: 1, ...(job.state === "running" ? { progress: job.progress ?? null, ...(job.cancelled ? { cancelling: true } : {}) } : {}) });
      }
      sent = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const out = answer ? answer(sent) : result(sent.params);
      if (!sent.background) return reply(200, out);
      const id = `job${held.size + 1}-${Date.now()}`;
      held.set(id, { state: holding ? "running" : (out as any).error ? "failed" : "done", reply: out, cancelled: false });
      reply(202, { job: id });
    });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  process.env.GEO_CONTAINER_URL = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
  blobRoot = await mkdtemp(join(tmpdir(), "noahmp-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "noahmp-test", version: "0.0.0" });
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
const SITE = { latitude: 41.66, longitude: -91.54, elevation: 211, vegetation: 2, soil: 4, deepSoilTemperature: 283.5, greenMax: 90 };
const hour = (i: number, from = "2020-07-01T00:00:00Z") => new Date(Date.parse(from) + i * 3600e3).toISOString().replace(".000Z", "Z");
/** Eight hourly series of `n` values from `from`, each value its field's base plus the hour. */
const BASE: Record<string, number> = { temperature: 290, specificHumidity: 0.01, pressure: 99000, windEast: 2, windNorth: 1, longwave: 350, shortwave: 100, precipitation: 0.0001 };
const forcing = (n = 25, from?: string) => Object.fromEntries(Object.entries(BASE).map(([field, v]) => [field, Array.from({ length: n }, (_, i) => [hour(i, from), field === "temperature" ? v + i : v])]));
async function stored(pairs: unknown, units: string, standard_name: string): Promise<string> {
  const p = pairs as [string, number][];
  const put = await ctx.store.put(session, p, { kind: "timeseries", units, standard_name, temporal: { start: p[0][0], end: p[p.length - 1][0], step: "PT1H" }, forceHandle: true });
  return put.kind === "handle" ? put.descriptor.handle : "";
}

test("described: a remote function with the forcing in data, the site and run in args, the settings in params", async () => {
  const d = (await client.callTool({ name: "describe_analysis_function", arguments: { id: ID } }) as any).structuredContent.descriptor;
  assert.equal(d.runtime, "remote");
  assert.deepEqual(d.inputs.map((i: any) => i.name), ["data", "args", "params"]);
  const fields = (name: string) => d.inputs.find((i: any) => i.name === name).fields;
  assert.deepEqual(fields("data").map((f: any) => [f.name, f.required]), [["temperature", true], ["specificHumidity", true], ["pressure", true], ["windEast", true], ["windNorth", false], ["longwave", true], ["shortwave", true], ["precipitation", true]]);
  assert.deepEqual(fields("args").filter((f: any) => f.required).map((f: any) => f.name), ["latitude", "longitude", "elevation", "vegetation", "soil", "deepSoilTemperature", "greenMax"]);
  // Every setting has its default in the description.
  for (const f of fields("params")) assert.ok(f.default !== undefined, `params.${f.name} has no default`);
  assert.equal(fields("params").find((f: any) => f.name === "SURFACE_RUNOFF_OPTION").default, "7");
  assert.equal(fields("params").length, 25, "five settings and twenty physics options");
  // Each forcing series says where retrieve_data has it.
  for (const f of fields("data")) assert.match(f.description, /aorc|nwm/, f.name);
  const listed = (await client.callTool({ name: "list_analysis_functions", arguments: { filter: "Noah-MP land surface model" } }) as any).structuredContent.functions;
  assert.equal(listed[0].id, ID);
});

test("every field the description names is read: given, it changes what the op is sent and is not called a default", async () => {
  const base = { data: forcing(25), args: SITE };
  await invoke(base);
  const plain = JSON.stringify(sent.params);
  const VALUES: Record<string, unknown> = {
    lai: 1.5, start: hour(2), end: hour(9), outputs: ["TG"], outputStep: 7200, spinupLoops: 1, soilMoisture: 0.2, soilTemperature: 280, snowWater: 5, snowDepth: 0.05,
    canopyWater: 0.1, skinTemperature: 285, DYNAMIC_VEG_OPTION: 3, landUse: "MODIS", precipitationUnits: "mm/step", timeStep: 1800, soilLayers: [0.2, 0.2, 0.2, 0.2], forcingHeight: 2,
  };
  for (const input of NOAHMP.inputs.filter((i) => i.name !== "data")) {
    for (const field of input.fields!) {
      // args.wait changes how long the call waits, not the run: the jobs' tests.
      if (field.required || field.name === "wait") continue;
      // A physics option: any setting but its default.
      const value = VALUES[field.name] ?? (Number(field.default) === 2 ? 1 : 2);
      const r = await invoke({ ...base, [input.name]: { ...(input.name === "args" ? SITE : {}), [field.name]: value } });
      assert.ok(!r.isError, `${input.name}.${field.name}: ${text(r)}`);
      assert.notEqual(JSON.stringify(sent.params), plain, `${input.name}.${field.name} = ${JSON.stringify(value)} changed nothing`);
      assert.ok(!r.structuredContent.settings.defaulted.includes(`${input.name}.${field.name}`), `${input.name}.${field.name} was given and is listed as defaulted`);
    }
  }
  // A required one left out is refused by name, and the site's values reach the op as given.
  for (const name of Object.keys(SITE)) {
    const { [name]: _, ...rest } = SITE as Record<string, number>;
    assert.match(text(await invoke({ ...base, args: rest })), new RegExp(`args\\.${name} is required`));
  }
});

test("the example: every setting it leaves out is sent to the op, and named in the reply", async () => {
  const r = await invoke(NOAHMP.example);
  assert.ok(!r.isError, text(r));
  assert.equal(sent.op, "model.noahmp");
  const p = sent.params;
  assert.deepEqual(Object.keys(p).sort(), ["forcing", "initial", "options", "run", "site"]);
  assert.deepEqual([p.forcing.start, p.forcing.step, p.forcing.T2D, p.forcing.V2D, p.forcing.RAINRATE], ["2020-07-01T00:00:00Z", 3600, [295.2, 294.6], [-0.6, -0.4], [0.0004, 0.0002]]);
  assert.deepEqual(p.run, { start: "2020-07-01T00:00:00Z", report: "2020-07-01T00:00:00Z", end: "2020-07-01T01:00:00Z", spinupLoops: 0, outputStep: 3600, outputs: NOAHMP_DEFAULTS.outputs });
  assert.deepEqual(p.site, { latitude: 41.66, longitude: -91.54, elevation: 211, vegetation: 2, soil: 4, deepSoilTemperature: 283.5, greenMax: 90, greenMin: 0, lai: 0 });
  // The starting state: the guess for soil moisture, the deep soil's temperature, the first air temperature.
  assert.deepEqual(p.initial, { soilMoisture: [0.3, 0.3, 0.3, 0.3], soilTemperature: [283.5, 283.5, 283.5, 283.5], snowWater: 0, snowDepth: 0, canopyWater: 0, skinTemperature: 295.2 });
  assert.deepEqual({ ...p.options, physics: undefined }, { timeStep: 3600, soilLayers: [0.1, 0.3, 0.6, 1], forcingHeight: 10, landUse: "USGS", physics: undefined });
  assert.equal(Object.keys(p.options.physics).length, 20);
  // The National Water Model's choices where it names the option; Jordan's rain-snow split in place of its own.
  assert.deepEqual([p.options.physics.SURFACE_RUNOFF_OPTION, p.options.physics.SUBSURFACE_RUNOFF_OPTION, p.options.physics.GLACIER_OPTION, p.options.physics.PCP_PARTITION_OPTION, p.options.physics.DYNAMIC_VEG_OPTION], [7, 7, 2, 1, 4]);

  const s = r.structuredContent;
  assert.equal(s.kind, "handle", "a table of ten columns is stored");
  assert.deepEqual(s.columns.map((c: any) => c.name), ["SFCRNOFF", "UGDRNOFF", "ECAN", "ETRAN", "EDIR", "SNEQV", "SOIL_M_1", "SOIL_M_2", "SOIL_M_3", "SOIL_M_4"]);
  assert.equal(s.settings.SURFACE_RUNOFF_OPTION ?? s.settings.physics.SURFACE_RUNOFF_OPTION, 7);
  assert.deepEqual(s.settings.soilMoisture, [0.3, 0.3, 0.3, 0.3]);
  for (const name of ["params.SURFACE_RUNOFF_OPTION", "params.soilLayers", "params.landUse", "params.precipitationUnits", "args.soilMoisture", "args.outputs", "args.start", "args.spinupLoops"]) {
    assert.ok(s.settings.defaulted.includes(name), `${name} is named as defaulted`);
  }
  assert.ok(!s.settings.defaulted.includes("args.latitude"));
  assert.match(text(r), /Ran Noah-MP 17751dc in HRLDAS cd96df4 \(NCAR\) on one column at \(41\.66, -91\.54\): 2020-07-01T00:00:00Z to 2020-07-01T01:00:00Z, 1 steps of 3600 s/);
  assert.match(text(r), /SFCRNOFF, UGDRNOFF are totals from the start of the period/);
  assert.match(text(r), /this is runoff leaving the column, not streamflow/);
  assert.match(text(r), /Not given and taken by default: .*soilMoisture.*all of the 20 physics options, among them the runoff scheme, 7 \(Xinanjiang\)\. The reply's settings has every value used\./);
  assert.match(text(r), /The soil started at 0\.3 m3\/m3 in every layer, which is a guess: give args\.soilMoisture, forcing before args\.start, or spin-up passes\./);
  const table = await ctx.get(s.descriptor.handle);
  assert.deepEqual(Object.keys((table as any[])[0]), ["time", ...s.columns.map((c: any) => c.name)]);
  assert.equal((table as any[]).length, 2);
});

test("stored series by handle: one output comes back a stored series with the model's units, derived from the forcing", async () => {
  const f = forcing(49);
  const UNITS: Record<string, [string, string]> = { temperature: ["K", "air_temperature"], specificHumidity: ["kg/kg", "specific_humidity"], pressure: ["Pa", "surface_pressure"], windEast: ["m/s", "wind_speed"], windNorth: ["m/s", "wind_speed"], longwave: ["W/m2", "longwave_radiation"], shortwave: ["W/m2", "solar_radiation"], precipitation: ["mm/s", "precipitation_rate"] };
  const data: Record<string, string> = {};
  for (const [field, pairs] of Object.entries(f)) data[field] = await stored(pairs, ...UNITS[field]);
  const r = await invoke({ data, args: { ...SITE, outputs: ["SFCRNOFF"], start: "2020-07-01T12:00:00Z", end: "2020-07-02T12:00:00Z", spinupLoops: 2, outputStep: 10800 }, params: { GLACIER_OPTION: 1, soilLayers: [0.1, 0.2, 0.3, 0.4, 0.5] } });
  assert.ok(!r.isError, text(r));
  // The twelve hours before args.start are run as warm-up; the forcing after the end is not sent.
  assert.equal(sent.params.forcing.T2D.length, 37);
  assert.deepEqual([sent.params.forcing.start, sent.params.run.start, sent.params.run.report, sent.params.run.end, sent.params.run.spinupLoops, sent.params.run.outputStep], ["2020-07-01T00:00:00Z", "2020-07-01T00:00:00Z", "2020-07-01T12:00:00Z", "2020-07-02T12:00:00Z", 2, 10800]);
  assert.equal(sent.params.initial.skinTemperature, 290, "the air temperature where the model starts, hour 0");
  assert.match(text(r), /The model started 2020-07-01T00:00:00Z and ran the 0\.5 day\(s\) of forcing before args\.start as warm-up; the rows begin at args\.start\./);
  assert.equal(sent.params.initial.soilMoisture.length, 5);
  assert.equal(sent.params.options.physics.GLACIER_OPTION, 1);
  const s = r.structuredContent;
  assert.equal(s.kind, "handle");
  const d = await ctx.store.getDescriptor(s.descriptor.handle);
  assert.deepEqual([d.kind, d.units, d.standard_name, d.cf_standard_name], ["timeseries", "mm", "runoff", "surface_runoff_amount"]);
  assert.deepEqual(d.temporal, { start: "2020-07-01T12:00:00Z", end: "2020-07-02T12:00:00Z", step: "PT3H" });
  assert.deepEqual([...(d.derived_from ?? [])].sort(), Object.values(data).sort());
  assert.deepEqual(((await ctx.get(s.descriptor.handle)) as any[])[1], ["2020-07-01T15:00:00Z", 1]);
  assert.match(text(r), /after 2 spin-up pass\(es\) over the whole run/);
  assert.ok(!s.settings.defaulted.includes("params.GLACIER_OPTION") && !s.settings.defaulted.includes("args.spinupLoops"));
  assert.doesNotMatch(text(r), /which is a guess/, "spin-up passes replace the starting state");
  // Two passes of a day and a half and the half day of warm-up before the first row: short of the months NCAR advises.
  assert.match(text(r), /The model ran 3\.5 day\(s\) before the first row from a guessed soil state \(0\.3 m3\/m3\): NCAR's HRLDAS guidance is a few months to a year of spin-up, depending on the soil\./);
});

test("units: a stored series in another unit runs as given and is warned of, and precipitation as a depth is a setting", async () => {
  const f: Record<string, unknown> = forcing();
  const celsius = await stored((f.temperature as [string, number][]).map(([t, v]) => [t, v - 273.15]), "degC", "air_temperature");
  let r = await invoke({ data: { ...f, temperature: celsius }, args: SITE });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /The stored data\.temperature is in degC, and the model takes it in K: it ran as given, not converted\./);
  assert.ok(r.structuredContent.notes.some((n: string) => /data\.temperature is in degC/.test(n)), "in the structured reply too");
  assert.ok(Math.abs((sent as any).params.forcing.T2D[0] - ((f.temperature as [string, number][])[0][1] - 273.15)) < 1e-9, "sent as given, not converted");

  // Hourly totals in mm, as AORC gives precipitation.
  const depth = await stored((f.precipitation as [string, number][]).map(([t]) => [t, 3.6]), "mm", "precipitation");
  r = await invoke({ data: { ...f, precipitation: depth }, args: SITE });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /The stored data\.precipitation is in mm, and the model takes it in mm\/s: it ran as given, not converted\. If it is a depth over each step, set params\.precipitationUnits to 'mm\/step'\./);
  r = await invoke({ data: { ...f, precipitation: depth }, args: SITE, params: { precipitationUnits: "mm/step" } });
  assert.ok(!r.isError, text(r));
  assert.deepEqual((sent as any).params.forcing.RAINRATE.slice(0, 2), [0.001, 0.001], "3.6 mm in an hour is 0.001 mm/s");
  assert.match(text(r), /Precipitation was read as a depth in mm over each 3600 s step and divided by 3600/);
  r = await invoke({ data: f, args: SITE, params: { precipitationUnits: "inches" } });
  assert.match(text(r), /params\.precipitationUnits must be 'mm\/s' or 'mm\/step'/);
});

test("series that do not match: the shared period is used and said; a gap, another step or a missing series is refused", async () => {
  // Pressure starts three hours late and shortwave ends two early: the run is what all eight have.
  const f: Record<string, [string, number][]> = forcing(25) as any;
  let r = await invoke({ data: { ...f, pressure: f.pressure.slice(3), shortwave: f.shortwave.slice(0, 23) }, args: SITE });
  assert.ok(!r.isError, text(r));
  assert.deepEqual([sent.params.forcing.start, sent.params.forcing.T2D.length, sent.params.forcing.T2D[0], sent.params.run.start, sent.params.run.end], ["2020-07-01T03:00:00Z", 20, 293, "2020-07-01T03:00:00Z", "2020-07-01T22:00:00Z"]);
  assert.match(text(r), /The forcing series cover different periods; the run can use the one they share, 2020-07-01T03:00:00Z to 2020-07-01T22:00:00Z\./);
  assert.deepEqual(r.structuredContent.notes.length, 1);

  // No northward wind: the eastward one is the speed.
  const { windNorth: _, ...noNorth } = f;
  r = await invoke({ data: noNorth, args: SITE });
  assert.ok(!r.isError, text(r));
  assert.deepEqual(sent.params.forcing.V2D, new Array(25).fill(0));
  assert.match(text(r), /No data\.windNorth: data\.windEast was taken as the wind speed\./);

  sent = undefined;
  const gap = f.longwave.map(([t, v], i) => [t, i === 7 ? null : v]);
  r = await invoke({ data: { ...f, longwave: gap }, args: SITE });
  assert.match(text(r), /data\.longwave has no value at 2020-07-01T07:00:00Z: the model cannot run across a gap\. Fill it or shorten the period\./);
  // A gap before args.start: the warm-up begins after it; a gap after the end is not read.
  r = await invoke({ data: { ...f, longwave: gap }, args: { ...SITE, start: "2020-07-01T10:00:00Z" } });
  assert.ok(!r.isError, text(r));
  assert.deepEqual([sent.params.run.start, sent.params.run.report, sent.params.forcing.start, sent.params.forcing.LWDOWN.length], ["2020-07-01T08:00:00Z", "2020-07-01T10:00:00Z", "2020-07-01T08:00:00Z", 17]);
  const late = f.longwave.map(([t, v], i) => [t, i === 20 ? null : v]);
  r = await invoke({ data: { ...f, longwave: late }, args: { ...SITE, end: "2020-07-01T18:00:00Z" } });
  assert.ok(!r.isError, text(r));
  assert.equal(sent.params.forcing.LWDOWN.length, 19);

  sent = undefined;
  r = await invoke({ data: { ...f, temperature: f.temperature.filter((_, i) => i !== 5) }, args: SITE });
  assert.match(text(r), /data\.temperature is not evenly spaced: 2020-07-01T04:00:00Z is followed by 2020-07-01T06:00:00Z, and its step is 3600 s/);
  r = await invoke({ data: { ...f, precipitation: f.precipitation.filter((_, i) => i % 3 === 0) }, args: SITE });
  assert.match(text(r), /the forcing series must share one step: data\.temperature is 3600 s apart and data\.precipitation 10800 s/);
  r = await invoke({ data: { ...f, pressure: [1, 2, 3] }, args: SITE });
  assert.match(text(r), /data\.pressure must be a series with times/);
  const { shortwave: __, ...noSun } = f;
  r = await invoke({ data: noSun, args: SITE });
  assert.match(text(r), /data\.shortwave is required: downward shortwave radiation in W\/m2 \(aorc DSWRF_surface, nwm SWDOWN\)/);
  const { soil: ___, ...noSoil } = SITE;
  r = await invoke({ data: f, args: noSoil });
  assert.match(text(r), /args\.soil is required: the soil texture class/);
  r = await invoke({ data: f, args: SITE, params: { DYNAMIC_VEG_OPTION: 5 } });
  assert.match(text(r), /args\.lai is required with DYNAMIC_VEG_OPTION 5/);
  assert.equal(sent, undefined, "each refused before the service is called");
});

test("the period: half-hourly forcing that ends on a half hour runs to the last whole hour, and says so", async () => {
  const half = (v: number) => Array.from({ length: 6 }, (_, i) => [new Date(Date.parse("2020-07-01T00:00:00Z") + i * 1800e3).toISOString(), v]);
  const r = await invoke({ data: Object.fromEntries(Object.entries(BASE).map(([k, v]) => [k, half(v)])), args: SITE });
  assert.ok(!r.isError, text(r));
  assert.deepEqual([sent.params.forcing.step, sent.params.options.timeStep, sent.params.run.end, sent.params.run.outputStep], [1800, 1800, "2020-07-01T02:00:00Z", 1800]);
  assert.match(text(r), /The run ends 2020-07-01T02:00:00Z, the last whole hour from its start that the forcing reaches\./);
});

test("coarser forcing: three-hourly series run at an hourly model step, output at the forcing's", async () => {
  const three = (v: number) => Array.from({ length: 9 }, (_, i) => [hour(3 * i), v]);
  const r = await invoke({ data: Object.fromEntries(Object.entries(BASE).map(([k, v]) => [k, three(v)])), args: SITE });
  assert.ok(!r.isError, text(r));
  assert.deepEqual([sent.params.forcing.step, sent.params.options.timeStep, sent.params.run.outputStep], [10800, 3600, 10800]);
});

test("the op's refusals and warnings read in the call's names, and a service that is down or has no model says so", async () => {
  const f = forcing();
  // A series in another unit: the service runs it and warns, in the call's names.
  answer = (body) => ({ ...result(body.params), summary: { ...result(body.params).summary, warnings: ["forcing.PSFC has 24 value(s) outside 20000 to 110000, the first 993 at 2020-07-01T00:00:00Z: the model takes surface pressure in Pa, and ran it as given."] } });
  let r = await invoke({ data: f, args: SITE });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /data\.pressure has 24 value\(s\) outside 20000 to 110000, the first 993 at 2020-07-01T00:00:00Z: the model takes surface pressure in Pa, and ran it as given\./);
  assert.ok(r.structuredContent.notes.some((n: string) => n.startsWith("data.pressure has 24")));
  answer = () => ({ error: { message: "model.noahmp: options.physics.SURFACE_RUNOFF_OPTION is 99, outside 1 to 8" } });
  assert.match(text(await invoke({ data: f, args: SITE, params: { SURFACE_RUNOFF_OPTION: 99 } })), /failed: params\.SURFACE_RUNOFF_OPTION is 99, outside 1 to 8/);
  answer = () => ({ error: { message: "model.noahmp: site.vegetation 16 is water in the USGS classes: the model runs on land" } });
  assert.match(text(await invoke({ data: f, args: { ...SITE, vegetation: 16 } })), /failed: args\.vegetation 16 is water in the USGS classes/);
  answer = () => ({ error: { message: "model.noahmp: options.soilLayers must list 4 to 10 layer thicknesses in m, the top one first: the model's roots reach the fourth layer" } });
  assert.match(text(await invoke({ data: f, args: SITE, params: { soilLayers: [1, 1] } })), /failed: params\.soilLayers must list 4 to 10/);

  answer = () => ({ error: { message: "unknown op 'model.noahmp'", op: "model.noahmp" } });
  r = await invoke({ data: f, args: SITE });
  assert.match(text(r), /has no model in it: its image predates this function\. Rebuild it \(docker compose up -d --build\)\./);
  answer = undefined;

  const url = process.env.GEO_CONTAINER_URL;
  process.env.GEO_CONTAINER_URL = "http://127.0.0.1:9";
  try {
    r = await invoke({ data: f, args: SITE });
    assert.ok(r.isError);
    assert.match(text(r), /the model runs in the geo service, which is not answering at http:\/\/127\.0\.0\.1:9 .*Is the container running\?/);
  } finally {
    process.env.GEO_CONTAINER_URL = url;
  }
});

test("settings by another name or in the other part are read where they belong; a name that is none is said; the model's changes to the start are said", async () => {
  const f = forcing();
  // NWM's older RUNOFF_OPTION, a setting in another case, and one in args that is a params one.
  let r = await invoke({ data: f, args: { ...SITE, timeStep: 1800 }, params: { RUNOFF_OPTION: 3, dynamic_veg_option: 1, SURFACE_RUNOF_OPTION: 9 } });
  assert.ok(!r.isError, text(r));
  const physics = (sent as any).params.options.physics;
  assert.deepEqual([physics.SURFACE_RUNOFF_OPTION, physics.SUBSURFACE_RUNOFF_OPTION, physics.DYNAMIC_VEG_OPTION, (sent as any).params.options.timeStep], [3, 3, 1, 1800]);
  assert.match(text(r), /params\.SURFACE_RUNOF_OPTION is not a setting of this function and was not read; did you mean params\.SURFACE_RUNOFF_OPTION\?/);
  assert.ok(r.structuredContent.notes.some((n: string) => n.startsWith("params.SURFACE_RUNOF_OPTION")));
  r = await invoke({ data: { ...f, rain: f.precipitation }, args: SITE });
  assert.match(text(r), /data\.rain is not a forcing series of this function and was not read/);

  // What the model did to the starting state, in the call's names.
  answer = (body) => ({ ...result(body.params), summary: { ...result(body.params).summary, adjusted: ["initial.snowDepth is 0 beside 100 mm of snow water: the model starts the snow 0.5 m deep (0.005 m a mm)."] } });
  r = await invoke({ data: f, args: { ...SITE, snowWater: 100 } });
  answer = undefined;
  assert.match(text(r), /args\.snowDepth is 0 beside 100 mm of snow water: the model starts the snow 0\.5 m deep/);
});

// ── jobs ──────────────────────────────────────────────────────────────────

const checkJob = (args: Record<string, unknown>) => client.callTool({ name: "check_job", arguments: args }) as Promise<any>;
const latest = (): Held => [...held.values()].at(-1)!;

test("a run not done within args.wait goes on as a job in model steps; check_job follows the forcing, then the steps and the time left, and stores the result once", async () => {
  holding = true;
  try {
    const r = await invoke({ data: forcing(49), args: { ...SITE, spinupLoops: 1, wait: 0 } });
    assert.ok(!r.isError, text(r));
    const job = r.structuredContent.job;
    // 48 hourly steps, run twice.
    assert.deepEqual([job.state, job.total, job.unit], ["running", 96, "steps"]);
    assert.match(job.label, /^Noah-MP on one column at \(41\.66, -91\.54\), 2020-07-01T00:00:00Z to 2020-07-03T00:00:00Z$/);
    assert.match(text(r), /The run goes on past this call, as a job: 96 model step\(s\), 1 spin-up pass\(es\) counted/);
    const run = latest();
    run.progress = { phase: "forcing", files: 49, filesDone: 20, steps: 96, stepsDone: 0 };
    let v = (await checkJob({ job: job.job })).structuredContent.jobs[0];
    assert.deepEqual([v.done, v.secondsLeft, v.detail], [0, null, "writing the forcing: file 20 of 49"]);
    // 72 of 96 steps in 6 s of the model: 2 s left.
    run.progress = { phase: "running", steps: 96, stepsDone: 72, pass: 2, passes: 2, date: "2020-07-02T00:00:00Z", runSeconds: 6 };
    v = (await checkJob({ job: job.job })).structuredContent.jobs[0];
    assert.deepEqual([v.done, v.secondsLeft, v.detail], [72, 2, "pass 2 of 2 · model time 2020-07-02T00:00:00Z"]);
    run.state = "done";
    const [a, b] = await Promise.all([checkJob({ job: job.job }), checkJob({ job: job.job })]);
    const done = [a, b].map((x) => x.structuredContent.jobs[0]).find((x) => x.result)!;
    assert.equal(done.state, "done");
    assert.equal(done.done, 96);
    assert.match(done.result.text, /^\d+ column\(s\), 2020-07-01T00:00:00Z to 2020-07-03T00:00:00Z, stored as ws:\/\/[0-9a-z]{7}\.$/);
    const again = await checkJob({ job: job.job });
    assert.equal(again.structuredContent.jobs[0].result.handle, done.result.handle);
    assert.match(text(again), /Ran Noah-MP .* on one column at \(41\.66, -91\.54\)/);
  } finally {
    holding = false;
  }
});

test("a job stopped with check_job's cancel keeps nothing, as the model writes its output at the end, and says so", async () => {
  holding = true;
  try {
    const job = (await invoke({ data: forcing(25), args: { ...SITE, wait: 0 } })).structuredContent.job.job;
    const run = latest();
    assert.equal((await checkJob({ job, cancel: true })).structuredContent.jobs[0].cancelling, true);
    run.reply = { descriptor: null, summary: null, error: { message: "model.noahmp: the run was stopped by the user after 3 s of the model, before its end, and gave nothing: the model writes its output when the run is done" } };
    run.state = "cancelled";
    const v = (await checkJob({ job })).structuredContent.jobs[0];
    assert.equal(v.state, "cancelled");
    assert.equal(v.result, undefined);
    assert.match(v.error, /stopped by the user after 3 s of the model, before its end, and gave nothing/);
  } finally {
    holding = false;
  }
});
