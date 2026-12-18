// The analysis functions that were curated tools until 2026-10-05 (frequency analysis, model
// scoring, cleaning, annual extremes), against reference answers: each
// expected/*.json says where its answer came from (A: a textbook or official guide, B: a
// trusted program, run by generate/). They run through invoke_analysis_function on an
// in-memory MCP client, as a model would call them. Postgres only; no network, no R.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext } from "../../src/context.ts";
import { createServer } from "../../src/server.ts";
import { pearson3K } from "../../src/lib/frequency.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const load = (rel: string): any => JSON.parse(readFileSync(join(here, rel), "utf8"));

let ctx: ServerContext;
let client: Client;
let blobRoot: string;
let session: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "mcp-ref-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "reference", version: "0.0.0" });
  await Promise.all([client.connect(clientT), server.connect(serverT)]);
  session = await ctx.store.createSession();
  ctx.setCurrent(session);
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

const FREQUENCY = "hydromcp:frequency.analysis";
const EXTREMA = "hydromcp:series.annualExtrema";
const SCORES = "hydrolang:analyze.stats.efficiencies";
const FILL = "hydrolang:analyze.stats.gapremoval";
const OUTLIERS = "hydrolang:analyze.stats.interoutliers";

/** A gateway function's result: the value, read back from the store when it was not sent inline. */
async function invoke(id: string, inputs: Record<string, unknown>): Promise<any> {
  const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs, session } });
  assert.ok(!r.isError, `${id} failed: ${r.content?.[0]?.text}`);
  return valuesOf(r.structuredContent ?? {});
}

/** A tool's number matches the reference within the tool's own rounding (`decimals`) plus a
 *  relative margin for floating-point differences between implementations. */
function near(got: number, expected: number, decimals: number, what: string, rel = 1e-6): string | null {
  const allowed = 0.5 * 10 ** -decimals * 1.0001 + rel * Math.abs(expected);
  return Math.abs(got - expected) <= allowed ? null : `${what}: got ${got}, expected ${expected} (±${allowed.toPrecision(3)})`;
}

async function storeSeries(series: [string, number | null][], units: string, standard_name: string): Promise<string> {
  const put = await ctx.store.put(session, series, {
    kind: "timeseries",
    units,
    standard_name,
    temporal: { start: series[0][0], end: series[series.length - 1][0], step: "P1D" },
    forceHandle: true,
  });
  assert.equal(put.kind, "handle");
  return put.kind === "handle" ? put.descriptor.handle : "";
}

async function valuesOf(s: any): Promise<unknown> {
  return s.value ?? (await ctx.store.get(s.descriptor.handle));
}

// ---------------------------------------------------------------- frequency.analysis

const RETURN_PERIODS = [2, 5, 10, 25, 50, 100, 200, 500];
// R's parameter names where the tool's differ.
const PARAM_NAME: Record<string, Record<string, string>> = { lognormal: { meanlog: "mean_ln", sdlog: "sd_ln" } };

for (const file of ["frequency-iowa-river-r.json", "frequency-fishkill-creek-r.json"]) {
  const ref = load(`expected/${file}`);
  const peaks: number[] = load(ref.input).peaks.map((p: [number, number]) => p[1]);
  for (const [dist, want] of Object.entries<any>(ref.distributions)) {
    test(`frequency.analysis ${dist} on ${ref.input}: matches ${ref.reference.source.split(" (")[0]}`, async () => {
      const s = await invoke(FREQUENCY, { params: { distribution: dist, returnPeriods: RETURN_PERIODS }, data: peaks });
      const problems: string[] = [];
      for (const [name, value] of Object.entries<number>(want.params)) {
        const key = PARAM_NAME[dist]?.[name] ?? name;
        if (!(key in s.fit)) problems.push(`fit has no ${key}`);
        else problems.push(near(s.fit[key], value, 4, `${key}`) ?? "");
      }
      for (const row of s.quantiles) {
        problems.push(near(row.estimate, want.quantiles[`T${row.returnPeriod}`], 3, `T${row.returnPeriod}`) ?? "");
      }
      assert.deepEqual(problems.filter(Boolean), []);
    });
  }
}

{
  const ref = load("expected/frequency-fishkill-creek-17b.json");
  const peaks: number[] = load(ref.input).peaks.map((p: [number, number]) => p[1]);

  test("frequency.analysis logpearson3: Bulletin 17B Example 1 log moments and station skew", async () => {
    const s = await invoke(FREQUENCY, { params: { distribution: "logpearson3", returnPeriods: [2] }, data: peaks });
    for (const [key, p] of Object.entries<any>(ref.params)) {
      assert.ok(Math.abs(s.fit[key] - p.value) <= p.tolerance, `${key}: got ${s.fit[key]}, bulletin ${p.value} (${p.basis})`);
    }
  });

  test("Pearson III frequency factors at skew 0.7 match Bulletin 17B Table 12-3", () => {
    const f = ref.frequencyFactors;
    for (const [P, K] of Object.entries<number>(f.byExceedanceProbability)) {
      const got = pearson3K(1 - Number(P), f.skew);
      assert.ok(Math.abs(got - K) <= f.tolerance, `P=${P}: K got ${got.toFixed(5)}, bulletin ${K}`);
    }
  });

  test("frequency.analysis logpearson3 (station skew) lies within Bulletin 17B's confidence limits", async () => {
    const ranges = ref.quantileRanges;
    const periods = Object.keys(ranges).filter((k) => k.startsWith("T")).map((k) => Number(k.slice(1)));
    const s = await invoke(FREQUENCY, { params: { distribution: "logpearson3", returnPeriods: periods }, data: peaks });
    for (const row of s.quantiles) {
      const [lo, hi] = ranges[`T${row.returnPeriod}`];
      assert.ok(row.estimate >= lo && row.estimate <= hi, `T${row.returnPeriod}: ${row.estimate} outside [${lo}, ${hi}] (${ranges.basis})`);
    }
  });
}

// ---------------------------------------------------------------- stats.efficiencies

{
  const ref = load("expected/goodness-of-fit-iowa-river-r.json");
  const data = load(ref.input);
  const observed = data.observed.map((p: [string, number]) => p[1]);
  const modeled = data.simulated.map((p: [string, number]) => p[1]);
  test(`stats.efficiencies on ${ref.input}: matches ${ref.reference.source}`, async () => {
    const scores = await invoke(SCORES, { data: [observed, modeled] });
    const problems = Object.entries<number>(ref.scores).map(([k, v]) =>
      !(k in scores) ? `scores has no ${k}` : near(scores[k], v, 4, k) ?? ""
    );
    assert.deepEqual(problems.filter(Boolean), []);
    // One score alone is the same number, unrounded.
    assert.equal(near(await invoke(SCORES, { params: { type: "NSE" }, data: [observed, modeled] }), ref.scores.NSE, 9, "NSE alone"), null);
  });

  // Two stored series are joined on their times. Scored by position, a series that starts a day
  // late lines every value up with the wrong day.
  test("stats.efficiencies joins two stored series on their times", async () => {
    const days = data.observed.slice(0, 60) as [string, number][];
    const obs = await storeSeries(days, "ft3/s", "discharge");
    const late = await storeSeries(days.slice(1), "ft3/s", "discharge");
    const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: SCORES, inputs: { data: [obs, late] }, session } });
    assert.ok(!r.isError, r.content?.[0]?.text);
    assert.equal(r.structuredContent.value.NSE, 1);
    assert.equal(r.structuredContent.value.n, 59);
    assert.match(r.content[0].text, /Matched 59 timestamps; dropped 1 observed and 0 modeled/);
    // The same quantity in two known units is converted, and the reply says so.
    const metric = await storeSeries(days.map(([t, v]) => [t, v * 0.028316846592]), "m3/s", "discharge");
    const converted: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: SCORES, inputs: { data: [obs, metric] }, session } });
    assert.ok(Math.abs(converted.structuredContent.value.NSE - 1) < 1e-6, JSON.stringify(converted.structuredContent.value));
    assert.match(converted.content[0].text, /Converted modeled from m3\/s to ft3\/s/);
    // A discharge is not scored against a stage.
    const stage = await storeSeries(days.map(([t, v]) => [t, v / 1000]), "m", "stage");
    const refused: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: SCORES, inputs: { data: [obs, stage] }, session } });
    assert.ok(refused.isError && /different quantities/.test(refused.content[0].text), refused.content[0].text);
    // The two named, {observed, modeled}, are read as the pair, the stored ones' units with them.
    const named: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: SCORES, inputs: { data: { observed: obs, modeled: metric } }, session } });
    assert.ok(!named.isError, named.content?.[0]?.text);
    assert.ok(Math.abs(named.structuredContent.value.NSE - 1) < 1e-6);
    assert.match(named.content[0].text, /Converted modeled from m3\/s to ft3\/s/);
    const simulated: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: SCORES, inputs: { data: { obs: [1, 2, 3, 4], sim: [1.1, 1.9, 3.2, 3.8] } }, session } });
    assert.ok(!simulated.isError, simulated.content?.[0]?.text);
    assert.equal(simulated.structuredContent.value.n, 4);
  });
}

// ---------------------------------------------------------------- stats.gapremoval, stats.interoutliers

{
  const ref = load("expected/clean-timeseries-cases.json");
  for (const c of ref.cases) {
    test(`stats.gapremoval ${c.id}: ${c.desc}`, async () => {
      const handle = await storeSeries(c.series, c.units, c.standard_name);
      const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: FILL, inputs: { args: c.args, data: handle }, session } });
      assert.ok(!r.isError, r.content?.[0]?.text);
      const got = (await valuesOf(r.structuredContent)) as [string, number][];
      assert.deepEqual(got.map((p) => [p[0], p[1]]), c.expected);
      // The filled series is a stored series in its own right: same quantity, units and time axis.
      const d = r.structuredContent.descriptor;
      assert.deepEqual([d.kind, d.units, d.standard_name, d.temporal.step], ["timeseries", c.units, c.standard_name, "P1D"]);
      assert.deepEqual(d.derived_from, [handle]);
    });
  }
}

// A straight line between the values either side of a gap, in time: two days after 10 on the
// way to 40 six days later is 20, where the midpoint of the neighbours is 25.
test("stats.gapremoval interpolates in time, and reads a gap value only when told to", async () => {
  const series = [["2024-06-01", 10], ["2024-06-03", null], ["2024-06-07", 40]];
  assert.deepEqual(await invoke(FILL, { data: series }), [["2024-06-01", 10], ["2024-06-03", 20], ["2024-06-07", 40]]);
  assert.deepEqual(await invoke(FILL, { data: [10, null, null, 40] }), [10, 20, 30, 40]);
  assert.deepEqual(await invoke(FILL, { args: { method: "mean" }, data: [10, null, 40] }), [10, 25, 40]);
  // 9999 is a discharge unless the caller says it is a gap.
  assert.deepEqual(await invoke(FILL, { args: { method: "forward" }, data: [10, 9999, -9999, 40] }), [10, 9999, -9999, 40]);
  assert.deepEqual(await invoke(FILL, { params: { gapValues: [-9999] }, args: { method: "forward" }, data: [10, 9999, -9999, 40] }), [10, 9999, 9999, 40]);
});

// The outlier fences on real flows (kind C): floods and droughts are real and stay; a value
// 100x off (a data-entry error) is clamped; rainfall with no spread between its quartiles is left
// alone instead of every rainy day being clamped to zero.
{
  const peaks: [string, number][] = load("data/iowa-river-05454500-peaks-1903-1958.json").peaks.map((p: [number, number]) => [String(p[0]), p[1]]);
  const daily: [string, number][] = load("data/iowa-river-05454500-daily-wy2020-gof.json").observed;

  async function winsorize(series: [string, number][], units: string, name: string): Promise<{ values: [string, number][]; text: string }> {
    const handle = await storeSeries(series, units, name);
    const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id: OUTLIERS, inputs: { data: handle }, session } });
    assert.ok(!r.isError, r.content?.[0]?.text);
    return { values: (await valuesOf(r.structuredContent)) as [string, number][], text: r.content[0].text };
  }

  test("stats.interoutliers leaves the 56 real Iowa River annual peaks alone (floods and droughts)", async () => {
    assert.deepEqual((await winsorize(peaks, "ft3/s", "discharge")).values, peaks);
  });

  test("stats.interoutliers leaves a real year of daily flow alone (water year 2020)", async () => {
    assert.deepEqual((await winsorize(daily, "ft3/s", "discharge")).values, daily);
  });

  for (const [what, factor] of [["100x too large", 100], ["100x too small", 0.01]] as const) {
    test(`stats.interoutliers clamps a value ${what} and nothing else`, async () => {
      const typo: [string, number] = ["1959", peaks[0][1] * factor];
      const { values } = await winsorize([...peaks, typo], "ft3/s", "discharge");
      assert.deepEqual(values.slice(0, -1), peaks);
      const fixed = values[values.length - 1][1];
      assert.ok(factor > 1 ? fixed < typo[1] && fixed > 42500 : fixed > typo[1] && fixed < 1590, `typo ${typo[1]} became ${fixed}`);
    });
  }

  test("stats.interoutliers leaves mostly-zero rainfall alone and says why", async () => {
    const rain: [string, number][] = Array.from({ length: 30 }, (_, i) => [`2024-06-${String(i + 1).padStart(2, "0")}`, [3, 11, 25].includes(i) ? 12.5 * (i % 4 + 1) : 0]);
    const { values, text } = await winsorize(rain, "mm", "precipitation_amount");
    assert.deepEqual(values, rain);
    assert.match(text, /no spread/);
  });
}

// ---------------------------------------------------------------- series.annualExtrema

{
  const ref = load("expected/annual-extrema-cases.json");
  for (const c of ref.cases) {
    test(`series.annualExtrema ${c.id}: ${ref.reference.source.split(":")[0]}`, async () => {
      const handle = await storeSeries(ref.series, ref.units, ref.standard_name);
      const got = Object.fromEntries((await invoke(EXTREMA, { params: c.args, data: handle })) as [string, number][]);
      assert.deepEqual(got, c.expected);
    });
  }
}
