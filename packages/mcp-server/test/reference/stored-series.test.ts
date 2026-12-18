// Stored series, checked by running (rubric item 10). A stored series is an
// artifact of the workspace: its values in the blob store, its descriptor (units, what it
// measures, its step) in the database, and a ws:// handle that names both. Against answers from
// outside the code:
//   A  values worked by hand, and FAO-56's Example 18
//   C  properties that must hold: a stored series gives what its numbers give, comes back
//      stored and derived from it, and is refused by name where a function takes plain values
// Every call goes through invoke_analysis_function, as a client's would.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../../src/context.ts";
import { createServer } from "../../src/server.ts";
import { HYDROLANG_NOTES } from "../../src/gateway/hydrolang-notes.ts";
import { OWN_FUNCTIONS } from "../../src/hydromcp/functions.ts";
import { parseOutType, mismatch } from "../../src/gateway/output-type.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;
let session: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "stored-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "stored-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
  session = await ctx.store.createSession();
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

const STEP_MS: Record<string, number> = { P1D: 864e5, PT1H: 36e5, PT30M: 18e5 };
/** The i-th time of a series at `step` from 1 January 2001. */
function timeAt(step: string, i: number): string {
  const d = new Date(Date.UTC(2001, 0, 1));
  if (step === "P1M") d.setUTCMonth(i);
  else if (step === "P1Y") d.setUTCFullYear(2001 + i);
  else d.setTime(d.getTime() + i * STEP_MS[step]);
  return d.toISOString();
}

/** Stores values (or [time, value] pairs) as a timeseries, and returns its handle. */
async function store(values: unknown[], o: { standard_name?: string; units?: string; step?: string; offset?: number } = {}): Promise<string> {
  const step = o.step ?? "P1D";
  const pairs = Array.isArray(values[0]) ? (values as unknown[][]) : values.map((v, i) => [timeAt(step, i + (o.offset ?? 0)), v]);
  const put = await ctx.store.put(session, pairs, {
    kind: "timeseries", standard_name: o.standard_name ?? "standardized_anomaly", units: o.units ?? "1",
    temporal: { start: String(pairs[0][0]), end: String(pairs[pairs.length - 1][0]), step }, forceHandle: true,
  } as any);
  assert.equal(put.kind, "handle");
  return (put as any).descriptor.handle;
}

async function invoke(id: string, inputs: unknown): Promise<any> {
  return client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs, session } });
}
/** The value of a reply, read back from the store when it was stored, with what it was stored as. */
async function received(r: any): Promise<{ value: any; descriptor?: any }> {
  const sc = JSON.parse(JSON.stringify(r.structuredContent));
  return sc.kind === "handle" ? { value: await ctx.store.get(sc.descriptor.handle), descriptor: sc.descriptor } : { value: sc.value };
}
async function value(id: string, inputs: unknown): Promise<any> {
  const r = await invoke(id, inputs);
  assert.ok(!r.isError, `${id}: ${r.content?.[0]?.text}`);
  return (await received(r)).value;
}

const isNums = (v: any) => Array.isArray(v) && v.length > 1 && v.every((x: any) => typeof x === "number" || x === null);
const isPairs = (v: any) => Array.isArray(v) && v.length > 1 && v.every((p: any) => Array.isArray(p) && p.length === 2 && typeof p[0] === "string");
const isColumns = (v: any) => Array.isArray(v) && v.length === 2 && Array.isArray(v[0]) && v[0].every((x: any) => typeof x === "string") && isNums(v[1]);
/** A result without its times: what a series gives whatever layout it came in. */
const bare = (v: any): any => (isPairs(v) ? v.map((p: any) => p[1]) : isColumns(v) ? v[1] : v);
function same(a: any, b: any, path = "result"): string | null {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a)) ? null : `${path}: ${a} and ${b}`;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${path}: ${a.length} and ${b.length} values`;
    for (let i = 0; i < a.length; i++) {
      const m = same(a[i], b[i], `${path}[${i}]`);
      if (m) return m;
    }
    return null;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    // The units a stored series records are what a stored call adds.
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (k === "units") continue;
      const m = same(a[k], b[k], `${path}.${k}`);
      if (m) return m;
    }
    return null;
  }
  return a === b ? null : `${path}: ${JSON.stringify(a)} and ${JSON.stringify(b)}`;
}

/** The quantity a function's series is most plausibly of, so that units checks pass. */
function quantity(id: string, field: string): { standard_name: string; units: string; step: string } {
  const step = /ETThornthwaite|ETBlaneyCriddle|spiCompute/.test(id) ? "P1M" : /frequency\.analysis/.test(id) ? "P1Y" : /Intensity|hyetogen|rainaggr|Erosivity/.test(id) ? "PT1H" : "P1D";
  if (/temperature/i.test(field)) return { standard_name: "air_temperature", units: "degC", step };
  if (/rain|precip|hydro\.(arithmetic|thiessen|spiCompute|rainfall|hyetogen|rainaggr|detectPrecip|stochastic|bucketmodel)/i.test(`${field} ${id}`)) return { standard_name: "precipitation", units: "mm", step };
  if (/flow|hydro\.|frequency/i.test(`${field} ${id}`)) return { standard_name: "discharge", units: "m3/s", step };
  return { standard_name: "standardized_anomaly", units: "1", step };
}

/** Where the example's elements are a layout of their own and not series, and the function
 *  refuses them as stored series with its own message. */
const NOT_SERIES: Record<string, RegExp> = {
  // [time ratios, flow ratios] or [times, flows]: two lists, or one flood series, never two series.
  "hydrolang:analyze.hydro.unithydrocons": /data must be \[times, flows\]/,
};

test("every listed function given its example's data as a stored series gives what the numbers give, or refuses it by name (C)", async () => {
  const listed: any = await client.callTool({ name: "list_analysis_functions", arguments: {} });
  const wrong: string[] = [];
  let checked = 0;
  for (const { id } of listed.structuredContent.functions as { id: string }[]) {
    const own = id.startsWith("hydromcp:");
    // A function the geo service runs has no service to run it here: test/noahmp.test.ts runs it
    // against a stand-in, and geo-specs/noahmp.ts against the model.
    if (own && OWN_FUNCTIONS.find((f) => `hydromcp:${f.name}` === id)?.remote) continue;
    const example: any = own ? OWN_FUNCTIONS.find((f) => `hydromcp:${f.name}` === id)?.example : HYDROLANG_NOTES[id.replace("hydrolang:analyze.", "")]?.example;
    const d: any = (await client.callTool({ name: "describe_analysis_function", arguments: { id } })).structuredContent;
    const descriptor = d.descriptor;
    // Where the example holds a series: data itself, its elements, or the fields of data.
    const slots: { path: string; get: (x: any) => any; set: (x: any, v: any) => void }[] = [];
    if (isNums(example.data) || isPairs(example.data) || isColumns(example.data)) slots.push({ path: "data", get: (x) => x.data, set: (x, v) => (x.data = v) });
    // Elements of two numbers are pairs such as [stage, discharge], not series.
    else if (Array.isArray(example.data) && example.data.length && example.data.every((e: any) => (isNums(e) && e.length > 2) || isPairs(e))) {
      example.data.forEach((_: any, i: number) => slots.push({ path: `data.${i}`, get: (x) => x.data[i], set: (x, v) => (x.data[i] = v) }));
    } else if (example.data && typeof example.data === "object" && !Array.isArray(example.data)) {
      for (const [k, v] of Object.entries(example.data)) if (isNums(v) || isPairs(v)) slots.push({ path: `data.${k}`, get: (x) => x.data[k], set: (x, h) => (x.data[k] = h) });
    }
    if (!slots.length) continue;
    const takes = (path: string): boolean => {
      const [, field] = path.split(".");
      const input = descriptor.inputs.find((i: any) => i.name === "data");
      const f = field !== undefined && !/^\d+$/.test(field) ? input?.fields?.find((x: any) => x.name === field) : undefined;
      return /stored|handle/i.test(`${f?.description ?? ""} ${input?.description ?? ""}`);
    };
    const plainReply = await invoke(id, example);
    if (plainReply.isError) {
      wrong.push(`${id}: its example fails: ${plainReply.content[0].text}`);
      continue;
    }
    // A function that draws random numbers draws the same ones from the seed of the plain call.
    const seed = plainReply.structuredContent.seed;
    const inputs = structuredClone(example);
    if (seed !== undefined) inputs.params = { ...inputs.params, seed };
    const handles: string[] = [];
    for (const sl of slots) {
      const h = await store(sl.get(example), quantity(id, sl.path));
      handles.push(h);
      sl.set(inputs, h);
    }
    const r = await invoke(id, inputs);
    checked++;
    const notTaken = slots.filter((sl) => !takes(sl.path)).map((sl) => sl.path);
    if (notTaken.length) {
      if (!r.isError || !notTaken.some((p) => r.content[0].text.includes(`${p} is a stored series`))) wrong.push(`${id}: a stored series in ${notTaken.join(", ")}, where its description does not take one, was not refused by name`);
      continue;
    }
    if (r.isError && NOT_SERIES[id]?.test(r.content[0].text)) continue;
    if (r.isError) {
      wrong.push(`${id}: refused a stored series its description takes: ${r.content[0].text.slice(0, 160)}`);
      continue;
    }
    const plain = await received(plainReply);
    const got = await received(r);
    const differs = same(bare(plain.value), bare(got.value));
    // Events found on a stored series carry its dates where plain values have positions.
    if (differs && !/detectPrecipEvents/.test(id)) wrong.push(`${id}: a stored series gives another result than its numbers: ${differs}`);
    // An output that may be a stored series is one, derived from its input, when its input was.
    let type;
    try {
      type = parseOutType(descriptor.output.kind);
    } catch {
      type = null;
    }
    if (type && !mismatch(type, { stored: true }) && slots.length === 1 && !got.descriptor) wrong.push(`${id}: a stored input gave an inline result, where its output may be a stored series`);
    if (got.descriptor && !handles.some((h) => got.descriptor.derived_from?.includes(h))) wrong.push(`${id}: its stored result does not record the series it came from`);
  }
  assert.ok(checked > 50, `${checked} functions checked`);
  assert.deepEqual(wrong, []);
});

test("paired tests and regression match two stored series on their dates (A: by hand)", async () => {
  // Days 1-5 and days 2-4: the pairs are (2, 5), (3, 7), (4, 9); day 5 of a has no b.
  const a = await store([1, 2, 3, 4, 99], { standard_name: "discharge", units: "m3/s" });
  const b = await store([5, 7, 9], { standard_name: "discharge", units: "m3/s", offset: 1 });
  // Differences −3, −4, −5: mean −4, sd 1, t = −4 / (1/√3) = −6.928 on 2 df.
  const t = await value("hydrolang:analyze.stats.tTest", { params: { type: "paired" }, data: { sample1: a, sample2: b } });
  assert.ok(Math.abs(t.t + 4 * Math.sqrt(3)) < 1e-9 && t.df === 2, JSON.stringify(t));
  const w = await value("hydrolang:analyze.stats.wilcoxonSignedRank", { data: { sample1: a, sample2: b } });
  assert.equal(w.n, 3);
  // y = 1 + 2x exactly on the shared days; the first and last days of x have no y and are left out.
  const r1 = await value("hydrolang:analyze.stats.regression", { data: { X: a, y: b } });
  [1, 2].forEach((want, i) => assert.ok(Math.abs(r1[i] - want) < 1e-9, JSON.stringify(r1)));
  // Two predictors as a list of stored series, on four shared days: y = 1 + 2 x1 − x2.
  const x1 = await store([1, 2, 3, 4], { standard_name: "discharge", units: "m3/s" });
  const x2 = await store([4, 1, 3, 2], { standard_name: "discharge", units: "m3/s" });
  const y = await store([1 + 2 - 4, 1 + 4 - 1, 1 + 6 - 3, 1 + 8 - 2], { standard_name: "discharge", units: "m3/s" });
  const coefficients = await value("hydrolang:analyze.stats.regression", { data: { X: [x1, x2], y } });
  [1, 2, -1].forEach((want, i) => assert.ok(Math.abs(coefficients[i] - want) < 1e-9, JSON.stringify(coefficients)));
  // A target per entry of Y, each a stored series.
  const two = await value("hydrolang:analyze.stats.multiregression", { data: { X: [[1], [2], [3]], Y: [b, b] } });
  assert.deepEqual(two, [[3, 2], [3, 2]]);
});

test("Penman-Monteith and Priestley-Taylor take daily stored series and give a daily series (A: FAO-56 Example 18)", async () => {
  // FAO-56 Example 18 on two days, with a number for what does not change: 3.85 mm/day each.
  const met = { standard_name: "air_temperature", units: "degC" };
  const params = {
    netRadiation: await store([13.28, 13.28], { standard_name: "solar_radiation", units: "MJ/m2/day" }),
    temperature: await store([16.9, 16.9], met),
    windSpeed: 2.078, saturationVaporPressure: 1.997, actualVaporPressure: 1.409, psychrometricConstant: 0.0666, soilHeatFlux: 0.14,
  };
  const r = await invoke("hydrolang:analyze.hydro.ETPenmanMontheith", { params });
  assert.ok(!r.isError, r.content[0].text);
  const pm = await received(r);
  assert.equal(pm.descriptor.standard_name, "evapotranspiration");
  assert.equal(pm.descriptor.units, "mm");
  assert.equal(pm.descriptor.temporal.step, "P1D");
  pm.value.forEach(([, v]: [string, number]) => assert.ok(Math.abs(v - 3.85) < 0.01, `ET0 ${v}`));
  // The same on plain numbers, day by day.
  const plain = await value("hydrolang:analyze.hydro.ETPenmanMontheith", { params: { ...params, netRadiation: 13.28, temperature: 16.9 } });
  assert.ok(Math.abs(pm.value[0][1] - plain) < 1e-12);
  const pt = await received(await invoke("hydrolang:analyze.hydro.ETPriestelyTaylor", { params: { netRadiation: params.netRadiation, temperature: params.temperature } }));
  const ptPlain = await value("hydrolang:analyze.hydro.ETPriestelyTaylor", { params: { netRadiation: 13.28, temperature: 16.9 } });
  assert.equal(pt.descriptor.units, "mm");
  assert.ok(Math.abs(pt.value[1][1] - ptPlain) < 1e-12);
  // An hourly series is not a day, and a plain list beside a series has no dates to match.
  const hourly = await store([16.9, 17], { ...met, step: "PT1H" });
  assert.match((await invoke("hydrolang:analyze.hydro.ETPriestelyTaylor", { params: { netRadiation: 13, temperature: hourly } })).content[0].text, /send daily series/);
  assert.match((await invoke("hydrolang:analyze.hydro.ETPriestelyTaylor", { params: { netRadiation: [13, 14], temperature: params.temperature } })).content[0].text, /netRadiation is a list with no times/);
});

test("interception, erosivity, the observed unit hydrograph and a storm's response take stored series (A: by hand; C)", async () => {
  // Interception: each day's rain a storm; the losses are those of the plain depths, stored.
  const rain = await store([2, 10, 25, 0], { standard_name: "precipitation", units: "mm" });
  const gash = { model: "gash-sparse", canopyStorageCapacity: 1.2, canopyCover: 0.7, evaporationRatio: 0.1 };
  const losses = await received(await invoke("hydrolang:analyze.hydro.rainfallInterceptionModel", { params: { ...gash, totalRainfall: rain } }));
  assert.equal(losses.descriptor.standard_name, "interception_loss");
  assert.deepEqual(bare(losses.value), await value("hydrolang:analyze.hydro.rainfallInterceptionModel", { params: { ...gash, totalRainfall: [2, 10, 25, 0] } }));
  // Erosivity: depths of 5, 20 and 10 mm in half hours are intensities of 10, 40 and 20 mm/h.
  const storm = await store([5, 20, 10], { standard_name: "precipitation", units: "mm", step: "PT30M" });
  const ei = await value("hydrolang:analyze.hydro.rainfallErosivityIndex", { data: { intensity: storm } });
  assert.ok(Math.abs(ei - (await value("hydrolang:analyze.hydro.rainfallErosivityIndex", { data: { intensity: [10, 40, 20], duration: [0.5, 0.5, 0.5] } }))) < 1e-9);
  // The observed unit hydrograph from a stored hourly flood: its times are hours from the start.
  const flood = await store([0, 5, 12, 8, 3, 0], { standard_name: "discharge", units: "m3/s", step: "PT1H" });
  const uh = { params: { drainagearea: 10, type: "obs", units: "m" } };
  assert.deepEqual(await value("hydrolang:analyze.hydro.unithydrocons", { ...uh, data: flood }), await value("hydrolang:analyze.hydro.unithydrocons", { ...uh, data: [[0, 1, 2, 3, 4, 5], [0, 5, 12, 8, 3, 0]] }));
  // A storm's response from stored rain and flow is what the two arrays give.
  const dates = [0, 1, 2, 3, 4, 5].map((i) => timeAt("P1D", i));
  const window = { eventStart: dates[0], eventEnd: dates[5], baseflowThreshold: 2.5 };
  const p = [10, 25, 5, 0, 0, 0];
  const q = [3, 8, 20, 12, 6, 4];
  const fromStore = await value("hydrolang:analyze.hydro.analyzeCollectionofEvents", {
    args: window, data: [await store(p, { standard_name: "precipitation", units: "mm" }), await store(q, { standard_name: "discharge", units: "m3/s" })],
  });
  assert.deepEqual(fromStore, await value("hydrolang:analyze.hydro.analyzeCollectionofEvents", { args: window, data: [[dates, p], [dates, q]] }));
  // A window with no rain is refused by name, where HydroLang's code failed on a null date.
  assert.match((await invoke("hydrolang:analyze.hydro.analyzeCollectionofEvents", { args: { ...window, eventStart: dates[3] }, data: [[dates, p], [dates, q]] })).content[0].text, /no precipitation fell/);
});

test("a stored series where a function takes plain values is refused by name (C)", async () => {
  const h = await store([0.01, 0.02]);
  const darcy = await invoke("hydrolang:analyze.hydro.darcysLaw", { params: { aquiferType: "confined", hydraulicConductivity: 10 }, data: { hydraulicGradients: h, aquiferThickness: [20, 20] } });
  assert.equal(darcy.isError, true);
  assert.match(darcy.content[0].text, /data\.hydraulicGradients is a stored series, and the function takes plain values there/);
  const horton = await invoke("hydrolang:analyze.hydro.InfHorton", { params: { f0: h, fc: 1, k: 2, t: 0.5 } });
  assert.match(horton.content[0].text, /params\.f0 is a stored series/);
});
