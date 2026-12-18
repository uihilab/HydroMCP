// make_chart against what must hold of any chart: the image is a real PNG,
// the SVG names what was asked for and in the order given, a stored series is plotted point
// for point, each kind of chart is the kind asked for, and a chart that would come out blank,
// misleading or too large is refused with a way forward.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext } from "../../src/context.ts";
import { createServer } from "../../src/server.ts";
import { Resvg } from "@resvg/resvg-js";
import { drawnMarks, renderSvg } from "../../src/lib/chart-render.ts";

/** The pixels of a chart, as RGBA bytes. */
const pixelsOf = (svg: string): Buffer => new Resvg(svg, { background: "white" }).render().pixels;

let ctx: ServerContext;
let client: Client;
let blobRoot: string;
let session: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "mcp-chart-"));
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

const PNG_SIGNATURE = "89504e470d0a1a0a";

/** Calls make_chart. `spec` on the result is the stored spec, which the reply itself carries
 *  only for a very small chart (chart-workspace.test.ts). */
async function chart(args: Record<string, unknown>): Promise<any> {
  const r: any = await client.callTool({ name: "make_chart", arguments: { ...args, session } });
  if (!r.isError) r.spec = await ctx.store.get(r.structuredContent.handle);
  return r;
}

async function storeSeries(points: [string, number | null][], standard_name: string, units: string): Promise<string> {
  const put = await ctx.store.put(session, points, {
    kind: "timeseries", units, standard_name,
    temporal: { start: points[0][0], end: points[points.length - 1][0], step: "P1D" }, forceHandle: true,
  });
  return put.kind === "handle" ? put.descriptor.handle : "";
}

async function storeTable(table: unknown): Promise<string> {
  const put = await ctx.put(session, table, { kind: "artifact", forceHandle: true } as any);
  return put.kind === "handle" ? put.descriptor.handle : "";
}

/** The chart as SVG, drawn again from the stored spec (chart-workspace.test.ts checks that this is the image returned). */
const svgOf = (r: any): Promise<string> => renderSvg(r.spec);
/** The rows a chart drew, as [x, value] pairs. */
const drawn = (r: any): unknown[][] => r.spec.data.values.map((v: any) => [v.x, v.value]);
/** Where each label first appears in the SVG, to check the order they are drawn in. */
const positions = (svg: string, labels: string[]): number[] => labels.map((l) => svg.indexOf(`>${l}<`));
const rising = (n: number[]): boolean => n.every((v, i) => v >= 0 && (i === 0 || v > n[i - 1]));

test("make_chart returns a real PNG and stores an SVG that carries the title and axis labels", async () => {
  const r = await chart({
    title: "Flood frequency, Iowa River",
    data: [{ T: 2, fitted: 10900, empirical: 10500 }, { T: 10, fitted: 22200, empirical: 21800 }, { T: 100, fitted: 38500, empirical: 36000 }],
    x: "T", y: ["fitted", "empirical"], log: ["x"], labels: { x: "Return period (years)", y: "Peak discharge (ft3/s)" },
  });
  assert.ok(!r.isError, r.content?.[0]?.text);
  const image = r.content.find((c: any) => c.type === "image");
  assert.ok(image, "no image content");
  assert.equal(image.mimeType, "image/png");
  assert.equal(Buffer.from(image.data, "base64").subarray(0, 8).toString("hex"), PNG_SIGNATURE);
  const svg = await svgOf(r);
  for (const text of ["Flood frequency, Iowa River", "Return period (years)", "Peak discharge (ft3/s)", "fitted", "empirical"]) {
    assert.ok(svg.includes(text), `SVG lacks "${text}"`);
  }
  assert.equal(r.spec.encoding.x.scale.type, "log");
});

test("make_chart plots a stored timeseries point for point, labelled from what it measures", async () => {
  const points: [string, number | null][] = [["2024-06-01", 410], ["2024-06-02", 980], ["2024-06-03", null], ["2024-06-04", 650]];
  const r = await chart({ title: "Iowa River at Iowa City", data: await storeSeries(points, "discharge", "ft3/s") });
  assert.ok(!r.isError, r.content?.[0]?.text);
  assert.deepEqual(drawn(r), points);
  assert.equal(r.spec.encoding.x.type, "temporal");
  assert.ok((await svgOf(r)).includes("discharge (ft3/s)"), "y axis not labelled from the series' quantity and units");
});

test("make_chart overlays several stored series with a legend", async () => {
  const observed = await storeSeries([["2024-06-01", 410], ["2024-06-02", 980], ["2024-06-03", 650]], "discharge", "ft3/s");
  const simulated = await storeSeries([["2024-06-01", 400], ["2024-06-02", 900], ["2024-06-03", 700]], "discharge", "ft3/s");
  const r = await chart({ title: "Observed vs simulated", data: { observed, simulated }, log: ["y"] });
  assert.ok(!r.isError, r.content?.[0]?.text);
  const svg = await svgOf(r);
  assert.ok(rising(positions(svg, ["observed", "simulated"])), "legend missing a series, or out of order");
  assert.equal(r.spec.data.values.length, 6);
  assert.equal(r.spec.encoding.y.scale.type, "log");
  assert.ok(svg.includes("discharge (ft3/s)"), "y axis not titled with what the series share");
});

// Whatever the input, it is one table: a stored series has a `time` column and a value column,
// and several are joined on time. So what works for records works for stored series.
test("make_chart treats stored series as columns of one table", async () => {
  const observed = await storeSeries([["2024-06-01", 410], ["2024-06-02", 980], ["2024-06-03", 650], ["2024-06-04", 500]], "discharge", "m3/s");
  const simulated = await storeSeries([["2024-06-02", 900], ["2024-06-03", 700], ["2024-06-04", 520], ["2024-06-05", 480]], "discharge", "m3/s");

  // One series against another, joined on time: the points never leave the server.
  const scatter = await chart({ title: "Simulated against observed", data: { observed, simulated }, x: "observed", mark: "point" });
  assert.ok(!scatter.isError, scatter.content?.[0]?.text);
  assert.deepEqual(drawn(scatter), [[980, 900], [650, 700], [500, 520]]);
  assert.deepEqual(scatter.structuredContent.notDrawn, { noX: 1 });

  // Series that don't share every time each keep their own line, with no gaps from the other.
  const overlay = await chart({ title: "Both", data: { observed, simulated } });
  assert.equal(overlay.structuredContent.notDrawn, undefined);
  assert.equal(overlay.spec.data.values.length, 8);

  // A daily and an hourly series are joined on the instant, not on how the time is written.
  const hourly = await storeSeries([["2024-06-01T00:00:00Z", 1.2], ["2024-06-01T12:00:00Z", 1.4], ["2024-06-02T00:00:00Z", 1.9]], "stage", "m");
  const joined = await chart({ title: "Stage against flow", data: { observed, hourly }, x: "hourly", y: ["observed"], mark: "point" });
  assert.deepEqual(drawn(joined), [[1.2, 410], [1.9, 980]]);

  const tableOf = await chart({ title: "t", data: { observed, table: await storeTable([{ a: 1, b: 2 }]) } });
  assert.ok(tableOf.isError && /each has to be a timeseries/.test(tableOf.content[0].text));
});

// Stored series are all drawn, since the call chose each one. Of a table's columns the tool
// picks only when there is one: the frequency tool's rows hold an exceedance probability beside
// the discharge, and drawing every numeric column put both on one axis.
test("make_chart picks the column to draw only when there is one", async () => {
  const one = await chart({ title: "Rating", data: [{ stage: 0.5, discharge: 4.2, note: "a" }, { stage: 0.9, discharge: 14.4, note: "b" }], x: "stage" });
  assert.ok(!one.isError, one.content?.[0]?.text);
  assert.match(one.content[0].text, /series: discharge\./);
  const quantiles = [{ returnPeriod: 2, exceedanceProb: 0.5, estimate: 600, empirical: 612 }, { returnPeriod: 10, exceedanceProb: 0.1, estimate: 993, empirical: 1050 }];
  const several = await chart({ title: "Frequency", data: quantiles, x: "returnPeriod" });
  assert.ok(several.isError && /Name the columns to draw in `y`\. Numeric columns: exceedanceProb, estimate, empirical\./.test(several.content[0].text));
});

test("make_chart refuses what it can't draw, saying what to do", async () => {
  const noX = await chart({ title: "t", data: [{ a: 1, b: 2 }] });
  assert.ok(noX.isError && /Name the `x` column\. Columns: a, b\./.test(noX.content[0].text));
  const noData = await chart({ title: "t" });
  assert.ok(noData.isError, "a call with no data was accepted");
  // One point over the limit, as 15-minute values: refused before anything is built.
  const many: [string, number][] = Array.from({ length: 1_000_001 }, (_, i) => [new Date(Date.UTC(1990, 0, 1) + i * 900_000).toISOString(), i % 97]);
  const big = await chart({ title: "t", data: await storeSeries(many, "discharge", "m3/s") });
  assert.ok(big.isError && /1,000,001 points is more than one chart draws \(1,000,000\).*aggregate/.test(big.content[0].text));
});

// Vega-Lite drops what it can't place and draws an empty frame, so these must be errors.
test("make_chart refuses inputs that would draw a blank or misleading chart", async () => {
  const data = [{ month: "Oct", precip: 68 }, { month: "Nov", precip: 52 }];
  const misspelled = await chart({ title: "t", data, x: "month", y: ["precipitation"] });
  assert.ok(misspelled.isError && /no "precipitation" column\. Columns: month, precip\./.test(misspelled.content[0].text));
  const noX = await chart({ title: "t", data, x: "mon", y: ["precip"] });
  assert.ok(noX.isError && /no "mon" column/.test(noX.content[0].text));
  const notNumbers = await chart({ title: "t", data, x: "precip", y: ["month"] });
  assert.ok(notNumbers.isError && /"month" has no numeric values/.test(notNumbers.content[0].text));
  const textOnLog = await chart({ title: "t", data, x: "month", y: ["precip"], log: ["x"] });
  assert.ok(textOnLog.isError && /holds text.*log x axis/.test(textOnLog.content[0].text));
  const strayMark = await chart({ title: "t", data, x: "month", y: ["precip"], mark: { rain: "bar" } });
  assert.ok(strayMark.isError && /`mark` names "rain", which is not a series drawn\. Series: precip\./.test(strayMark.content[0].text));

  const day: [string, number][] = [["2024-06-01", 1], ["2024-06-02", 2]];
  const discharge = await storeSeries(day, "discharge", "m3/s");
  const precipitation = await storeSeries(day, "precipitation", "mm");
  const stage = await storeSeries(day, "stage", "m");
  const threeUnits = await chart({ title: "t", data: { discharge, precipitation, stage } });
  assert.ok(threeUnits.isError && /3 different units.*rightAxis/.test(threeUnits.content[0].text));
  const mixedBoxes = await chart({ title: "t", data: { discharge, precipitation }, mark: "boxplot" });
  assert.ok(mixedBoxes.isError && /different units/.test(mixedBoxes.content[0].text));
  const pieOfSeries = await chart({ title: "t", data: discharge, mark: "pie" });
  assert.ok(pieOfSeries.isError && /A pie needs `x`/.test(pieOfSeries.content[0].text));
  const logHistogram = await chart({ title: "t", data: discharge, mark: "histogram", log: ["x"] });
  assert.ok(logHistogram.isError && /linear/.test(logHistogram.content[0].text));
});

// The description asks for rows. Columns are taken too, because a caller may send them anyway
// and HydroLang's own timeseries layout is [[times], [values]].
test("make_chart reads data laid out by columns as the same chart", async () => {
  const stage = [0.5, 0.9, 1.3, 1.7];
  const discharge = [4.2, 14.4, 31.2, 54.9];
  const args = { title: "Rating curve", x: "stage", y: ["discharge"] };
  const byRows = await chart({ ...args, data: stage.map((s, i) => ({ stage: s, discharge: discharge[i] })) });
  const byColumns = await chart({ ...args, data: { stage, discharge } });
  assert.ok(!byColumns.isError, byColumns.content?.[0]?.text);
  assert.deepEqual(drawn(byColumns), drawn(byRows));
  assert.deepEqual(drawn(byColumns), stage.map((s, i) => [s, discharge[i]]));
  const ragged = await chart({ ...args, data: { stage, discharge: discharge.slice(1) } });
  assert.ok(ragged.isError, "columns of different lengths were paired up");

  const points: [string, number][] = [["2024-06-01", 410], ["2024-06-02", 980], ["2024-06-03", 650], ["2024-06-04", 700]];
  const meta = { kind: "timeseries", units: "ft3/s", standard_name: "discharge", temporal: { start: "2024-06-01", end: "2024-06-04", step: "P1D" }, forceHandle: true } as const;
  const put = await ctx.store.put(session, [points.map((p) => p[0]), points.map((p) => p[1])], meta);
  const series = await chart({ title: "Flow", data: put.kind === "handle" ? put.descriptor.handle : "" });
  assert.ok(!series.isError, series.content?.[0]?.text);
  assert.deepEqual(drawn(series), points);
  assert.ok(/read as rows/.test(series.content[0].text));

  // Two pairs are not mistaken for two columns.
  const pair = await chart({ title: "Flow", data: await storeSeries(points.slice(0, 2), "discharge", "ft3/s") });
  assert.deepEqual(drawn(pair), points.slice(0, 2));

  const bars = await chart({ title: "Precipitation", data: await storeTable({ month: ["Oct", "Nov"], precip: [68, 52] }), x: "month", mark: "bar" });
  assert.ok(!bars.isError, bars.content?.[0]?.text);
  assert.deepEqual(drawn(bars), [["Oct", 68], ["Nov", 52]]);
});

test("make_chart refuses an argument it doesn't have, naming the one it meant", async () => {
  const data = [{ area: 390, flow: 3.5, region: "Upper" }, { area: 2900, flow: 31, region: "Lower" }];
  const misspelled = await chart({ title: "t", data, x: "area", y: ["flow"], mark: "point", colour: "region" });
  assert.ok(misspelled.isError, "a misspelled argument was dropped without a word");
  assert.match(misspelled.content[0].text, /no argument "colour".*Did you mean "color"/);
  const nested = await chart({ title: "t", data, x: "area", y: ["flow"], labels: { z: "Flow" } });
  assert.ok(nested.isError, "a key `labels` doesn't have was dropped without a word");
});

// A caller's column names never reach the spec. Vega reads a dot in a field name as a path into
// the record, and the spec's own fields are called value and series.
test("make_chart draws columns whatever they are called", async () => {
  const dotted = await chart({ title: "t", mark: "bar", x: "month.name", y: ["precip.mm"], data: [{ "month.name": "Oct", "precip.mm": 68 }, { "month.name": "Nov", "precip.mm": 52 }] });
  assert.ok(!dotted.isError, dotted.content?.[0]?.text);
  assert.deepEqual(drawn(dotted), [["Oct", 68], ["Nov", 52]]);
  const svg = await svgOf(dotted);
  assert.equal(drawnMarks(svg), 2);
  assert.ok(svg.includes("month.name") && svg.includes("precip.mm"), "axes not titled with the column names");

  const clash = await chart({ title: "t", mark: "point", x: "value", y: ["series"], data: [{ value: 1, series: 90 }, { value: 2, series: 80 }, { value: 3, series: 70 }] });
  assert.ok(!clash.isError, clash.content?.[0]?.text);
  assert.deepEqual(drawn(clash), [[1, 90], [2, 80], [3, 70]]);
});

test("make_chart leaves out what a scale can't show and counts it by reason", async () => {
  const days = (n: number): string[] => Array.from({ length: n }, (_, i) => `2024-06-${String(i + 1).padStart(2, "0")}`);
  const values = [410, 0, 0, 980, null, 650, -5, 700];
  const flow = await storeSeries(days(8).map((d, i) => [d, values[i]]), "discharge", "m3/s");
  const onLog = await chart({ title: "Flow", data: flow, log: ["y"] });
  assert.ok(!onLog.isError, onLog.content?.[0]?.text);
  assert.deepEqual(onLog.structuredContent.notDrawn, { missing: 1, log: 3 });
  assert.match(onLog.content[0].text, /Warning: Values not drawn: 1 missing, 3 zero or negative on a log scale\./);
  // The left-out values stay in the rows as gaps, so the line breaks instead of bridging them.
  assert.deepEqual(onLog.spec.data.values.map((v: any) => v.value), [410, null, null, 980, null, 650, null, 700]);
  assert.ok(drawnMarks(await svgOf(onLog)) > 0);

  // A gap alone is not a fault: it is said, without a warning.
  const linear = await chart({ title: "Flow", data: flow });
  assert.deepEqual(linear.structuredContent.notDrawn, { missing: 1 });
  assert.equal(linear.structuredContent.warnings, undefined);
  assert.match(linear.content[0].text, /Values not drawn: 1 missing\./);

  const text = await chart({ title: "t", mark: "bar", x: "month", y: ["precip"], data: [{ month: "Oct", precip: 68 }, { month: "Nov", precip: "trace" }, { month: null, precip: 40 }] });
  assert.deepEqual(text.structuredContent.notDrawn, { text: 1, noX: 1 });

  const nothing = await chart({ title: "t", data: await storeSeries(days(3).map((d) => [d, 0]), "discharge", "m3/s"), log: ["y"] });
  assert.ok(nothing.isError && /nothing to draw.*3 zero or negative on a log scale/.test(nothing.content[0].text));
});

test("make_chart draws a time axis in UTC, whatever the server's time zone", async () => {
  const hours: [string, number][] = [["2024-06-01T00:00", 410], ["2024-06-01 06:00:00", 980], ["2024-06-01T12:00:00-05:00", 650]];
  const r = await chart({ title: "Flow", data: await storeSeries(hours, "discharge", "m3/s") });
  assert.ok(!r.isError, r.content?.[0]?.text);
  const spec = r.spec;
  assert.equal(spec.encoding.x.scale.type, "utc");
  // A time with no zone is taken as written; one with an offset keeps its instant.
  assert.deepEqual(spec.data.values.map((v: any) => v.x), ["2024-06-01T00:00Z", "2024-06-01T06:00:00Z", "2024-06-01T12:00:00-05:00"]);
});

test("make_chart warns when a line doubles back on itself", async () => {
  const long = [
    { date: "2024-06-01", station: "A", flow: 10 }, { date: "2024-06-02", station: "A", flow: 12 },
    { date: "2024-06-01", station: "B", flow: 30 }, { date: "2024-06-02", station: "B", flow: 33 },
  ];
  const merged = await chart({ title: "t", data: long, x: "date", y: ["flow"] });
  assert.ok(!merged.isError, merged.content?.[0]?.text);
  assert.match(merged.content[0].text, /Warning: "flow" has 2 x values that occur more than once.*`color`/);
  const split = await chart({ title: "t", data: long, x: "date", y: ["flow"], color: "station" });
  assert.equal(split.structuredContent.warnings, undefined);
});

// Vega logs an error it meets while drawing and carries on; the renderer has to turn that
// into a failure, and an empty frame has to be told from a chart.
test("the renderer fails on an error Vega only logs, and counts what was drawn", async () => {
  const spec = (field: string): any => ({ data: { values: [{ a: 1, b: 2 }, { a: 2, b: 3 }] }, mark: "point", encoding: { x: { field: "a", type: "quantitative" }, y: { field, type: "quantitative" } } });
  assert.equal(drawnMarks(await renderSvg(spec("b"))), 2);
  await assert.rejects(() => renderSvg({ ...spec("b"), transform: [{ calculate: "datum.c.d", as: "e" }] }));
  const empty = await renderSvg({ ...spec("b"), transform: [{ filter: "datum.a > 5" }] });
  assert.equal(drawnMarks(empty), 0);
});

test("make_chart keeps categories and the legend in the order given, and reads text x as categories", async () => {
  // Water-year order: alphabetical would give Dec, Jan, Nov, Oct and downstream before upstream.
  const months = ["Oct", "Nov", "Dec", "Jan"];
  const r = await chart({
    title: "Monthly flow", mark: "bar", x: "month", y: ["upstream", "downstream"],
    data: months.map((month, i) => ({ month, upstream: 10 + i, downstream: 20 + i })),
  });
  assert.ok(!r.isError, r.content?.[0]?.text);
  const { encoding } = r.spec;
  assert.equal(encoding.x.type, "ordinal");
  assert.deepEqual(encoding.x.sort, months);
  assert.deepEqual(encoding.color.scale.domain, ["upstream", "downstream"]);
  const svg = await svgOf(r);
  assert.ok(rising(positions(svg, months)), "months not drawn in the order given");
  assert.ok(rising(positions(svg, ["upstream", "downstream"])), "legend not in the order given");

  // Bars stand on categories, so a number under them is one too: a year gets one bar.
  const years = await chart({ title: "Peaks", mark: "bar", x: "year", data: [{ year: 2022, peak: 400 }, { year: 2023, peak: 1200 }] });
  assert.equal(years.spec.encoding.x.type, "ordinal");
  // On a line it is a number, written as a year: 2022, not 2,022.
  const curve = await chart({ title: "Peaks", x: "year", data: [{ year: 2022, peak: 400 }, { year: 2023, peak: 1200 }] });
  assert.equal(curve.spec.encoding.x.type, "quantitative");
  const curveSvg = await svgOf(curve);
  assert.ok(curveSvg.includes(">2022<") && !curveSvg.includes("2,022"), "years on a number axis are written with a thousands separator");
  // A number that is not a year keeps its separator.
  const areas = await chart({ title: "Flow", x: "area", data: [{ area: 2000, flow: 4 }, { area: 9000, flow: 12 }] });
  assert.ok((await svgOf(areas)).includes("2,000"));
});

test("make_chart draws several bars side by side, stacked on request, and across when horizontal", async () => {
  const data = [{ station: "Iowa City", normal: 58, y2024: 71 }, { station: "Cedar Rapids", normal: 121, y2024: 149 }];
  const args = { title: "Mean flow", mark: "bar", x: "station", y: ["normal", "y2024"], data };
  const grouped = await chart(args);
  assert.ok(!grouped.isError, grouped.content?.[0]?.text);
  assert.equal(grouped.spec.encoding.xOffset.field, "series");
  const stacked = await chart({ ...args, stacked: true });
  assert.equal(stacked.spec.encoding.xOffset, undefined);
  const across = await chart({ ...args, horizontal: true });
  const { encoding } = across.spec;
  assert.equal(encoding.y.title, "station");
  assert.equal(encoding.y.type, "ordinal");
  assert.equal(encoding.x.field, "value");
  assert.equal(encoding.yOffset.field, "series");
});

test("make_chart gives a second unit its own axis and draws each series with its own mark", async () => {
  const discharge = await storeSeries([["2024-06-01", 410], ["2024-06-02", 980], ["2024-06-03", 650]], "discharge", "m3/s");
  const precipitation = await storeSeries([["2024-06-01", 12], ["2024-06-02", 0], ["2024-06-03", 4]], "precipitation", "mm");
  const two = await chart({ title: "Flow and rain", data: { discharge, precipitation }, mark: { precipitation: "bar" } });
  assert.ok(!two.isError, two.content?.[0]?.text);
  const spec = two.spec;
  assert.equal(spec.resolve.scale.y, "independent");
  assert.deepEqual(spec.layer.map((l: any) => l.mark.type), ["line", "bar"]);
  assert.equal(spec.layer[1].encoding.y.axis.orient, "right");
  const svg = await svgOf(two);
  assert.ok(svg.includes("discharge (m3/s)") && svg.includes("precipitation (mm)"), "each axis is not titled with its own quantity and units");
  assert.ok(two.content[0].text.includes("precipitation (right axis)"));

  // Observations as points, the fit as a line with no markers that could pass for data.
  const frequency = [{ T: 2, fitted: 600, empirical: 612 }, { T: 10, fitted: 993, empirical: 1050 }, { T: 50, fitted: 1340, empirical: 1347 }];
  const mixed = await chart({ title: "Frequency", x: "T", log: ["x"], y: ["empirical", "fitted"], mark: { empirical: "point" }, data: frequency });
  assert.ok(!mixed.isError, mixed.content?.[0]?.text);
  assert.deepEqual(mixed.spec.layer.map((l: any) => l.mark), [{ type: "line", point: false }, { type: "point" }]);

  // Records carry no units, so the right axis is named.
  const named = await chart({ title: "Frequency", x: "T", y: ["fitted", "empirical"], rightAxis: ["empirical"], labels: { y2: "Empirical" }, data: frequency });
  assert.ok(named.content[0].text.includes("empirical (right axis)"));
  assert.ok((await svgOf(named)).includes("Empirical"));
});

test("make_chart colours and sizes points by columns of the table", async () => {
  const r = await chart({
    title: "Flow against area", mark: "point", x: "area", y: ["flow"], color: "region", size: "years", labels: { size: "Years of record" },
    data: [
      { area: 390, flow: 3.5, region: "Upper basin", years: 40 }, { area: 2900, flow: 31, region: "Lower basin", years: 85 },
      { area: 5100, flow: 41, region: "Upper basin", years: 22 }, { area: 7800, flow: 99, region: "Lower basin", years: 61 },
    ],
  });
  assert.ok(!r.isError, r.content?.[0]?.text);
  const { encoding } = r.spec;
  assert.deepEqual(encoding.color.scale.domain, ["Upper basin", "Lower basin"]);
  assert.equal(encoding.size.title, "Years of record");
  assert.deepEqual(r.spec.data.values.map((v: any) => v.size), [40, 85, 22, 61]);
  const svg = await svgOf(r);
  for (const text of ["Upper basin", "Lower basin", "Years of record"]) assert.ok(svg.includes(text), `SVG lacks "${text}"`);
});

test("make_chart draws a pie, a boxplot, a histogram and a density curve", async () => {
  const pie = await chart({ title: "Land cover", mark: "pie", x: "cover", y: ["area"], data: [{ cover: "Cropland", area: 3 }, { cover: "Forest", area: 1 }] });
  assert.ok(!pie.isError, pie.content?.[0]?.text);
  const pieSvg = await svgOf(pie);
  for (const text of ["Cropland", "Forest", "75%", "25%"]) assert.ok(pieSvg.includes(text), `pie lacks "${text}"`);

  // A record that starts in December: the months start there and wrap round the year.
  const days: [string, number][] = Array.from({ length: 80 }, (_, i) => [new Date(Date.UTC(2023, 11, 1 + i)).toISOString().slice(0, 10), 50 + ((i * 37) % 90)]);
  const flow = await storeSeries(days, "discharge", "m3/s");
  const byMonth = await chart({ title: "Flow by month", data: flow, mark: "boxplot", groupBy: "month" });
  assert.ok(!byMonth.isError, byMonth.content?.[0]?.text);
  const box = byMonth.spec;
  assert.deepEqual(box.mark, { type: "boxplot", extent: 1.5 });
  assert.deepEqual(box.encoding.x.sort, ["Dec", "Jan", "Feb"]);
  assert.equal(box.data.values[0].x, "Dec");
  assert.ok(/The months run from Dec, where the record starts/.test(byMonth.content[0].text));
  const boxSvg = await svgOf(byMonth);
  assert.ok(rising(positions(boxSvg, ["Dec", "Jan", "Feb"])), "boxes not in the order of the record");
  assert.ok(boxSvg.includes("discharge (m3/s)"));

  // The same grouping works on any table with a date column.
  const byYear = await chart({ title: "Peaks by year", mark: "boxplot", groupBy: "year", x: "date", y: ["peak"], data: days.map(([date, peak]) => ({ date, peak })) });
  assert.ok(!byYear.isError, byYear.content?.[0]?.text);
  assert.deepEqual(byYear.spec.encoding.x.sort, ["2023", "2024"]);

  const histogram = await chart({ title: "Flow", data: flow, mark: "histogram" });
  assert.ok(!histogram.isError, histogram.content?.[0]?.text);
  assert.equal(histogram.spec.encoding.y.aggregate, "count");
  assert.ok(histogram.spec.encoding.x.bin);
  const histogramSvg = await svgOf(histogram);
  assert.ok(histogramSvg.includes("discharge (m3/s)") && histogramSvg.includes("count"));

  // The other calendar periods follow the same rule: a cycle starts where the record does.
  const hourly: [string, number][] = Array.from({ length: 72 }, (_, i) => [new Date(Date.UTC(2024, 5, 1, 22 + i)).toISOString(), 10 + (i % 24)]);
  const stage = await storeSeries(hourly, "stage", "m");
  const byHour = await chart({ title: "Stage by hour", data: stage, mark: "boxplot", groupBy: "hour" });
  assert.ok(!byHour.isError, byHour.content?.[0]?.text);
  assert.deepEqual(byHour.spec.encoding.x.sort.slice(0, 3), ["22:00", "23:00", "00:00"]);
  assert.equal(byHour.spec.encoding.x.sort.length, 24);
  assert.ok(/The hours run from 22:00/.test(byHour.content[0].text));
  // 1 June 2024 was a Saturday.
  const byWeekday = await chart({ title: "Stage by weekday", data: stage, mark: "boxplot", groupBy: "weekday" });
  assert.deepEqual(byWeekday.spec.encoding.x.sort, ["Sat", "Sun", "Mon", "Tue"]);

  const density = await chart({ title: "Flow", mark: "density", data: days.map(([, v]) => ({ peak: v })) });
  assert.ok(!density.isError, density.content?.[0]?.text);
  assert.ok(density.spec.transform.some((t: any) => t.density === "value"));
  assert.ok((await svgOf(density)).includes("density"));
});

// A number axis starts at zero when the values reach or come near it, and follows the values
// when they don't. From zero, a stage of 230.1 to 230.9 m is a flat line.
test("make_chart starts an axis at zero only when the values come near it", async () => {
  const day = (i: number): string => `2024-06-${String(i + 1).padStart(2, "0")}`;
  const flow = await chart({ title: "Flow", data: await storeSeries([45, 480, 120, 60].map((v, i) => [day(i), v]), "discharge", "m3/s") });
  assert.equal(flow.spec.encoding.y.scale.zero, true);
  const stage = await chart({ title: "Stage", data: await storeSeries([230.1, 230.9, 230.4, 230.2].map((v, i) => [day(i), v]), "stage", "m") });
  assert.equal(stage.spec.encoding.y.scale.zero, false);
  const stageSvg = await svgOf(stage);
  assert.ok(stageSvg.includes(">230.5<") && !stageSvg.includes(">0<"), "the stage axis still starts at zero");
  const below = await chart({ title: "Depth", data: [{ t: 1, depth: -3.2 }, { t: 2, depth: 1.1 }], x: "t" });
  assert.equal(below.spec.encoding.y.scale.zero, true);
  // One value alone gives an axis nothing to follow.
  const single = await chart({ title: "Design flood", mark: "point", x: "T", data: [{ T: 100, q: 1486 }] });
  assert.equal(single.spec.encoding.y.scale.zero, true);
  // Bars are lengths from zero, whatever their values.
  const bars = await chart({ title: "Stage", mark: "bar", x: "day", data: [{ day: "Mon", stage: 230.1 }, { day: "Tue", stage: 230.9 }] });
  assert.equal(bars.spec.encoding.y.scale.zero, true);
  // The x of a scatter follows the same rule.
  const scatter = await chart({ title: "Rating", mark: "point", x: "stage", data: [{ stage: 230.1, q: 40 }, { stage: 230.9, q: 400 }] });
  assert.equal(scatter.spec.encoding.x.scale.zero, false);
});

// The chart draws the values it is given. A unit is a label the store was handed, and reading
// one to rescale a series would draw numbers nobody stored.
test("make_chart draws one quantity in two units as stored, each against its own axis", async () => {
  const day = (i: number): string => `2024-06-${String(i + 1).padStart(2, "0")}`;
  const stored = [353.147, 706.293, 1059.44];
  const observed = await storeSeries([10, 20, 30].map((v, i) => [day(i), v]), "discharge", "m3/s");
  const simulated = await storeSeries(stored.map((v, i) => [day(i), v]), "discharge", "ft3/s");
  const r = await chart({ title: "Observed and simulated", data: { observed, simulated } });
  assert.ok(!r.isError, r.content?.[0]?.text);
  assert.equal(r.spec.resolve.scale.y, "independent");
  assert.deepEqual(r.spec.data.values.filter((v: any) => v.series === "simulated").map((v: any) => v.value), stored);
  const svg = await svgOf(r);
  assert.ok(svg.includes("discharge (m3/s)") && svg.includes("discharge (ft3/s)"), "each axis is not titled with its own units");
  assert.ok(r.content[0].text.includes("simulated (right axis)"));
});

// A long line is thinned to the first, last, lowest and highest point in each pixel column,
// which is all the image can show of it.
test("make_chart draws a long line from a few thousand points, and the same picture", async () => {
  const n = 200_000;
  const points: [string, number | null][] = Array.from({ length: n }, (_, i) => {
    const v = 200 + 150 * Math.sin(i / 9000) + 40 * Math.sin(i / 37) + (i % 5003 === 0 ? 900 : 0);
    return [new Date(Date.UTC(1990, 0, 1) + i * 900_000).toISOString(), i >= 90_000 && i < 96_000 ? null : Number(v.toFixed(2))];
  });
  const r = await chart({ title: "Fifteen-minute flow", data: await storeSeries(points, "discharge", "m3/s") });
  assert.ok(!r.isError, r.content?.[0]?.text);
  const rows = r.spec.data.values;
  assert.ok(rows.length < 12_000, `${rows.length} rows were drawn`);
  assert.match(r.content[0].text, /drawn from [\d,]+ of 200,000 points/);
  // Everything that was left out or counted was counted on the whole series.
  assert.deepEqual(r.structuredContent.notDrawn, { missing: 6000 });
  const values = points.map((p) => p[1]).filter((v): v is number => v !== null);
  const kept = rows.map((v: any) => v.value).filter((v: any) => v !== null);
  const extent = (list: number[]): [number, number] => list.reduce(([lo, hi], v) => [Math.min(lo, v), Math.max(hi, v)], [Infinity, -Infinity]);
  assert.deepEqual(extent(kept), extent(values));
  assert.equal(rows[0].x, points[0][0]);
  assert.equal(rows[rows.length - 1].x, points[n - 1][0]);
  assert.ok(rows.some((v: any) => v.value === null), "the gap in the record was thinned away");

  // The same picture: draw the same spec with every point and compare the pixels. They differ
  // along the line's edge, by antialiasing; a pixel that is clearly another colour is rare.
  const full = { ...r.spec, data: { values: points.map(([x, value]) => ({ x, value, series: "discharge" })) } };
  const a = pixelsOf(await renderSvg(r.spec));
  const b = pixelsOf(await renderSvg(full));
  assert.equal(a.length, b.length);
  let differ = 0;
  for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 255) differ++;
  assert.ok(differ / (a.length / 4) < 0.005, `${differ} of ${a.length / 4} pixels differ from the chart of every point`);

  // A short series is drawn point for point, as before.
  const short = await chart({ title: "Short", data: await storeSeries(points.slice(0, 9000), "discharge", "m3/s") });
  assert.equal(short.spec.data.values.length, 9000);
  assert.ok(!/drawn from/.test(short.content[0].text));
});
