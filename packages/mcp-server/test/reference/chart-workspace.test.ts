// make_chart and the workspace: a tool that takes data also takes a handle, and what
// it produces is an artifact, not a payload in the reply. These check both halves, and what a
// call costs the conversation: the same chart from a handle as from the data itself, a reply
// that stays the same size however much is charted, points read by handle that never come
// back, and charts drawn straight from what the other tools leave in the workspace.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { INLINE_MAX_BYTES } from "@hydromcp/workspace-store";
import { ServerContext } from "../../src/context.ts";
import { createServer } from "../../src/server.ts";
import { renderSvg, svgToPng } from "../../src/lib/chart-render.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;
let session: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "mcp-chart-workspace-"));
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

const call = (name: string, args: Record<string, unknown>): Promise<any> => client.callTool({ name, arguments: { session, ...args } });
const chart = (args: Record<string, unknown>): Promise<any> => call("make_chart", args);
const invoke = (id: string, inputs: Record<string, unknown>): Promise<any> => call("invoke_analysis_function", { id, inputs });
const textOf = (r: any): string => r.content.find((c: any) => c.type === "text").text;
const pngOf = (r: any): Buffer => Buffer.from(r.content.find((c: any) => c.type === "image").data, "base64");
/** Width and height of a PNG, from its header. */
const pixels = (png: Buffer): [number, number] => [png.readUInt32BE(16), png.readUInt32BE(20)];
/** Everything in a reply that is text a model would read: all but the image. */
const words = (r: any): string => textOf(r) + JSON.stringify(r.structuredContent);
const handleOf = (r: any): string => r.structuredContent.descriptor?.handle ?? r.structuredContent.handle;

const day = (i: number): string => new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10);
/** Daily values that are unmistakable in a reply: every one has the same odd decimals. */
const flows = (n: number, scale = 1): [string, number][] => Array.from({ length: n }, (_, i) => [day(i), Number(((100 + ((i * 37) % 250)) * scale + 0.4567).toFixed(4))]);

async function storeSeries(points: unknown, standard_name: string, units: string): Promise<string> {
  const put = await ctx.store.put(session, points, { kind: "timeseries", units, standard_name, temporal: { start: day(0), end: day(1), step: "P1D" }, forceHandle: true });
  return put.kind === "handle" ? put.descriptor.handle : "";
}
async function storeTable(table: unknown): Promise<string> {
  const put = await ctx.put(session, table, { kind: "table", forceHandle: true } as any);
  return put.kind === "handle" ? put.descriptor.handle : "";
}

// --- A handle, or the data itself ---------------------------------------------------------

test("a handle and the same data inline draw the same image", async () => {
  const observed = flows(90);
  const simulated = flows(90, 0.9);
  const hObserved = await storeSeries(observed, "discharge", "m3/s");
  const hSimulated = await storeSeries(simulated, "discharge", "m3/s");
  // A stored series titles its axis from what it measures; inline data has only column names.
  const labels = { y: "discharge (m3/s)" };

  const pairs: [name: string, byHandle: Record<string, unknown>, inline: Record<string, unknown>][] = [
    ["a stored timeseries", { data: hObserved }, { data: observed.map(([time, discharge]) => ({ time, discharge })), labels }],
    ["the same as the pairs a tool returns inline", { data: hObserved, labels: { y: "value" } }, { data: observed }],
    ["two stored series joined on time", { data: { observed: hObserved, simulated: hSimulated } }, { data: observed.map(([time, v], i) => ({ time, observed: v, simulated: simulated[i][1] })), y: ["observed", "simulated"], labels }],
    ["one stored series against another", { data: { observed: hObserved, simulated: hSimulated }, x: "observed", mark: "point" }, { data: observed.map(([, v], i) => ({ observed: v, simulated: simulated[i][1] })), x: "observed", mark: "point", labels }],
    ["a stored table", { data: await storeTable([{ T: 2, fitted: 600 }, { T: 10, fitted: 993 }, { T: 100, fitted: 1486 }]), x: "T", log: ["x"] }, { data: [{ T: 2, fitted: 600 }, { T: 10, fitted: 993 }, { T: 100, fitted: 1486 }], x: "T", log: ["x"] }],
    ["a stored table by columns", { data: await storeTable({ month: ["Oct", "Nov", "Dec"], precip: [68, 52, 34] }), x: "month", mark: "bar" }, { data: [{ month: "Oct", precip: 68 }, { month: "Nov", precip: 52 }, { month: "Dec", precip: 34 }], x: "month", mark: "bar" }],
    ["stored values with no times", { data: await storeTable([12, 30, 45, 20, 8]), labels: { y: "runoff" } }, { data: [12, 30, 45, 20, 8], labels: { y: "runoff" } }],
  ];
  for (const [name, byHandle, inline] of pairs) {
    const a = await chart({ title: "Same chart", ...byHandle });
    const b = await chart({ title: "Same chart", ...inline });
    assert.ok(!a.isError, `${name}, by handle: ${textOf(a)}`);
    assert.ok(!b.isError, `${name}, inline: ${textOf(b)}`);
    assert.ok(pngOf(a).equals(pngOf(b)), `${name}: the image from the handle differs from the image from the data`);
  }
});

// --- What a call costs the conversation -----------------------------------------------------

test("the reply is the same size however much is charted", async () => {
  const size = async (n: number): Promise<number> => {
    const r = await chart({ title: "Daily discharge", data: await storeSeries(flows(n), "discharge", "m3/s") });
    assert.ok(!r.isError, textOf(r));
    assert.ok(textOf(r).length < 450, `${n} points: the text is ${textOf(r).length} characters`);
    assert.equal(r.structuredContent.spec, undefined, `${n} points: the spec, which holds the points, is in the reply`);
    assert.deepEqual(pixels(pngOf(r)), [1400, 768], `${n} points: the image changed size`);
    return words(r).length;
  };
  const [small, medium] = [await size(300), await size(4_000)];
  assert.ok(Math.abs(medium - small) < 20, `the reply grew with the data: ${small}, ${medium} characters`);
  // A line long enough to be thinned says so, in a note that is the same length whatever the count.
  const [long, longer] = [await size(20_000), await size(200_000)];
  assert.ok(Math.abs(longer - long) < 20, `the reply grew with the data: ${long}, ${longer} characters`);
});

test("points read by handle do not come back in the reply", async () => {
  for (const n of [40, 300, 5_000]) {
    const r = await chart({ title: "Daily discharge", data: await storeSeries(flows(n), "discharge", "m3/s") });
    assert.ok(!words(r).includes(".4567"), `${n} points: the reply carries the values`);
    assert.ok(!words(r).includes(day(1)), `${n} points: the reply carries the timestamps`);
  }
  // The same holds for a table, joined series, and the notes about what was left out.
  const table = await chart({ title: "t", data: await storeTable(flows(300).map(([date, flow]) => ({ date, flow }))), x: "date" });
  assert.ok(!words(table).includes(".4567"));
  const withGaps = flows(300).map(([t, v], i) => [t, i % 10 === 0 ? null : v]);
  const gaps = await chart({ title: "t", data: await storeSeries(withGaps, "discharge", "m3/s"), log: ["y"] });
  assert.deepEqual(gaps.structuredContent.notDrawn, { missing: 30 });
  assert.ok(!words(gaps).includes(".4567"), "the count of values not drawn came with the values");
});

test("the spec comes back in the reply only under the store's rule for an inline result", async () => {
  const records = (n: number) => Array.from({ length: n }, (_, i) => ({ T: i + 1, q: 100 + i }));
  const small = await chart({ title: "t", data: records(3), x: "T" });
  assert.ok(small.structuredContent.spec, "a three-point chart's spec is small enough to return");
  assert.ok(Buffer.byteLength(JSON.stringify(small.structuredContent.spec)) <= INLINE_MAX_BYTES);
  assert.deepEqual(JSON.parse(JSON.stringify(small.structuredContent.spec)), await ctx.store.get(small.structuredContent.handle));

  const larger = await chart({ title: "t", data: records(60), x: "T" });
  assert.equal(larger.structuredContent.spec, undefined, "a spec over the store's inline size came back in the reply");
  assert.ok(words(larger).length < 700);

  // The rule is the store's, so the store's setting moves it.
  process.env.HYDRO_INLINE_MAX_BYTES = "100000";
  try {
    assert.ok((await chart({ title: "t", data: records(60), x: "T" })).structuredContent.spec);
  } finally {
    delete process.env.HYDRO_INLINE_MAX_BYTES;
  }
});

test("the image stays one size, whatever the title, the legend or the data", async () => {
  const data = Array.from({ length: 40 }, (_, i) => Object.fromEntries([["date", day(i)], ...Array.from({ length: 8 }, (_, k) => [`ensemble member number ${k + 1}`, 100 + i * (k + 1)])]));
  const cases: Record<string, Record<string, unknown>> = {
    plain: { title: "Flow", data: flows(30) },
    "a long title": { title: "Observed and simulated daily mean discharge of the Iowa River at Iowa City, Iowa (USGS 05454500), April to June 2024, bucket model with calibrated infiltration", data: flows(30) },
    "eight series with long names": { title: "Ensemble", data, x: "date", y: Object.keys(data[0]).filter((k) => k !== "date") },
  };
  for (const [name, args] of Object.entries(cases)) {
    const r = await chart(args);
    assert.ok(!r.isError, textOf(r));
    const [width, height] = pixels(pngOf(r));
    assert.ok(width <= 1500 && height <= 1100, `${name}: the image is ${width} x ${height}`);
  }
});

// --- What a chart leaves in the workspace ---------------------------------------------------

test("a chart's output is one artifact, in the session it was asked to use", async () => {
  const other = await ctx.store.createSession();
  const r = await chart({ title: "Daily discharge", data: await storeSeries(flows(5_000), "discharge", "m3/s"), session: other });
  assert.ok(!r.isError, textOf(r));
  const { handle } = r.structuredContent;
  assert.equal(await ctx.store.sessionOf(handle), other, `${handle} is not in the session the call named`);
  const spec = await call("describe_handle", { handle });
  assert.equal(spec.structuredContent.descriptor.dtype, "vega-lite");
  // Describing an artifact must not be a way for its payload to reach the conversation.
  assert.ok(words(spec).length < 1500 && !words(spec).includes(".4567"), "the descriptor carries the chart's data");
  const { rows } = await (ctx.store as any).pool.query("SELECT count(*)::int AS n FROM artifact WHERE session_id = $1", [other]);
  assert.equal(rows[0].n, 1, "a chart stores its spec and nothing else");
});

// The SVG is not stored, because the spec is the whole chart: drawn again, it gives the image
// that was returned, to the byte.
test("the stored spec is the whole chart: drawn again, it gives the image returned", async () => {
  const r = await chart({ title: "Flow and rain", data: { discharge: await storeSeries(flows(200), "discharge", "m3/s"), precipitation: await storeSeries(flows(200, 0.1), "precipitation", "mm") }, mark: { precipitation: "bar" } });
  assert.ok(!r.isError, textOf(r));
  const spec = (await ctx.store.get(r.structuredContent.handle)) as any;
  assert.equal(spec.data.values.length, 400);
  assert.ok(svgToPng(await renderSvg(spec)).equals(pngOf(r)));
});

test("the provenance log records what a chart read and what it wrote", async () => {
  const fresh = await ctx.store.createSession();
  const observed = await storeSeries(flows(50), "discharge", "m3/s");
  const simulated = await storeSeries(flows(50, 0.9), "discharge", "m3/s");
  const joined = await chart({ title: "Both", data: { observed, simulated }, session: fresh });
  const inline = await chart({ title: "Inline", data: [{ T: 2, q: 600 }, { T: 10, q: 993 }], x: "T", session: fresh });
  const { invocations } = (await call("get_lineage", { session: fresh })).structuredContent;
  assert.equal(invocations.length, 2);
  const [first, second] = invocations;
  assert.equal(first.tool, "make_chart");
  assert.deepEqual(first.input_handles, [observed, simulated]);
  assert.deepEqual(first.output_handles, [joined.structuredContent.handle]);
  assert.deepEqual(second.input_handles, []);
  assert.deepEqual(second.output_handles, [inline.structuredContent.handle]);
  // The time logged is the whole call's, not only the write to the store.
  assert.ok(first.duration_ms >= 20, `the log gives the chart ${first.duration_ms} ms`);
  // The log names the request, not the data in it. Its params, not the whole record: a handle, an id
  // or a time elsewhere in it can hold the digits 993 by chance.
  assert.ok(!JSON.stringify(invocations.map((i: any) => i.params)).includes("993"), JSON.stringify(second.params));
});

test("a failed chart leaves nothing in the workspace", async () => {
  const fresh = await ctx.store.createSession();
  const r = await chart({ title: "t", data: await storeSeries(flows(20), "discharge", "m3/s"), mark: "pie", session: fresh });
  assert.ok(r.isError);
  assert.equal((await call("get_lineage", { session: fresh })).structuredContent.count, 0);
  const { rows } = await (ctx.store as any).pool.query("SELECT count(*)::int AS n FROM artifact WHERE session_id = $1", [fresh]);
  assert.equal(rows[0].n, 0, "an artifact was stored for a chart that was not drawn");
});

// --- Charts from what the other tools leave in the workspace --------------------------------

test("make_chart draws what the other tools return, by handle or as they return it inline", async () => {
  // Three years of daily flow with a gap, as retrieve_data would store it.
  const raw = flows(1096).map(([t, v], i) => [t, i >= 400 && i < 410 ? null : v]);
  const stored = await storeSeries(raw, "discharge", "m3/s");

  // Filling a stored series returns a stored series.
  const cleaned = await invoke("hydrolang:analyze.stats.gapremoval", { args: { method: "forward" }, data: stored });
  assert.ok(!cleaned.isError, textOf(cleaned));
  const both = await chart({ title: "Raw and cleaned", data: { raw: stored, cleaned: handleOf(cleaned) } });
  assert.ok(!both.isError, textOf(both));
  assert.match(textOf(both), /series: raw, cleaned\./);
  assert.deepEqual(both.structuredContent.notDrawn, { missing: 10 });

  // The annual extremes of a stored series come back stored, as every series made from one
  // does, though they are three values.
  const peaks = await invoke("hydromcp:series.annualExtrema", { data: stored });
  assert.ok(!peaks.isError, textOf(peaks));
  assert.equal(peaks.structuredContent.kind, "handle");
  const pairs = (await ctx.store.get(peaks.structuredContent.descriptor.handle)) as unknown[][];
  const bars = await chart({ title: "Annual peaks", data: peaks.structuredContent.descriptor.handle, mark: "bar" });
  assert.ok(!bars.isError, textOf(bars));
  assert.equal(((await ctx.store.get(bars.structuredContent.handle)) as any).data.values.length, pairs.length);
  // The same pairs sent inline, as points: the years are read as dates, not as the numbers
  // 2,020 to 2,022.
  const dots = await chart({ title: "Annual peaks", data: pairs, mark: "point" });
  assert.equal(((await ctx.store.get(dots.structuredContent.handle)) as any).encoding.x.type, "temporal");

  // A frequency analysis returns its quantiles inline, as records.
  const fit = await invoke("hydromcp:frequency.analysis", { params: { returnPeriods: [2, 10, 50, 100] }, data: [612, 840, 1050, 760, 930, 1120, 680, 990, 870, 1210, 720, 800] });
  assert.ok(!fit.isError, textOf(fit));
  const curve = await chart({ title: "Frequency curve", data: fit.structuredContent.value.quantiles, x: "returnPeriod", y: ["estimate", "empirical"], mark: { empirical: "point" }, log: ["x"] });
  assert.ok(!curve.isError, textOf(curve));
  assert.match(textOf(curve), /series: estimate, empirical\./);

  // The bucket model on a stored rainfall series returns a runoff series with its times.
  const rain = await storeSeries(flows(60, 0.05), "precipitation", "mm");
  const runoff = await invoke("hydrolang:analyze.hydro.bucketmodel", { data: { rainfall: rain } });
  assert.ok(!runoff.isError, textOf(runoff));
  const response = await chart({ title: "Rain and runoff", data: { rainfall: rain, runoff: handleOf(runoff) }, mark: { rainfall: "bar" } });
  assert.ok(!response.isError, textOf(response));
  assert.match(textOf(response), /series: rainfall, runoff\./);

  // On inline rainfall it stores runoff with no times; that is charted against its position.
  const untimed = await invoke("hydrolang:analyze.hydro.bucketmodel", { data: { rainfall: [0, 2, 5, 30, 45, 20, 8, 3, 1, 0] } });
  assert.ok(!untimed.isError, textOf(untimed));
  const steps = await chart({ title: "Runoff by step", data: handleOf(untimed) });
  assert.ok(!steps.isError, textOf(steps));
  const drawn = ((await ctx.store.get(steps.structuredContent.handle)) as any).data.values;
  assert.deepEqual(drawn.map((v: any) => v.x), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});
