// hydromcp:model.noahmp against the model itself: the gateway function called
// as a model would call it, the geo service running Noah-MP, and the answers held to what
// NCAR's own build wrote for its Bondville case (containers/geo-transform/test/data/
// noahmp-bondville.json, written by test/generate/noahmp.sh there). Needs the geo service with
// the model in its image (docker compose up -d --build) and Postgres; not part of `npm test`.
//
//   npm run test:noahmp                             (from packages/mcp-server)
//
// The op alone is tested in the service's own suite (test/noahmp.test.mjs), and this
// function's reading of a call against a stand-in for the service (test/noahmp.test.ts).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext, sharedBlobRoot } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { containerUrl } from "../src/geo/remote.ts";
import { NOAHMP } from "../src/hydromcp/noahmp.ts";

const ID = "hydromcp:model.noahmp";
const B = JSON.parse(readFileSync(new URL("../../../containers/geo-transform/test/data/noahmp-bondville.json", import.meta.url), "utf8"));
const REF = B.runs[0];
const FIELD: Record<string, string> = { T2D: "temperature", Q2D: "specificHumidity", PSFC: "pressure", U2D: "windEast", V2D: "windNorth", LWDOWN: "longwave", SWDOWN: "shortwave", RAINRATE: "precipitation" };
const at = (i: number): string => new Date(Date.parse(B.start) + i * B.step * 1000).toISOString().replace(".000Z", "Z");
/** Bondville's forcing as the function takes it: [time, value] pairs by field. */
const pairs = (): Record<string, [string, number][]> => Object.fromEntries(Object.entries(FIELD).map(([model, field]) => [field, (B.forcing[model] as number[]).map((v, i) => [at(i), v])]));
/** NCAR's example run as a call: its site, starting state and namelist in place of the defaults. */
const PHYSICS = Object.fromEntries(NOAHMP.inputs.find((i) => i.name === "params")!.fields!.filter((f) => /_OPTION$|^SNOW_THERMAL/.test(f.name)).map((f) => [f.name, B.namelist[f.name]]));
const { greenMin: _, ...SITE } = B.site;
const example = () => ({
  data: pairs(),
  args: { ...SITE, ...B.initial, outputs: Object.keys(REF.values), outputStep: B.outputStep },
  params: { landUse: "MODIS", soilLayers: [0.1, 0.3, 0.6, 1.0], forcingHeight: B.forcingHeight, ...PHYSICS },
});

let ctx: ServerContext;
let client: Client;
let session: string;

before(async () => {
  const health: any = await fetch(`${containerUrl()}/health`).then((r) => r.json()).catch(() => null);
  if (!health) throw new Error(`The geo-transform service isn't answering at ${containerUrl()}: docker compose up -d first.`);
  if (!health.ops.includes("model.noahmp")) throw new Error(`The geo-transform service at ${containerUrl()} has no model in it: rebuild its image (docker compose up -d --build).`);
  ctx = new ServerContext({ blobRoot: sharedBlobRoot() });
  await ctx.init();
  const server = await createServer(ctx);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "noahmp-specs", version: "0.0.0" });
  await Promise.all([client.connect(clientT), server.connect(serverT)]);
  session = await ctx.store.createSession();
});

after(async () => {
  await client?.close();
  await ctx?.close();
});

const invoke = (inputs: unknown) => client.callTool({ name: "invoke_analysis_function", arguments: { id: ID, inputs, session } }) as Promise<any>;
const text = (r: any): string => r.content[0].text;
/** Equal as 32-bit numbers written to nine figures. */
const same = (got: number, want: number, what: string) => assert.ok(Math.abs(got - want) <= 2e-7 * Math.abs(want) || Math.abs(got - want) < 1e-12, `${what}: ${got} is not ${want}`);
/** A reference variable as the function's columns. */
const columnsOf = (name: string, rows: any[]): [string, number[]][] => (Array.isArray(rows[0]) ? rows[0].map((_: number, k: number) => [`${name}_${k + 1}`, rows.map((r) => r[k])]) : [[name, rows]]);

test("Bondville through the gateway: NCAR's example namelist gives what NCAR's own build wrote, at every output time", async () => {
  const r = await invoke(example());
  assert.ok(!r.isError, text(r));
  const s = r.structuredContent;
  assert.equal(s.kind, "handle");
  assert.deepEqual(s.model, { hrldas: B.hrldas, noahmp: B.noahmp }, "the service's model is the commit the reference was built from");
  const rows = (await ctx.get(s.descriptor.handle)) as Record<string, number | string>[];
  assert.deepEqual(rows.map((row) => row.time), REF.times);
  for (const [name, values] of Object.entries(REF.values)) {
    for (const [column, want] of columnsOf(name, values as any[])) want.forEach((w, i) => same(rows[i][column] as number, w, `${column} at ${rows[i].time}`));
  }
  assert.deepEqual(s.settings.defaulted.sort(), ["args.end", "args.spinupLoops", "args.start", "params.precipitationUnits", "params.timeStep"], "everything else was given");
  assert.deepEqual([s.run.steps, s.run.timeStep, s.run.outputStep], [1440, 1800, 10800]);
  assert.match(text(r), /Ran Noah-MP 17751dc in HRLDAS cd96df4 \(NCAR\) on one column at \(40\.0099983, -88\.3700027\): 1998-01-02T00:00:00Z to 1998-02-01T00:00:00Z, 1440 steps of 1800 s; 241 rows/);
});

test("the forcing as stored series, one output: a stored series of surface runoff equal to the reference", async () => {
  const UNITS: Record<string, [string, string]> = {
    temperature: ["K", "air_temperature"], specificHumidity: ["kg/kg", "specific_humidity"], pressure: ["Pa", "surface_pressure"], windEast: ["m/s", "wind_speed"],
    windNorth: ["m/s", "wind_speed"], longwave: ["W/m2", "longwave_radiation"], shortwave: ["W/m2", "solar_radiation"], precipitation: ["mm/s", "precipitation_rate"],
  };
  const data: Record<string, string> = {};
  for (const [field, series] of Object.entries(pairs())) {
    const put = await ctx.store.put(session, series, { kind: "timeseries", units: UNITS[field][0], standard_name: UNITS[field][1], temporal: { start: series[0][0], end: series[series.length - 1][0], step: "PT30M" }, forceHandle: true });
    data[field] = put.kind === "handle" ? put.descriptor.handle : "";
  }
  const call = example();
  const r = await invoke({ ...call, data, args: { ...call.args, outputs: ["SFCRNOFF"] } });
  assert.ok(!r.isError, text(r));
  const d = r.structuredContent.descriptor;
  assert.deepEqual([d.kind, d.units, d.standard_name], ["timeseries", "mm", "runoff"]);
  assert.deepEqual(d.temporal, { start: B.start, end: REF.times.at(-1), step: "PT3H" });
  const series = (await ctx.get(d.handle)) as [string, number][];
  assert.deepEqual(series.map(([t]) => t), REF.times);
  series.forEach(([t, v], i) => same(v, REF.values.SFCRNOFF[i], `SFCRNOFF at ${t}`));
});

test("precipitation as a depth over each step gives the run its rate gives", async () => {
  const call = example();
  const depth = call.data.precipitation.map(([t, v]): [string, number] => [t, v * B.step]);
  const r = await invoke({ ...call, data: { ...call.data, precipitation: depth }, args: { ...call.args, outputs: ["SFCRNOFF", "SNEQV"] }, params: { ...call.params, precipitationUnits: "mm/step" } });
  assert.ok(!r.isError, text(r));
  const rows = (await ctx.get(r.structuredContent.descriptor.handle)) as Record<string, number>[];
  // The rate goes through a multiplication and a division on the way: equal to a part in a million.
  rows.forEach((row, i) => assert.ok(Math.abs(row.SFCRNOFF - REF.values.SFCRNOFF[i]) <= 1e-6 * Math.max(1, REF.values.SFCRNOFF[i]), `SFCRNOFF at ${row.time}`));
});

test("the defaults run: the same column as USGS cropland under the National Water Model's options", async () => {
  const r = await invoke({ data: pairs(), args: { ...SITE, vegetation: 2 } });
  assert.ok(!r.isError, text(r));
  const s = r.structuredContent;
  assert.deepEqual(s.columns.map((c: any) => c.name), ["SFCRNOFF", "UGDRNOFF", "ECAN", "ETRAN", "EDIR", "SNEQV", "SOIL_M_1", "SOIL_M_2", "SOIL_M_3", "SOIL_M_4"]);
  assert.deepEqual([s.settings.landUse, s.settings.physics.SURFACE_RUNOFF_OPTION, s.settings.outputStep, s.settings.timeStep], ["USGS", 7, 1800, 1800]);
  const rows = (await ctx.get(s.descriptor.handle)) as Record<string, number>[];
  assert.equal(rows.length, 1441, "a row every half hour for 30 days, and the starting state");
  // The totals only grow, the soil starts at the default and stays a moisture, and the run is not the example's.
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i].SFCRNOFF >= rows[i - 1].SFCRNOFF - 1e-9 && rows[i].UGDRNOFF >= rows[i - 1].UGDRNOFF - 1e-9, `the totals at ${rows[i].time}`);
  assert.equal(rows[0].SOIL_M_1, 0.300000012, "0.3 as the model holds it");
  assert.ok(rows.every((row) => row.SOIL_M_1 > 0.02 && row.SOIL_M_1 < 0.6 && row.SNEQV >= 0));
  assert.ok(Math.abs(rows.at(-1)!.SFCRNOFF - REF.values.SFCRNOFF.at(-1)) > 0.5, "Xinanjiang runoff is not Schaake's");
  assert.match(text(r), /Not given and taken by default: .*all of the 20 physics options, among them the runoff scheme, 7/);
});

test("what the model's op refuses, and warns of, reads in the call's names", async () => {
  const call = example();
  // Pressure in hPa: run as given, and warned of.
  let r = await invoke({ ...call, data: { ...call.data, pressure: call.data.pressure.map(([t, v]) => [t, v / 100]) } });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /data\.pressure has \d+ value\(s\) outside 20000 to 110000, the first 993 at 1998-01-02T00:00:00Z: the model takes surface pressure in Pa, and ran it as given\./);
  r = await invoke({ ...call, params: { ...call.params, SURFACE_RUNOFF_OPTION: 5, SUBSURFACE_RUNOFF_OPTION: 5 } });
  assert.match(text(r), /SURFACE_RUNOFF_OPTION = 5 is the Miguez-Macho and Fan groundwater scheme/);
  r = await invoke({ ...call, args: { ...call.args, vegetation: 17 } });
  assert.match(text(r), /args\.vegetation 17 is water in the MODIFIED_IGBP_MODIS_NOAH classes/);
  r = await invoke({ ...call, args: { ...call.args, outputs: ["RUNOFF"] } });
  assert.match(text(r), /the model writes no output 'RUNOFF'\. It writes: .*SFCRNOFF/);
  // A run of many steps is not refused (since 2026-10-23): it runs, as a job when it outlasts the
  // call's wait. 433,440 steps took about 25 s here.
  r = await invoke({ ...call, args: { ...call.args, spinupLoops: 300 } });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /1440 steps of 1800 s, after 300 spin-up pass\(es\) over the whole run/);
});
