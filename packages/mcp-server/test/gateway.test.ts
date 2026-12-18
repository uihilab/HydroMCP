// Milestone 4 exit criterion: any conforming Analyze function is callable via the
// gateway. Offline (in-memory MCP client + Postgres; no network). Also asserts the
// audit numbers and that non-invokable functions are refused.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../src/context.ts";
import { hydroHydro } from "../src/runtime.ts";
import { createServer } from "../src/server.ts";
import { buildHydrolangIndex } from "../src/gateway/hydrolang-index.ts";
import { HYDROLANG_NOTES } from "../src/gateway/hydrolang-notes.ts";
import { KEYWORDS } from "../src/gateway/keywords.ts";
import { parseOutType, mismatch } from "../src/gateway/output-type.ts";
import { CONTAINERS, fieldsRead, functionBody } from "../src/gateway/hydrolang-reads.ts";
import { OWN_FUNCTIONS } from "../src/hydromcp/functions.ts";
import { ADDED_FUNCTIONS } from "../src/hydromcp/added.ts";
import { fieldsReadByCode, scoreAll } from "../scripts/gateway-rubric.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "gw-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "gw-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

const struct = (r: any) => r.structuredContent ?? {};

test("index: audit numbers hold (stats 89 invokable, hydro 55)", async () => {
  const { audit } = await buildHydrolangIndex();
  const stats = audit.find((a) => a.component === "stats")!;
  const hydro = audit.find((a) => a.component === "hydro")!;
  assert.equal(stats.conforming, 89);
  assert.equal(hydro.conforming, 55);
  assert.equal(hydro.nonConforming.length, 0);
  // 64 that conform are not listed: 22 that handle arrays, matrices and units, 31 that
  // another function does the work of, 2 that are one formula with no data, 8 that do
  // arithmetic on water-quality sensor readings, and one that is no published method.
  assert.equal(stats.delisted, 45);
  assert.equal(hydro.delisted, 19);
});

test("list_analysis_functions: finds MK by filter", async () => {
  const r = await client.callTool({ name: "list_analysis_functions", arguments: { filter: "Mann-Kendall" } });
  const s = struct(r);
  assert.ok(s.total >= 1);
  assert.ok(s.functions.some((f: any) => f.id === "hydrolang:analyze.stats.MK"));
});

test("the server's earlier name: hydroagent ids and provider are read as hydromcp's", async () => {
  assert.deepEqual(client.getServerVersion(), { name: "hydromcp", title: "HydroMCP", version: "0.1.0" });
  const d = struct(await client.callTool({ name: "describe_analysis_function", arguments: { id: "hydroagent:frequency.analysis" } }));
  assert.equal(d.descriptor.id, "hydromcp:frequency.analysis");
  const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: "hydroagent:frequency.analysis", inputs: { data: [410, 520, 380, 610, 450, 700, 390, 530, 480, 560] } } });
  assert.ok(!r.isError, r.content?.[0]?.text);
  const listed = struct(await client.callTool({ name: "list_analysis_functions", arguments: { provider: "hydroagent" } }));
  assert.ok(listed.functions.length > 0 && listed.functions.every((f: any) => f.id.startsWith("hydromcp:")));
});

test("list_analysis_functions: the keyword 'trend' finds MK", async () => {
  // "trend" is nowhere in the name MK: its keywords (keywords.ts) reach it.
  const r = await client.callTool({ name: "list_analysis_functions", arguments: { filter: "trend" } });
  const s = struct(r);
  const mk = s.functions.find((f: any) => f.id === "hydrolang:analyze.stats.MK");
  assert.ok(mk, "trend → MK");
  assert.equal(mk.match, "keyword");
  assert.ok(mk.matched.includes("trend"));
  assert.match((r as any).content[0].text, /^Functions for 'trend', best first\.\nMatched by keyword/);
});

test("list_analysis_functions: 'et' is a whole word, not part of 'return period'", async () => {
  const s = struct(await client.callTool({ name: "list_analysis_functions", arguments: { filter: "return period" } }));
  assert.equal(s.functions[0].id, "hydromcp:frequency.analysis");
  assert.ok(!s.functions.some((f: any) => /\.ET/.test(f.id)), s.functions.map((f: any) => f.id).join(", "));
});

test("list_analysis_functions: with no filter, every listed function by group", async () => {
  const r: any = await client.callTool({ name: "list_analysis_functions", arguments: {} });
  const s = struct(r);
  assert.ok(s.total > 40, "not cut at the search limit");
  assert.equal(s.functions.length, s.total);
  assert.ok(s.functions.every((f: any) => f.group && f.group !== "Other"), "every listed function has a group");
  assert.match(r.content[0].text, /\nEvapotranspiration:\n  hydrolang:analyze\.hydro\.ETPenmanMontheith/);
  const g = struct(await client.callTool({ name: "list_analysis_functions", arguments: { group: "infiltration" } }));
  assert.equal(g.total, 5);
});

// A listed function without keywords is found only by guesses; a delisted one with keywords is dead text.
test("keywords.ts: every listed function, and only those, has at least three keywords", async () => {
  const s = struct(await client.callTool({ name: "list_analysis_functions", arguments: {} }));
  const listed = s.functions.map((f: any) => f.id).sort();
  assert.deepEqual(
    Object.keys(KEYWORDS).sort(),
    listed,
    "Every listed function needs a group and keywords: in its own file for a function in src/hydromcp/functions/ (group, keywords), else in src/gateway/keywords.ts."
  );
  const few = Object.entries(KEYWORDS).filter(([, k]) => k.keywords.length < 3).map(([id]) => id);
  assert.deepEqual(few, []);
});

// From the independent review of 2026-10-06: an everyday word one function's keywords happened
// to use ("discharge", "each") put that function first as a keyword match.
test("list_analysis_functions: an everyday word is no keyword match", async () => {
  const kinds = async (filter: string) =>
    Object.fromEntries(struct(await client.callTool({ name: "list_analysis_functions", arguments: { filter } })).functions.map((f: any) => [f.id.split(".").pop(), f.match]));
  assert.notEqual((await kinds("peak discharge")).stageDischarge, "keyword");
  assert.notEqual((await kinds("minimum flow each year")).frequency, "keyword");
  assert.equal((await kinds("partial duration series")).partialAutoCorrelation, undefined);
});

test("list_analysis_functions: word forms meet (fitted, modelled, summarise, Q 90)", async () => {
  const first = async (filter: string) => struct(await client.callTool({ name: "list_analysis_functions", arguments: { filter } })).functions[0]?.id;
  assert.equal(await first("summarise"), "hydrolang:analyze.stats.basicstats");
  assert.equal(await first("normalise"), "hydrolang:analyze.stats.standardize");
  assert.equal(await first("modelled versus observed flows"), "hydrolang:analyze.stats.efficiencies");
  assert.equal(await first("distribution fitting"), "hydromcp:frequency.analysis");
  assert.equal(await first("Q 90"), "hydrolang:analyze.stats.quantile");
  assert.equal(await first("evapotranspiration"), "hydrolang:analyze.hydro.ETPenmanMontheith", "ties go in keywords.ts order");
});

test("list_analysis_functions: a name finds its function alone; a group named brings the group", async () => {
  const mk = struct(await client.callTool({ name: "list_analysis_functions", arguments: { filter: "stats.MK" } }));
  assert.deepEqual(mk.functions.map((f: any) => f.id), ["hydrolang:analyze.stats.MK"]);
  const r: any = await client.callTool({ name: "list_analysis_functions", arguments: { filter: "tests" } });
  const tests = struct(r).functions.filter((f: any) => f.match === "group");
  // The ten that come with HydroMCP, and any added as a file to the group.
  const inGroup = 10 + ADDED_FUNCTIONS.filter((fn) => fn.group === "Statistical tests").length;
  assert.equal(tests.length, inGroup);
  assert.match(r.content[0].text, new RegExp(`The rest of the group 'Statistical tests' \\(${inGroup}\\):`));
  const g = struct(await client.callTool({ name: "list_analysis_functions", arguments: { group: "tests" } }));
  assert.equal(g.total, inGroup, "a group by a word of its name");
});

test("list_analysis_functions: guesses left out are counted; an unknown provider is refused; a blank filter lists all", async () => {
  const r: any = await client.callTool({ name: "list_analysis_functions", arguments: { filter: "cumulative rainfall" } });
  const s = struct(r);
  assert.ok(s.total > s.shown, `${s.total} > ${s.shown}`);
  assert.match(r.content[0].text, /…and \d+ more possible/);
  const bad: any = await client.callTool({ name: "list_analysis_functions", arguments: { provider: "nosuch" } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /hydrolang, hydromcp/);
  const blank = struct(await client.callTool({ name: "list_analysis_functions", arguments: { filter: "  " } }));
  assert.ok(blank.total > 40);
});

test("list_analysis_functions: summaries are cut at a word, with an ellipsis", async () => {
  const r: any = await client.callTool({ name: "list_analysis_functions", arguments: {} });
  const cutLines = r.content[0].text.split("\n").filter((l: string) => l.endsWith("…"));
  assert.ok(cutLines.length > 0);
  for (const l of cutLines) assert.match(l, /[^\s,;:.(—-]…$/, l);
});

test("list_analysis_functions: typo-tolerant ('mann kendal', 'gumbell')", async () => {
  for (const filter of ["mann kendal", "Gumbell"]) {
    const s = struct(await client.callTool({ name: "list_analysis_functions", arguments: { filter } }));
    assert.ok(s.total >= 1, `'${filter}' should still match despite the typo`);
  }
});

test("list_analysis_functions: unrelated noise returns nothing", async () => {
  const s = struct(await client.callTool({ name: "list_analysis_functions", arguments: { filter: "quarterly earnings" } }));
  assert.equal(s.total, 0);
});

// Nothing listed calibrates a pH sensor. Until 2026-10-06 the fuzzy search returned eight
// functions for it, hydro.InfPhilip first.
test("list_analysis_functions: a query for something that is not there returns nothing", async () => {
  const s = struct(await client.callTool({ name: "list_analysis_functions", arguments: { filter: "pH calibration" } }));
  assert.equal(s.total, 0);
});

test("describe_analysis_function: returns roles for MK", async () => {
  const r = await client.callTool({
    name: "describe_analysis_function",
    arguments: { id: "hydrolang:analyze.stats.MK" },
  });
  const d = struct(r).descriptor;
  assert.equal(d.invokable, true);
  const data = d.inputs.find((i: any) => i.name === "data");
  assert.equal(data.role, "data");
});

test("EXIT CRITERION: invoke a conforming Analyze fn via gateway (stats.MK)", async () => {
  // Injected upward trend → MK should report an increasing, significant trend.
  const trend = Array.from({ length: 20 }, (_, i) => 100 + i * 5 + (i % 2));
  const r = await client.callTool({
    name: "invoke_analysis_function",
    arguments: { id: "hydrolang:analyze.stats.MK", inputs: { params: { alpha: 0.05 }, data: trend } },
  });
  const s = struct(r);
  const result = s.kind === "inline" ? s.value : await ctx.store.get(s.descriptor.handle);
  assert.equal(result.trend, "increasing");
  assert.equal(result.significant, true);
  assert.ok(result.S > 0 && result.p < 0.05);
});

test("invoke_analysis_function: resolves a data-role handle", async () => {
  const session = await ctx.store.createSession();
  ctx.setCurrent(session);
  const peaks = [120, 180, 150, 300, 220, 260, 190, 210, 175, 240];
  const put = await ctx.store.put(session, peaks, { kind: "table", forceHandle: true });
  const handle = put.kind === "handle" ? put.descriptor.handle : "";

  const r = await client.callTool({
    name: "invoke_analysis_function",
    arguments: { id: "hydrolang:analyze.stats.mean", inputs: { data: handle }, session },
  });
  const s = struct(r);
  const mean = s.kind === "inline" ? s.value : await ctx.store.get(s.descriptor.handle);
  const expected = peaks.reduce((a, b) => a + b, 0) / peaks.length;
  assert.ok(Math.abs(Number(mean) - expected) < 1e-9);
});

// The descriptions are checked against the code they describe: a field the code
// reads and the description leaves out is one a caller cannot know to send, and a field the
// description names that the code never reads is a typo or a stale note.
test("descriptions: every function has notes, and they name the fields its code reads", async () => {
  const { descriptors } = await buildHydrolangIndex();
  const invokable = descriptors.filter((d) => d.invokable);
  const keys = invokable.map((d) => d.id.replace("hydrolang:analyze.", ""));
  assert.equal(invokable.length, 144);
  assert.deepEqual(Object.keys(HYDROLANG_NOTES).filter((k) => !keys.includes(k)), [], "notes for a function that is not there");
  assert.deepEqual(keys.filter((k) => !HYDROLANG_NOTES[k]), [], "functions with no notes");

  const scores = await scoreAll();
  const lacking = scores.flatMap((s) => s.fields.filter((f) => !f.named || !f.typed || !f.need).map((f) => `${s.id} ${f.container}.${f.field}`));
  assert.deepEqual(lacking, [], "fields the code reads that are not named, typed and said to be required or not");
  assert.deepEqual(scores.filter((s) => !s.output).map((s) => s.id), [], "functions whose output is not described");

  const read = await fieldsReadByCode();
  const stale: string[] = [];
  for (const [key, n] of Object.entries(HYDROLANG_NOTES)) {
    for (const c of CONTAINERS) {
      const given = n[c];
      if (Array.isArray(given)) for (const f of given) if (!read.get(`hydrolang:analyze.${key}`)![c].includes(f.name)) stale.push(`${key} ${c}.${f.name}`);
    }
  }
  assert.deepEqual(stale, [], "fields in the notes that the code does not read");
});

test("descriptions: every example in the notes runs", async () => {
  for (const [key, n] of Object.entries(HYDROLANG_NOTES)) {
    if (!n.example) continue;
    const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: `hydrolang:analyze.${key}`, inputs: n.example } });
    assert.ok(!r.isError, `${key}: ${r.content?.[0]?.text}`);
  }
});

// The rubric's "output as received": what a caller gets once the result has passed
// through JSON and the tool is what `describe` says it gets.
test("outputs: every listed function has a runnable example, and what it returns is its declared type", async () => {
  const listed: any = await client.callTool({ name: "list_analysis_functions", arguments: {} });
  const wrong: string[] = [];
  for (const { id } of struct(listed).functions as { id: string }[]) {
    const own = id.startsWith("hydromcp:");
    const notes = own ? undefined : HYDROLANG_NOTES[id.replace("hydrolang:analyze.", "")];
    const example = own ? OWN_FUNCTIONS.find((f) => `hydromcp:${f.name}` === id)?.example : notes?.example;
    if (!example) {
      wrong.push(`${id}: no example of inputs`);
      continue;
    }
    if (ADDED_FUNCTIONS.some((fn) => `hydromcp:${fn.name}` === id)) continue;
    const d: any = struct(await client.callTool({ name: "describe_analysis_function", arguments: { id } })).descriptor;
    // A function the geo service runs has no service to run it here. Its example is run against
    // a stand-in for the service (test/noahmp.test.ts) and against the model itself
    // (geo-specs/noahmp.ts); its declared type is still read below.
    if (d.runtime === "remote") {
      try {
        parseOutType(d.output.kind);
      } catch (e) {
        wrong.push(`${id}: ${(e as Error).message}`);
      }
      continue;
    }
    let type;
    try {
      type = parseOutType(d.output.kind);
    } catch (e) {
      wrong.push(`${id}: ${(e as Error).message}`);
      continue;
    }
    const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs: example } });
    if (r.isError) {
      wrong.push(`${id}: ${r.content[0].text}`);
      continue;
    }
    // The in-memory transport passes objects as they are; a client gets them through JSON.
    const sc = JSON.parse(JSON.stringify(r.structuredContent));
    const why = mismatch(type, sc.kind === "handle" ? { stored: true } : { stored: false, value: sc.value });
    if (why) wrong.push(`${id}: declared ${d.output.kind}; ${why}`);
    if (notes?.outputUnits && sc.kind === "inline" && sc.units === undefined) wrong.push(`${id}: declares output units, and the reply has none`);
  }
  assert.deepEqual(wrong, []);
});

// The rubric's failure behaviour: each listed function's example, broken one way at
// a time, gives an error that names what is wrong, never a value and never a JavaScript crash.
test("failures: a missing or wrong input gives an error naming it, never a value", async () => {
  const listed: any = await client.callTool({ name: "list_analysis_functions", arguments: {} });
  const wrong: string[] = [];
  const crash = /Cannot read|is not a function|is not iterable|is not defined/;
  for (const { id } of struct(listed).functions as { id: string }[]) {
    const own = id.startsWith("hydromcp:");
    const example: any = own ? OWN_FUNCTIONS.find((f) => `hydromcp:${f.name}` === id)?.example : HYDROLANG_NOTES[id.replace("hydrolang:analyze.", "")]?.example;
    const d: any = struct(await client.callTool({ name: "describe_analysis_function", arguments: { id } })).descriptor;
    const cases: { name: string; inputs: any }[] = [];
    for (const input of d.inputs) {
      const given = example?.[input.name];
      if (input.name === "data" && input.required && !input.fields && given !== undefined) {
        const { data: _, ...rest } = example;
        cases.push({ name: "data", inputs: rest });
      }
      for (const f of input.fields ?? []) {
        if (!given || typeof given !== "object" || !(f.name in given)) continue;
        if (f.required && !f.requiredWhen) {
          const x = structuredClone(example);
          delete x[input.name][f.name];
          cases.push({ name: f.name, inputs: x });
        }
        if (/^(number|Array<number>|number\|Array<number>)$/.test(f.type)) {
          const x = structuredClone(example);
          x[input.name][f.name] = "abc";
          cases.push({ name: f.name, inputs: x });
        }
      }
    }
    for (const c of cases) {
      const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs: c.inputs } });
      const text: string = r.content[0].text;
      if (!r.isError) wrong.push(`${id} without a good ${c.name}: returned ${JSON.stringify(r.structuredContent.value)?.slice(0, 60)}`);
      else if (!text.toLowerCase().includes(c.name.toLowerCase())) wrong.push(`${id} without a good ${c.name}: the error does not name it: ${text.slice(0, 160)}`);
      else if (crash.test(text) && !/stopped on an input it could not use/.test(text)) wrong.push(`${id}: a raw JavaScript error: ${text.slice(0, 160)}`);
    }
  }
  assert.deepEqual(wrong, []);
});

// The rubric's consistency within a family: one name and one place for one idea
// across routing, evapotranspiration, infiltration and the runoff functions. The old names are
// still read, quietly.
test("families: one name and one place for one idea, and the old names still work", async () => {
  const fields = async (fn: string): Promise<Set<string>> => {
    const d: any = struct(await client.callTool({ name: "describe_analysis_function", arguments: { id: `hydrolang:analyze.hydro.${fn}` } })).descriptor;
    return new Set(d.inputs.flatMap((i: any) => (i.fields ?? []).map((f: any) => `${i.name}.${f.name}`)));
  };
  const has = async (fn: string, ...names: string[]) => {
    const f = await fields(fn);
    for (const n of names) assert.ok(f.has(n), `${fn} names ${n}: ${[...f].join(", ")}`);
  };
  // Routing: the time step is params.dt, the first outflow params.initialOutflow.
  await has("muskingumCunge", "params.dt", "params.initialOutflow");
  await has("kinematicWaveRouting", "params.dt", "params.initialOutflow");
  // Evapotranspiration: the weather is in data.
  for (const fn of ["ETPenmanMontheith", "ETHargreaves", "ETThornthwaite", "ETBlaneyCriddle", "ETPriestelyTaylor"]) await has(fn, "data.temperature");
  await has("ETPenmanMontheith", "data.netRadiation", "params.psychrometricConstant");
  await has("ETPriestelyTaylor", "data.netRadiation");
  // Infiltration: saturated conductivity is Ks, and each model takes one time or a list.
  for (const fn of ["InfGreenAmpt", "InfPhilip", "InfSmithParlange"]) await has(fn, "params.Ks");
  for (const fn of ["InfGreenAmpt", "InfHorton", "InfPhilip", "InfSmithParlange", "InfKostiakov"]) await has(fn, "params.t");
  // Runoff and unit hydrographs: the method is params.type, the unit system params.units, the
  // step params.timestep, the baseflow params.baseflow.
  for (const fn of ["syntheticalc", "unithydrocons", "floodhydro"]) await has(fn, "params.type", "params.units");
  for (const fn of ["floodhydro", "dimunithydro", "rainfallIntensityDurationFrequency", "hyetogen"]) await has(fn, "params.timestep");
  for (const fn of ["floodhydro", "unithydrocons", "bucketmodel"]) await has(fn, "params.baseflow");

  const value = async (fn: string, inputs: unknown) => {
    const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: `hydrolang:analyze.hydro.${fn}`, inputs } });
    assert.ok(!r.isError, `${fn}: ${r.content[0].text}`);
    return r.structuredContent.value;
  };
  // The old names give what the new ones give.
  const inflow = { inflow: [10, 20, 50, 60, 55, 45] };
  assert.deepEqual(await value("muskingumCunge", { params: { K: 2.3, X: 0.15, Dt: 1 }, data: { ...inflow, initialOutflow: 12 } }), await value("muskingumCunge", { params: { K: 2.3, X: 0.15, dt: 1, initialOutflow: 12 }, data: inflow }));
  assert.equal(await value("InfPhilip", { params: { K: 0.4, S: 5, t: 0.5 } }), await value("InfPhilip", { params: { Ks: 0.4, S: 5, t: 0.5 } }));
  assert.equal(await value("ETPriestelyTaylor", { params: { netRadiation: 15, temperature: 25 } }), await value("ETPriestelyTaylor", { data: { netRadiation: 15, temperature: 25 } }));
  assert.deepEqual(await value("syntheticalc", { params: { type: "SCS", unit: "si" }, args: { l: 5000, slope: 2, cn: 75 } }), await value("syntheticalc", { params: { type: "SCS", units: "si" }, args: { l: 5000, slope: 2, cn: 75 } }));
  // A list of times gives a rate for each: Horton at t = 0 is f0.
  const horton = await value("InfHorton", { params: { f0: 5, fc: 1, k: 2, t: [0, 0.5] } });
  assert.equal(horton[0], 5);
  assert.equal(horton[1], await value("InfHorton", { params: { f0: 5, fc: 1, k: 2, t: 0.5 } }));
  const kostiakov = await value("InfKostiakov", { params: { K: 2, C: 0.3, t: [1, 3] } });
  assert.equal(kostiakov[0], 2, "Kostiakov's K is the rate at t = 1");
  // Priestley-Taylor takes lists, as Penman-Monteith does.
  const pt = await value("ETPriestelyTaylor", { data: { netRadiation: [15, 15], temperature: 25 } });
  assert.deepEqual(pt, [await value("ETPriestelyTaylor", { data: { netRadiation: 15, temperature: 25 } }), pt[0]]);
});

test("outputs: a formula that fixes its units says them in the reply, per field where it has fields", async () => {
  const call = async (id: string, inputs: unknown) => struct(await client.callTool({ name: "invoke_analysis_function", arguments: { id: `hydrolang:analyze.${id}`, inputs } }));
  assert.equal((await call("hydro.ETPriestelyTaylor", { params: { netRadiation: 15, temperature: 25 } })).units, "mm/day");
  const scs = await call("hydro.syntheticalc", { params: { type: "SCS", unit: "m" }, args: { l: 5000, slope: 2, cn: 75 } });
  assert.deepEqual(scs.units, { TimeConc: "h", TimePeak: "h", LagTime: "h", MaxRetention: "mm" });
  assert.equal((await call("hydro.InfHorton", { params: { f0: 5, fc: 1, k: 2, t: 0.5 } })).units, undefined, "in the caller's units: none said");
  const d: any = await client.callTool({ name: "describe_analysis_function", arguments: { id: "hydrolang:analyze.hydro.ETThornthwaite" } });
  assert.match(d.content[0].text, /output: number\[\] \| \[time, value\]\[\] \| stored series; units: mm\/month\. /);
});

test("describe and list say what a caller needs: fields, limits, and a flag on what does not work", async () => {
  const text = (r: any): string => r.content[0].text;
  const quantile = text(await client.callTool({ name: "describe_analysis_function", arguments: { id: "hydrolang:analyze.stats.quantile" } }));
  assert.match(quantile, /q \(number\|Array<number>, required\)/);
  assert.match(quantile, /\[time, value\] pairs, or the handle of a stored series/);
  const spi = text(await client.callTool({ name: "describe_analysis_function", arguments: { id: "hydrolang:analyze.hydro.spiCompute" } }));
  assert.match(spi, /scale \(number, default 12\)/);
  assert.match(spi, /limits: Without `period` a wet season scores high/);
  // A function of HydroLang's that is wrong and not replaced says so on the first line of its
  // description. Since 2026-10-05 none of those is listed: what is left of them is delisted.
  const julian = text(await client.callTool({ name: "describe_analysis_function", arguments: { id: "hydrolang:analyze.hydro.getJulianDay" } }));
  assert.match(julian, /^.*\n\[known fault\] /);
  const solver = text(await client.callTool({ name: "describe_analysis_function", arguments: { id: "hydrolang:analyze.hydro.equationsystemsolver" } }));
  assert.match(solver, /^.*\n\[does not work\] /);
  const listed = text(await client.callTool({ name: "list_analysis_functions", arguments: { filter: "SPI" } }));
  assert.match(listed, /spiCompute — Standardized Precipitation Index/);
  const all = text(await client.callTool({ name: "list_analysis_functions", arguments: { limit: 200 } }));
  assert.doesNotMatch(all, /\[known fault\]|\[does not work\]/);
});

// HydroLang's Penman-Monteith fails on an undefined name. The gateway calls our own code in its
// place (src/hydrolang-fixes), so the function is described with no warning and says whose
// code runs. The vendored source is not edited, and nothing but the gateway is rerouted.
test("a function HydroLang gets wrong is computed by our code, and its description says so", async () => {
  const id = "hydrolang:analyze.hydro.ETPenmanMontheith";
  const described: any = await client.callTool({ name: "describe_analysis_function", arguments: { id } });
  const text: string = described.content[0].text;
  assert.ok(!/does not work|known fault/.test(text), text);
  assert.match(text, /computed by this server's own code, in place of HydroLang's function/);
  assert.match(text, /netRadiation \(number\|Array<number>, required, MJ\/m²\/day\)/);
  assert.equal(struct(described).descriptor.replaced, true);

  // Still broken where it was not rerouted: the class itself is HydroLang's.
  const hydro: any = await hydroHydro();
  const inputs = { netRadiation: [13.28], temperature: [16.9], windSpeed: [2.078], saturationVaporPressure: [1.997], actualVaporPressure: [1.409], airPressure: [100.1], psychrometricConstant: [0.0666] };
  assert.throws(() => hydro.ETPenmanMontheith({ params: inputs }), /lambda is not defined/);
  const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs: { params: inputs } } });
  assert.ok(!r.isError, r.content?.[0]?.text);
  assert.ok(Math.abs(struct(r).value[0] - 3.88) < 0.02, `ET0 ${struct(r).value[0]}`);
});

// Array, matrix and unit handling is not an analysis, so list leaves those functions out. A
// caller who names one can still read its description and call it.
test("a delisted function is not listed, and is still described and called by id", async () => {
  const listed: any = await client.callTool({ name: "list_analysis_functions", arguments: { limit: 500 } });
  const ids: string[] = struct(listed).functions.map((f: any) => f.id);
  // 80 of HydroLang's 144, and every one of this server's own.
  assert.equal(ids.length, 80 + OWN_FUNCTIONS.length);
  assert.equal(ids.filter((id) => id.startsWith("hydrolang:")).length, 80);
  const found: any = await client.callTool({ name: "list_analysis_functions", arguments: { filter: "transposeMatrix" } });
  assert.ok(!struct(found).functions.some((f: any) => f.id.endsWith("transposeMatrix")), "a search still finds it");
  for (const gone of ["stats.transposeMatrix", "stats.unique", "hydro.convertTemperature"]) assert.ok(!ids.includes(`hydrolang:analyze.${gone}`), `${gone} is still listed`);

  const id = "hydrolang:analyze.stats.transposeMatrix";
  const described: any = await client.callTool({ name: "describe_analysis_function", arguments: { id } });
  assert.ok(!described.isError, described.content?.[0]?.text);
  assert.match(described.content[0].text, /not listed by list_analysis_functions: array, matrix and unit handling/);
  const called: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs: { data: [[1, 2], [3, 4]] } } });
  assert.ok(!called.isError, called.content?.[0]?.text);
  assert.deepEqual(struct(called).value, [[1, 3], [2, 4]]);
  const unique: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: "hydrolang:analyze.stats.unique", inputs: { data: [1, 1, 2] } } });
  assert.deepEqual(struct(unique).value, [1, 2]);
});

// ---- what the gateway does with stored series ----

async function storeDaily(values: (number | null)[], units = "m3/s", standard_name = "discharge"): Promise<{ handle: string; session: string }> {
  const session = await ctx.store.createSession();
  const series = values.map((v, i) => [`2024-06-${String(i + 1).padStart(2, "0")}`, v]);
  const put = await ctx.store.put(session, series, {
    kind: "timeseries", units, standard_name,
    temporal: { start: series[0][0] as string, end: series[series.length - 1][0] as string, step: "P1D" }, forceHandle: true,
  });
  return { handle: put.kind === "handle" ? put.descriptor.handle : "", session };
}

// A stored series is [time, value] pairs. HydroLang's mean of pairs is NaN, and its sum a
// joined string; named by handle, the series is handed over as its values.
test("a function that takes plain numbers is given the values of a stored series", async () => {
  const { handle, session } = await storeDaily([10, 20, null, 30]);
  const invoke = async (fn: string, inputs: Record<string, unknown>): Promise<any> => {
    const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: `hydrolang:analyze.${fn}`, inputs, session } });
    assert.ok(!r.isError, r.content?.[0]?.text);
    return struct(r).value;
  };
  assert.equal(await invoke("stats.mean", { data: handle }), 20);
  assert.equal(await invoke("stats.sum", { data: handle }), 60);
  assert.equal((await invoke("stats.MK", { data: handle })).trend, "increasing");
  // A function that reads pairs itself is given them as they are.
  assert.equal(await invoke("stats.median", { data: handle }), 20);
});

test("a handle one level inside an input is read, and the result is stored as what it is", async () => {
  const { handle: rain, session } = await storeDaily([20, 0, 10, 0], "mm", "precipitation_amount");
  // The rainfall is a field of `data`; the runoff keeps its times and says what it derives from.
  const r: any = await client.callTool({
    name: "invoke_analysis_function",
    arguments: { id: "hydrolang:analyze.hydro.bucketmodel", inputs: { args: { grassland: 1 }, data: { rainfall: rain } }, session },
  });
  assert.ok(!r.isError, r.content?.[0]?.text);
  const d = struct(r).descriptor;
  assert.deepEqual([d.kind, d.units, d.standard_name, d.derived_from], ["timeseries", "mm", "runoff", [rain]]);
  assert.match(r.content[0].text, /Water balance/);
  assert.ok(struct(r).balance.rain === 30);

  // The log says what was asked for, with the handle as written and not the data behind it.
  const lineage: any = await client.callTool({ name: "get_lineage", arguments: { session } });
  const last = struct(lineage).invocations.at(-1);
  assert.equal(last.tool, "invoke_analysis_function");
  assert.deepEqual(last.params, { id: "hydrolang:analyze.hydro.bucketmodel", args: { grassland: 1 } });
  assert.deepEqual([last.input_handles, last.output_handles], [[rain], [d.handle]]);
});

// Functions HydroLang has no counterpart for are this server's own, under their own prefix,
// and are found, described and called the same way.
test("this server's own functions are listed, described and called like HydroLang's", async () => {
  const found: any = await client.callTool({ name: "list_analysis_functions", arguments: { filter: "flood frequency" } });
  assert.ok(struct(found).functions.some((f: any) => f.id === "hydromcp:frequency.analysis"), found.content[0].text);
  const own: any = await client.callTool({ name: "list_analysis_functions", arguments: { provider: "hydromcp" } });
  const ownIds: string[] = struct(own).functions.map((f: any) => f.id);
  // A function added as a file in src/hydromcp/functions/ is listed among these, by its group.
  const added = new Set(ADDED_FUNCTIONS.map((fn) => `hydromcp:${fn.name}`));
  assert.deepEqual(ownIds.filter((id) => added.has(id)).sort(), [...added].sort());
  assert.deepEqual(ownIds.filter((id) => !added.has(id)), [
    "hydromcp:series.resample",
    "hydromcp:series.join",
    "hydromcp:nn.train",
    "hydromcp:nn.predict",
    "hydromcp:frequency.analysis",
    "hydromcp:series.annualExtrema",
    "hydromcp:distribution.evaluate",
    "hydromcp:distribution.sample",
    "hydromcp:model.noahmp",
    "hydromcp:model.noaaLstm",
  ]);

  const described: any = await client.callTool({ name: "describe_analysis_function", arguments: { id: "hydromcp:series.annualExtrema" } });
  assert.match(described.content[0].text, /waterYear \(boolean, default false\)/);
  assert.match(described.content[0].text, /example:\n    inputs: /);

  // Every field a function's code reads is in its description, and every example runs.
  for (const fn of OWN_FUNCTIONS) {
    // A function the geo service runs reads its fields in a file of its own and has no service
    // here to run its example: test/noahmp.test.ts holds both checks for it. One added as a file is
    // checked in test/added-functions.test.ts, which names its file.
    if (fn.remote || ADDED_FUNCTIONS.includes(fn)) continue;
    const read = fieldsRead("", functionBody(fn.run.toString()));
    for (const c of CONTAINERS) {
      const named = (fn.inputs.find((i) => i.name === c)?.fields ?? []).map((f) => f.name).sort();
      if (c !== "data") assert.deepEqual([...read[c]].sort(), named, `${fn.name} ${c}`);
    }
    const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: `hydromcp:${fn.name}`, inputs: fn.example } });
    assert.ok(!r.isError, `${fn.name}: ${r.content?.[0]?.text}`);
  }
});

test("invoke_analysis_function: refuses a non-invokable (positional) fn", async () => {
  const r: any = await client.callTool({
    name: "invoke_analysis_function",
    arguments: { id: "hydrolang:analyze.stats.dotProduct", inputs: { data: [1, 2, 3] } },
  });
  assert.equal(r.isError, true);
});
