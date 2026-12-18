// make_chart — P-VIZ. Builds a Vega-Lite v6 spec and renders it on the server (lib/chart-render)
// to a PNG returned as MCP image content, which every client shows and the model can read;
// Claude Code and Claude Desktop don't draw Vega-Lite themselves. The spec and the SVG are
// stored as an artifact (provenance, and an interactive view later); the SVG is not, since
// the spec draws it again exactly. Stored series are read by handle, so their points never
// pass through the model.

import { z } from "zod";
import type { TopLevelSpec } from "vega-lite";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { shouldInline } from "@hydromcp/workspace-store";
import type { ServerContext } from "../context.ts";
import { resolvePayload, errorReply, type ReplyContent, type ToolReply } from "../lib/tool-io.ts";
import { CHART_FONT, drawnMarks, renderSvg, svgToPng } from "../lib/chart-render.ts";
import { editDistance } from "../catalog/suggest.ts";
import { isPairs, isRecords, isValues, isNumeric, columnsToRecords, columnsToPairs, type Row } from "../lib/layouts.ts";
import { seriesOfTable } from "../lib/table-series.ts";

/** Points a chart may plot. The PNG is the same size whatever the count; the limit is for what
 *  a chart costs the server. Every point is held in the stored spec (about 70 bytes each) and
 *  goes through Vega: measured 2026-10-05, a million points take 4 to 5 seconds, 70 MB of spec
 *  and about 2 GB of memory, and each is linear in the count. */
const MAX_POINTS = 1_000_000;
/** Stored series one chart joins, and columns it draws when `y` doesn't name them. */
const MAX_JOINED = 8;
/** Room for a category label before it is cut off. Vega's default (180) cuts ordinary station
 *  names, because text widths are estimated without a browser and the estimate runs wide. */
const CATEGORY_LABEL_LIMIT = 320;

/** The plot is this wide; a title or legend wider than it would stretch the image. */
const PLOT_WIDTH = 640;
/** Characters of title text that fit across the plot, at the title's size. */
const TITLE_LINE_CHARS = 60;

/** A title as lines that fit across the plot, broken between words. */
function titleLines(title: string): string | string[] {
  if (title.length <= TITLE_LINE_CHARS) return title;
  const lines: string[] = [];
  for (const word of title.split(/\s+/)) {
    const last = lines[lines.length - 1];
    if (last !== undefined && last.length + 1 + word.length <= TITLE_LINE_CHARS) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

/** How many legend entries fit in a row above the plot, from the longest label. Text widths
 *  are estimated without a browser, so this is too. */
const legendColumns = (labels: unknown[]): number => Math.max(1, Math.floor(PLOT_WIDTH / (Math.max(...labels.map((l) => String(l).length)) * 7 + 40)));

/** A histogram's bin count is chosen up to this; Vega-Lite's default (10) is coarse for a flow record. */
const HISTOGRAM_MAX_BINS = 30;

/** Marks a single series can take, so several can share a chart. */
const MARKS = ["line", "point", "bar"] as const;
/** Every chart kind: the series marks, plus the kinds that take over the whole chart. */
const CHART_KINDS = [...MARKS, "pie", "boxplot", "histogram", "density"] as const;
type Mark = (typeof MARKS)[number];
type ChartKind = (typeof CHART_KINDS)[number];
type Side = "left" | "right";
type XType = "quantitative" | "temporal" | "ordinal";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** One plotted series: its legend name, how it is drawn, and the value axis it is read against. */
interface Series {
  name: string;
  mark: Mark;
  axis: Side;
  quantity?: string;
  units?: string;
}

/** Everything the spec is built from, with the defaults already resolved. */
interface ChartPlan {
  kind: ChartKind;
  title: string;
  /** The rows the spec draws. Their fields are the tool's own (`x`, `value`, `series`, `color`,
   *  `size`), never the caller's: a caller's field name can hold a dot, which
   *  Vega reads as a path into the record, or be one of these names. */
  rows: Row[];
  series: Series[];
  /** The x field, or the field a pie's slices and a boxplot's boxes are named by. */
  xField: "x" | "series";
  xType: XType;
  xTitle: string | null;
  /** Order of the x categories when it isn't the order of the rows. */
  xSort?: string[];
  xLog: boolean;
  yLog: boolean;
  /** Whether each number axis starts at zero (`startsAtZero`). */
  zero: { x: boolean; left: boolean; right: boolean };
  /** The x values are years, to be written 2010 and not 2,010. */
  xYears: boolean;
  yTitle: string;
  y2Title: string;
  horizontal: boolean;
  stacked: boolean;
  /** Rows carry a `color` category that colours them, in place of the series. */
  colored: boolean;
  /** Rows carry a `size` number that sizes points. */
  sized: boolean;
  sizeTitle?: string;
}

// Data arrives by rows or by columns, and callers don't always send the layout a tool asks for.
// Both are taken and columns are turned into rows here. The tool description asks for rows only.
// The layouts and their conversions are in lib/layouts.ts.

/** Inline data as records, whatever layout it came in: columns, the [time, value] pairs a
 *  timeseries tool returns inline, or a list of values. Anything else is returned as it is. */
function inlineRecords(v: unknown): unknown {
  const table = columnsToRecords(v);
  if (table) return table;
  if (isValues(v)) return v.map((value, i) => ({ index: i + 1, value }));
  if (!isPairs(v) || !v.every((p) => Array.isArray(p) && p.length >= 2)) return v;
  return (columnsToPairs(v) ?? v).map((p) => ({ time: p[0], value: p[p.length - 1] }));
}

const ISO_DATE = /^\d{4}-\d{2}(-\d{2})?([T ]\d{2}:\d{2}\S*)?$/;
const NO_ZONE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;

/** A timestamp for a UTC time axis. One with no zone is taken as written (JavaScript would read
 *  it in the server's zone, so the same call drew differently on different hosts); one with a
 *  zone or offset keeps its instant and is shown in UTC. */
const asUtc = (t: unknown): unknown => {
  const m = typeof t === "string" ? NO_ZONE.exec(t) : null;
  return m ? `${m[1]}T${m[2]}Z` : t;
};

/** Why a value is not on the chart. The reply counts values by reason; it doesn't list them. */
const NOT_DRAWN = {
  missing: "missing",
  text: "not a number",
  log: "zero or negative on a log scale",
  noX: "with no x",
  badX: "with an x the axis can't place",
  logX: "with x zero or negative on a log scale",
  size: "with no number to size by",
} as const;
type Reason = keyof typeof NOT_DRAWN;
/** The reasons that are a fault in the request or the data, not an ordinary gap. */
const FAULTS: Reason[] = ["text", "log", "badX", "logX", "size"];

/** A value of a `time` column that is a time: text a date can be read from (a year alone
 *  counts), or a number large enough to be milliseconds since 1970 and not a step count. */
const isTime = (v: unknown): boolean =>
  typeof v === "number" ? Math.abs(v) >= 1e11 : typeof v === "string" && !Number.isNaN(new Date(asUtc(v) as string).getTime());

/** The x type a record field's values call for: numbers, ISO dates, or categories. */
function inferXType(values: unknown[]): XType {
  if (values.every(isNumeric)) return "quantitative";
  if (values.every((v) => typeof v === "string" && ISO_DATE.test(v))) return "temporal";
  return "ordinal";
}

/** What the series on one value axis have in common: "discharge (m3/s)", or the units alone. */
function sharedTitle(series: Series[]): string | undefined {
  const quantity = new Set(series.map((s) => s.quantity)).size === 1 ? series[0]?.quantity : undefined;
  const units = new Set(series.map((s) => s.units)).size === 1 ? series[0]?.units : undefined;
  return quantity ? `${quantity}${units ? ` (${units})` : ""}` : units;
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const HOURS = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`);

/** The calendar periods a date can be grouped by, read in UTC as the time axis is. A period
 *  with a cycle (the months of a year, the hours of a day) is drawn in the order of its cycle,
 *  starting from the first one in the record and wrapping round. One rule then gives a water
 *  year from a record that starts in October and a day that starts at 06:00, with nothing
 *  special about either. A period with no cycle (the year) is drawn in ascending order. */
const PERIODS: Record<string, { cycle?: string[]; of: (d: Date) => string }> = {
  year: { of: (d) => String(d.getUTCFullYear()) },
  month: { cycle: MONTHS, of: (d) => MONTHS[d.getUTCMonth()] },
  weekday: { cycle: WEEKDAYS, of: (d) => WEEKDAYS[(d.getUTCDay() + 6) % 7] },
  hour: { cycle: HOURS, of: (d) => HOURS[d.getUTCHours()] },
};

/** The group a timestamp falls in, or undefined if it is not a date. */
function periodOf(t: unknown, period: string): string | undefined {
  const d = new Date(asUtc(t) as string | number);
  return Number.isNaN(d.getTime()) ? undefined : PERIODS[period].of(d);
}

/** Whether a number axis should start at zero: when the values reach zero, or come near it
 *  (the smallest magnitude under half the largest). A discharge of 45 to 480 keeps its zero.
 *  A stage of 230.1 to 230.9 does not: from zero it would draw as a flat line. */
function startsAtZero(values: Iterable<unknown>): boolean {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (typeof v !== "number") continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  // No values, or one value alone: nothing to follow, so the axis keeps its zero.
  if (lo >= hi || (lo <= 0 && hi >= 0)) return true;
  return Math.min(Math.abs(lo), Math.abs(hi)) < 0.5 * Math.max(Math.abs(lo), Math.abs(hi));
}

/** Columns a long line is thinned to: two for each pixel across the plot at the size the PNG
 *  is drawn. Measured on a 200,000-point line, finer columns than this changed little. */
const DEVICE_COLUMNS = PLOT_WIDTH * 4;

/**
 * Thins long lines to what the image can show. A line of a million points crosses each pixel
 * column hundreds of times, and what reaches the image is the span it covered there. So each
 * column keeps its first, last, lowest and highest point. Against the chart of every point,
 * about 0.3% of pixels are clearly different, all along the edge of the line; peaks, troughs
 * and gaps are all kept.
 * Only lines on a number or time axis are thinned; points, bars and the kinds that count
 * values need every one.
 */
function thinLines(rows: Row[], lines: Set<string>, position: (x: unknown) => number): { rows: Row[]; drawn: number; of: number } {
  const groups = new Map<string, Row[]>();
  const out: Row[] = [];
  for (const r of rows) {
    if (!lines.has(r.series as string)) {
      out.push(r);
      continue;
    }
    const key = JSON.stringify([r.series, r.color ?? null]);
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  let drawn = 0;
  let of = 0;
  for (const group of groups.values()) {
    if (group.length <= 4 * DEVICE_COLUMNS) {
      out.push(...group);
      continue;
    }
    of += group.length;
    const at = group.map((r) => position(r.x));
    const order = group.map((_, i) => i).sort((a, b) => at[a] - at[b]);
    const lo = at[order[0]];
    const span = at[order[order.length - 1]] - lo || 1;
    const before = out.length;
    // The points kept from the column being filled: first, last, lowest, highest.
    let column = -1;
    let kept: number[] = [];
    let inGap = false;
    const flush = (): void => {
      for (const i of [...new Set(kept)].sort((a, b) => at[a] - at[b])) out.push(group[i]);
      kept = [];
    };
    for (const i of order) {
      const value = group[i].value as number | null;
      if (value === null) {
        // One row for a run of missing values is enough to break the line.
        if (!inGap) {
          flush();
          out.push(group[i]);
          column = -1;
        }
        inGap = true;
        continue;
      }
      inGap = false;
      const c = Math.min(DEVICE_COLUMNS - 1, Math.floor(((at[i] - lo) / span) * DEVICE_COLUMNS));
      if (c !== column) {
        flush();
        column = c;
        kept = [i, i, i, i];
        continue;
      }
      kept[1] = i;
      if (value < (group[kept[2]].value as number)) kept[2] = i;
      if (value > (group[kept[3]].value as number)) kept[3] = i;
    }
    flush();
    drawn += out.length - before;
  }
  return { rows: out, drawn, of };
}

/** A field's distinct values in the order the rows give them. Categories and legends are
 *  ordered with this list: left to itself Vega-Lite sorts alphabetically, and in a layered chart
 *  it takes the order from whichever layer it meets first, which may not hold every category. */
const inRowOrder = (rows: Row[], field: string): unknown[] => [...new Set(rows.map((r) => r[field]).filter((v) => v != null))];

/** Drops rows with no number to count, which would otherwise land in a bin of their own. */
const NUMERIC_VALUES = { filter: "isValid(datum.value) && isFinite(+datum.value)" };

/** A pie: one slice per record in record order, sized by the one y-field, labelled with its share. */
function pieBody(p: ChartPlan) {
  const slices = inRowOrder(p.rows, p.xField);
  return {
    transform: [
      NUMERIC_VALUES,
      { window: [{ op: "row_number", as: "slice" }] },
      { joinaggregate: [{ op: "sum", field: "value", as: "total" }] },
      { calculate: "datum.value / datum.total", as: "share" },
    ],
    encoding: {
      theta: { field: "value", type: "quantitative", stack: true },
      order: { field: "slice", type: "quantitative" },
    },
    layer: [
      {
        mark: { type: "arc", outerRadius: 125 },
        encoding: { color: { field: p.xField, type: "nominal", title: p.xTitle, scale: { domain: slices }, legend: { labelLimit: CATEGORY_LABEL_LIMIT } } },
      },
      {
        mark: { type: "text", radius: 143 },
        encoding: { detail: { field: p.xField, type: "nominal" }, text: { field: "share", type: "quantitative", format: ".0%" } },
      },
    ],
    view: { stroke: null },
    // Narrower than the other charts, so the legend sits beside the pie.
    width: 320,
  };
}

/** A boxplot, one box per x category: quartiles and median (Vega's q1/median/q3), whiskers to
 *  the furthest value within 1.5 × IQR of the box (Tukey), values beyond drawn as points. */
function boxplotBody(p: ChartPlan) {
  const [categoryChannel, valueChannel] = p.horizontal ? ["y", "x"] : ["x", "y"];
  return {
    // Rows with no group would get a box named "null". (Vega-Lite's own `valid` test is for
    // numbers and would drop every text category.)
    transform: [{ filter: `isValid(datum[${JSON.stringify(p.xField)}])` }],
    mark: { type: "boxplot", extent: 1.5 },
    encoding: {
      [categoryChannel]: { field: p.xField, type: "ordinal", title: p.xTitle, sort: p.xSort ?? inRowOrder(p.rows, p.xField), axis: { labelLimit: CATEGORY_LABEL_LIMIT } },
      [valueChannel]: { field: "value", type: "quantitative", title: p.yTitle, scale: p.yLog ? { type: "log" } : { zero: false } },
    },
  };
}

/** A histogram (counts in equal-width bins) or a density curve (Vega's kernel density estimate:
 *  Gaussian kernel, bandwidth by Scott's rule) of each series' values. Several series overlap,
 *  see-through. The values run along x; y is the count or the density. */
function distributionBody(p: ChartPlan) {
  const names = p.series.map((s) => s.name);
  const color = { field: "series", type: "nominal", title: null, scale: { domain: names }, legend: names.length > 1 ? { orient: "top", columns: legendColumns(names) } : null };
  if (p.kind === "histogram") {
    return {
      transform: [NUMERIC_VALUES],
      mark: { type: "bar", opacity: names.length > 1 ? 0.6 : 1 },
      encoding: {
        x: { field: "value", type: "quantitative", bin: { maxbins: HISTOGRAM_MAX_BINS }, title: p.xTitle },
        y: { aggregate: "count", type: "quantitative", stack: null, title: p.yTitle },
        color,
      },
    };
  }
  return {
    transform: [NUMERIC_VALUES, { density: "value", groupby: ["series"], as: ["value", "density"] }],
    mark: { type: "area", opacity: 0.3, line: true },
    encoding: {
      x: { field: "value", type: "quantitative", title: p.xTitle },
      y: { field: "density", type: "quantitative", stack: null, title: p.yTitle },
      color,
    },
  };
}

/** Line, point and bar series on shared axes. One mark on one axis is a single view; mixed
 *  marks become layers, and a right-hand axis becomes two layer groups with independent value scales. */
function xyBody(p: ChartPlan) {
  const discrete = p.xType === "ordinal";
  const [categoryChannel, valueChannel, offsetChannel] = p.horizontal ? ["y", "x", "yOffset"] : ["x", "y", "xOffset"];
  // A line marks its points when there are few of them, unless another series is drawn as
  // points: then the markers would pass for data.
  const lineMarkers = p.rows.length / p.series.length <= 60 && !p.series.some((s) => s.mark === "point");
  // Colour tells the series apart, or the categories of the `color` column. The domain is given so the
  // legend keeps the caller's order; Vega-Lite would sort it alphabetically.
  const colorBy = p.colored ? "color" : "series";
  const colors = p.colored ? inRowOrder(p.rows, "color") : p.series.map((s) => s.name);
  const category = {
    field: p.xField,
    type: p.xType,
    title: p.xTitle,
    // A time axis is in UTC, so the chart doesn't depend on the server's time zone.
    scale: p.xLog ? { type: "log" } : p.xType === "temporal" ? { type: "utc" } : p.xType === "quantitative" ? { zero: p.zero.x } : undefined,
    // Categories stay in record order (months, upstream to downstream), not alphabetical.
    ...(discrete ? { sort: inRowOrder(p.rows, p.xField), axis: { labelLimit: CATEGORY_LABEL_LIMIT } } : {}),
    ...(p.xYears ? { axis: { format: "d" } } : {}),
  };
  const color = {
    field: colorBy,
    type: "nominal",
    title: null,
    scale: { domain: colors },
    // One series needs no legend; several get one above the plot, where its width (estimated,
    // since there is no browser to measure text) can't push it off the right edge.
    legend: colors.length > 1 ? { orient: "top", columns: legendColumns(colors) } : null,
  };

  const view = (side: Side, mark: Mark, names: string[]) => {
    // Several bars at one x sit side by side. That needs a category axis; on a continuous one
    // they overlap instead, see-through, since stacking would add series that aren't parts of a sum.
    const sideBySide = mark === "bar" && !p.stacked && (p.colored ? colors.length : names.length) > 1;
    return {
      mark:
        mark === "line"
          ? { type: "line", point: lineMarkers }
          : sideBySide && !discrete
            ? { type: "bar", opacity: 0.6 }
            : { type: mark },
      encoding: {
        [categoryChannel]: category,
        [valueChannel]: {
          field: "value",
          type: "quantitative",
          title: side === "left" ? p.yTitle : p.y2Title,
          scale: side === "left" && p.yLog ? { type: "log" } : { zero: p.zero[side] },
          ...(sideBySide && !discrete ? { stack: null } : {}),
          ...(side === "right" ? { axis: { orient: p.horizontal ? "top" : "right", grid: false } } : {}),
        },
        color,
        ...(sideBySide && discrete ? { [offsetChannel]: { field: colorBy, type: "nominal", sort: p.colored ? colors : names } } : {}),
        ...(mark === "point" && p.sized ? { size: { field: "size", type: "quantitative", title: p.sizeTitle, legend: { orient: "top" } } } : {}),
      },
    };
  };

  // One group per axis and mark, drawn bars first so lines and points stay on top.
  const groups: { side: Side; mark: Mark; names: string[] }[] = [];
  for (const side of ["left", "right"] as const) {
    for (const mark of ["bar", "line", "point"] as const) {
      const names = p.series.filter((s) => s.axis === side && s.mark === mark).map((s) => s.name);
      if (names.length) groups.push({ side, mark, names });
    }
  }
  const layerOf = (g: (typeof groups)[number]) => ({
    transform: [{ filter: { field: "series", oneOf: g.names } }],
    ...view(g.side, g.mark, g.names),
  });
  const sideOf = (side: Side) => {
    const layers = groups.filter((g) => g.side === side).map(layerOf);
    return layers.length === 1 ? layers[0] : { layer: layers };
  };
  return groups.length === 1
    ? view(groups[0].side, groups[0].mark, groups[0].names)
    : groups.some((g) => g.side === "right")
      ? { layer: [sideOf("left"), sideOf("right")], resolve: { scale: { [valueChannel]: "independent" } } }
      : { layer: groups.map(layerOf) };
}

/** The Vega-Lite spec for a plan. */
function buildSpec(p: ChartPlan): TopLevelSpec {
  const body: Record<string, unknown> =
    p.kind === "pie" ? pieBody(p) : p.kind === "boxplot" ? boxplotBody(p) : p.kind === "histogram" || p.kind === "density" ? distributionBody(p) : xyBody(p);
  return {
    $schema: "https://vega.github.io/schema/vega-lite/v6.json",
    title: titleLines(p.title),
    width: PLOT_WIDTH,
    height: 320,
    config: { font: CHART_FONT },
    data: { values: p.rows },
    ...body,
  } as unknown as TopLevelSpec;
}

/** The one thing the tool charts. Whatever the input, it is read into a table: rows of named
 *  columns. A stored timeseries is a table with a `time` column and one value column, which
 *  carries the series' quantity and units. */
interface Table {
  rows: Row[];
  /** Column names, in order. */
  names: string[];
  /** What is known of a column beyond its name: only stored timeseries say. */
  described: Map<string, { quantity?: string; units?: string }>;
  /** The column that is x when the call names none: a `time` column, which every timeseries
   *  has, or the `index` of values that have no times. */
  defaultX?: "time" | "index";
  /** Rows were joined from series that don't share every time, so a row may lack a column. */
  sparse: boolean;
  handles: string[];
}

function recordsTable(rows: Row[], described: Table["described"], handles: string[]): Table {
  const names = [...new Set(rows.slice(0, 1000).flatMap((r) => Object.keys(r)))];
  return { rows, names, described, defaultX: names.includes("time") ? "time" : names.includes("index") ? "index" : undefined, sparse: false, handles };
}

/** Reads `data` into a table. Throws with what to do when the input isn't one. */
async function readTable(ctx: ServerContext, data: string | Record<string, string> | Row[], notes: string[]): Promise<Table> {
  if (Array.isArray(data)) {
    return recordsTable(data, new Map(), []);
  }
  const sources: [label: string | undefined, handle: string][] = typeof data === "string" ? [[undefined, data]] : Object.entries(data);
  if (sources.length === 0) throw new Error("`data` names no stored input.");
  if (sources.length > MAX_JOINED) throw new Error(`\`data\` names ${sources.length} stored series, and one chart joins up to ${MAX_JOINED}.`);
  const series: { name: string; pairs: unknown[][] }[] = [];
  const described: Table["described"] = new Map();
  let defaultX: Table["defaultX"];
  for (const [i, [label, handle]] of sources.entries()) {
    const held = await resolvePayload(ctx, { handle });
    let payload = columnsToRecords(held) ?? (isPairs(held) ? columnsToPairs(held) : undefined) ?? held;
    if (payload !== held) notes.push(`${handle} is stored by columns and was read as rows.`);
    // Values stored with no times (a model run on inline rainfall) are a series against their
    // position, counted from 1.
    const bare = isValues(payload);
    if (bare) payload = (payload as unknown[]).map((v, at) => [at + 1, v]);
    /** For a table read as a series: the column its values are from. */
    let column: string | undefined;
    if (!isPairs(payload)) {
      if (!isRecords(payload)) throw new Error(`${handle} is not a timeseries of [time, value] pairs, a list of values or a table of records, so it can't be charted.`);
      if (sources.length === 1) return recordsTable(payload, described, [handle]);
      // Several stored inputs are joined on time: a table among them is read as the series it
      // is, its time column and its one column of numbers.
      const one = seriesOfTable(payload);
      if (!one || "problem" in one || !one.time) {
        throw new Error(`${handle} is a table that is not one series${one && "problem" in one ? ` (${one.problem})` : ""}. Several stored inputs are joined on time, so each has to be a timeseries, or a table with a time column and one column of numbers.`);
      }
      notes.push(`${handle} is a table and was read as a series: its columns ${one.time} and ${one.value}.`);
      payload = one.data as unknown[][];
      column = one.value;
    }
    if (defaultX && defaultX !== (bare ? "index" : "time")) throw new Error("A series with times and one without can't be joined: there is nothing to match them on.");
    defaultX = bare ? "index" : "time";
    const d = await ctx.store.getDescriptor(handle);
    // Two series measuring the same thing would otherwise land in one column.
    let name = label ?? d.standard_name ?? column ?? "value";
    if (name === "time" || name === "index" || series.some((s) => s.name === name)) name = `${name} ${i + 1}`;
    series.push({ name, pairs: payload as unknown[][] });
    described.set(name, { quantity: d.standard_name ?? undefined, units: d.units ?? undefined });
  }
  const points = series.reduce((n, s) => n + s.pairs.length, 0);
  if (points > MAX_POINTS) throw new Error(tooManyPoints(points));
  const key = defaultX!;
  const table = { names: [key, ...series.map((s) => s.name)], described, defaultX, handles: sources.map((s) => s[1]) };
  if (series.length === 1) {
    const [{ name, pairs }] = series;
    return { ...table, rows: pairs.map((p) => ({ [key]: p[0], [name]: p[p.length - 1] })), sparse: false };
  }
  // Join on the instant where the times parse, so "2024-06-01" meets "2024-06-01T00:00Z"; a
  // series has no column in a row for a time it doesn't hold.
  const byTime = new Map<string | number, Row>();
  for (const { name, pairs } of series) {
    for (const p of pairs) {
      const instant = key === "index" ? (p[0] as number) : new Date(asUtc(p[0]) as string | number).getTime();
      const at = Number.isNaN(instant) ? String(p[0]) : instant;
      let row = byTime.get(at);
      if (!row) byTime.set(at, (row = { [key]: p[0] }));
      row[name] = p[p.length - 1];
    }
  }
  const keys = [...byTime.keys()];
  if (keys.every((k) => typeof k === "number")) (keys as number[]).sort((a, b) => a - b);
  return { ...table, rows: keys.map((k) => byTime.get(k)!), sparse: true };
}

const tooManyPoints = (points: number): string =>
  `${points.toLocaleString("en-US")} points is more than one chart draws (${MAX_POINTS.toLocaleString("en-US")}). ` +
  "Reduce the data first: aggregate it (hydromcp:series.annualExtrema gives one value per year, for one) or chart a part of it.";

const ARGUMENTS = {
  title: z.string().describe("Chart title."),
  data: z
    .preprocess(
      inlineRecords,
      z.union([z.string(), z.record(z.string()), z.array(z.record(z.union([z.string(), z.number(), z.null()])))])
    )
    .describe(
      "The table to chart, one of: the handle of a stored timeseries or table (read on the server, so its points " +
        "don't pass through the conversation); several stored timeseries as {label: handle}, joined on time into " +
        "one column each; or inline records, e.g. [{T:100, fitted:9500, empirical:9100}, ...]. A stored " +
        "timeseries is a table with a `time` column and one value column."
    ),
  x: z.string().optional().describe("Column for the x axis: numbers, dates or categories. Default: `time`, for stored timeseries."),
  // One name as well as a list: models given only the list wrote `"y": lat`, which no client can
  // parse (6 times in 26 sessions of the evaluation of 2026-10-08).
  y: z
    .union([z.string(), z.array(z.string()).min(1)])
    .transform((v) => (typeof v === "string" ? [v] : v))
    .optional()
    .describe("Columns to draw, one series each. Default: the stored series, or a table's one numeric column."),
  mark: z
    .union([z.enum(CHART_KINDS), z.record(z.enum(MARKS))])
    .default("line")
    .describe(
      "The kind of chart: line, point (a scatter), bar, pie (slices named by `x`, sized by one `y`), boxplot (one box " +
        "per `x` category, or per series), histogram or density (the spread of each `y`; `x` unused). Or a mark for " +
        "each series, e.g. {precipitation:'bar', observed:'point'}; a series not named is a line."
    ),
  groupBy: z.enum(["year", "month", "weekday", "hour"]).optional().describe("Boxplot: one box per year, month, weekday or hour of a date `x`."),
  horizontal: z.boolean().default(false).describe("Turn the chart on its side: bars and boxes run across, `x` down the left."),
  stacked: z.boolean().default(false).describe("Stack several series of bars at one x, as parts of a total. Default: side by side."),
  color: z.string().optional().describe("Column of categories to color by, with a legend, e.g. station. For a single `y`."),
  size: z.string().optional().describe("Numeric column that sizes points, with a legend."),
  log: z.array(z.enum(["x", "y"])).default([]).describe("Axes on a log scale, e.g. ['x'] for return periods."),
  rightAxis: z
    .array(z.string())
    .optional()
    .describe("Series read against a second value axis, on the right. Default: of stored series in two units, those in the second."),
  labels: z
    .object({ x: z.string().optional(), y: z.string().optional(), y2: z.string().optional(), size: z.string().optional() })
    .strict()
    .optional()
    .describe("Titles in place of the defaults, which are the column names or a stored series' quantity and units. y2 is the right axis."),
  session: z.string().optional(),
};

/** What to say about an argument the tool doesn't have, with the one it most likely meant. */
function unknownArgument(name: string): string {
  const [nearest] = Object.keys(ARGUMENTS)
    .map((known) => ({ known, distance: editDistance(name.toLowerCase(), known.toLowerCase()) }))
    .filter((c) => c.distance <= Math.max(2, Math.floor(c.known.length / 3)))
    .sort((a, b) => a.distance - b.distance);
  return `make_chart has no argument "${name}".${nearest ? ` Did you mean "${nearest.known}"?` : ""}`;
}

// An argument the tool doesn't have is an error. Left to the default it would be dropped
// without a word, and the chart drawn without what it asked for.
const INPUT = z
  .object(ARGUMENTS, {
    errorMap: (issue, ctx) => ({ message: issue.code === "unrecognized_keys" ? issue.keys.map(unknownArgument).join(" ") : ctx.defaultError }),
  })
  .strict();

export function registerChart(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "make_chart",
    {
      title: "Make a chart",
      description:
        "Draw a chart from a table and return it as a PNG image, rendered on the server. The table is a stored " +
        "timeseries or table, several stored timeseries joined on time, or inline records; `x` and `y` name its " +
        "columns. Line, point and bar series can be mixed and can use a second value axis; there are also pie, " +
        "boxplot, histogram and density charts. Values a chart can't show are left out and counted in the reply. " +
        "The Vega-Lite spec and the SVG are stored as artifacts. Prefer this over " +
        "invoke_analysis_function/run_hydrolang_code for visualization. A raster or vector goes on a map: make_map.",
      inputSchema: INPUT,
    },
    async (a): Promise<ToolReply> => {
      const t0 = Date.now();
      const kind: ChartKind = typeof a.mark === "string" ? a.mark : "line";
      // Line, point and bar share axes and can be mixed; the other kinds take the whole chart.
      const xy = (MARKS as readonly string[]).includes(kind);
      const baseMark: Mark = xy ? (kind as Mark) : "bar";
      const marks: Record<string, Mark> = typeof a.mark === "string" ? {} : a.mark;
      const xLog = a.log.includes("x");
      const yLog = a.log.includes("y");
      /** What the tool decided for the caller, said in the reply so a wrong guess can be seen. */
      const notes: string[] = [];
      /** What the caller should look at: the chart is drawn, but not all of what was asked for. */
      const warnings: string[] = [];

      let table: Table;
      try {
        table = await readTable(ctx, a.data, notes);
      } catch (e) {
        return errorReply((e as Error).message);
      }
      const records = table.rows;
      const columns = `Columns: ${table.names.join(", ") || "none"}.`;

      // Which column is x, and which are drawn. A boxplot uses x only when asked to group by
      // it; a histogram or density has no use for one.
      const xName = kind === "histogram" || kind === "density" || (kind === "boxplot" && !a.x && !a.groupBy) ? undefined : a.x ?? table.defaultX;
      if (kind === "pie" && !a.x) return errorReply("A pie needs `x` (the column of slice names) and one `y` (the slice sizes).");
      if (!xName && (xy || a.groupBy)) return errorReply(`Name the \`x\` column. ${columns}`);
      for (const c of [xName, a.color, a.size, ...(a.y ?? [])]) {
        if (c && !records.some((r) => r[c] != null)) return errorReply(`The table has no "${c}" column. ${columns}`);
      }
      const taken = new Set([xName ?? table.defaultX, a.color, a.size]);
      const numeric = table.names.filter((n) => !taken.has(n) && records.some((r) => isNumeric(r[n])));
      // Stored series are all drawn: the call chose each one. Of a table's columns the tool can
      // only pick when there is one; drawing every numeric column puts an id, a probability or
      // a second quantity on the same axis as the one that was meant.
      if (!a.y && table.described.size === 0 && numeric.length > 1) {
        return errorReply(`Name the columns to draw in \`y\`. Numeric columns: ${numeric.join(", ")}.`);
      }
      const yNames = a.y ?? numeric;
      if (yNames.length === 0) return errorReply(`The table has no numeric column to draw. ${columns}`);
      if (new Set(yNames).size < yNames.length) return errorReply("`y` names a column twice.");
      for (const n of yNames) {
        if (!records.some((r) => isNumeric(r[n]))) return errorReply(`"${n}" has no numeric values, so there is nothing to plot. ${columns}`);
      }
      for (const [arg, named] of [["mark", Object.keys(marks)], ["rightAxis", a.rightAxis ?? []]] as const) {
        const stray = named.find((n) => !yNames.includes(n));
        if (stray) return errorReply(`\`${arg}\` names "${stray}", which is not a series drawn. Series: ${yNames.join(", ")}.`);
      }
      if (records.length * yNames.length > MAX_POINTS) return errorReply(tooManyPoints(records.length * yNames.length));

      const plotted: Series[] = yNames.map((name) => ({
        name,
        mark: marks[name] ?? baseMark,
        axis: a.rightAxis?.includes(name) ? "right" : "left",
        ...table.described.get(name),
      }));

      // Refuse what the request can't mean: a kind of chart used with what it doesn't take.
      const units = [...new Set(plotted.map((p) => p.units).filter((u): u is string => !!u))];
      if (a.color && plotted.length > 1) {
        return errorReply("`color` colors one series by a category; several are already told apart by color. Use one `y`, or leave `color` out.");
      }
      if (a.size && !plotted.some((p) => p.mark === "point")) return errorReply("`size` sizes points; set `mark` to 'point'.");
      if (a.groupBy && kind !== "boxplot") return errorReply("`groupBy` gives a boxplot one box per period of a date `x`; it does nothing for other marks.");
      if (!xy) {
        if (a.color || a.size) return errorReply("`color` and `size` apply to line, point and bar charts.");
        if (kind === "boxplot" ? xLog : xLog || yLog) {
          return errorReply(kind === "boxplot" ? "A boxplot's x is its groups, so it has no log x. Its y can be log." : `A ${kind} is drawn on linear scales; leave \`log\` out.`);
        }
        if (units.length > 1) {
          return errorReply(`These series are in different units (${units.join(", ")}), and a ${kind} has one value axis. Chart them separately.`);
        }
        if (a.rightAxis?.length) return errorReply(`A ${kind} has one value axis; leave \`rightAxis\` out.`);
      }
      if (kind === "pie") {
        if (plotted.length !== 1) return errorReply("A pie needs `x` (the column of slice names) and one `y` (the slice sizes).");
        if (records.some((r) => isNumeric(r[plotted[0].name]) && Number(r[plotted[0].name]) < 0)) {
          return errorReply(`A pie shows shares of a total, and "${plotted[0].name}" has negative values.`);
        }
      }
      if (kind === "boxplot" && plotted.length > 1 && xName) {
        return errorReply(`A boxplot grouped by ${a.groupBy ?? "`x`"} takes one series. Leave the grouping out to get one box per series.`);
      }
      // Different units can't share an axis: the second unit moves to the right-hand one.
      if (xy && !a.rightAxis) {
        if (units.length > 2) {
          return errorReply(
            `These series are in ${units.length} different units (${units.join(", ")}), and a chart has two value axes. ` +
              "Chart them separately, or name in `rightAxis` the ones that share the right axis."
          );
        }
        if (units.length === 2) for (const p of plotted) if (p.units === units[1]) p.axis = "right";
      }
      if (!plotted.some((p) => p.axis === "left")) for (const p of plotted) p.axis = "left";

      // How x is read: a time column and ISO dates as time, numbers as numbers, other text as
      // categories. Bars and boxes stand on categories, so a number under them (a year, a
      // class) is a category too.
      let xType: XType = "ordinal";
      if (xy) {
        const xs = records.map((r) => r[xName!]).filter((v) => v != null && v !== "");
        xType = xLog ? "quantitative" : xName === "time" && xs.every(isTime) ? "temporal" : inferXType(xs);
        if (xType === "quantitative" && !xLog && plotted.some((p) => p.mark === "bar")) xType = "ordinal";
        const text = xType === "quantitative" ? xs.find((v) => !isNumeric(v)) : undefined;
        if (text !== undefined) return errorReply(`"${xName}" holds text (e.g. ${JSON.stringify(text)}), which a log x axis can't place. Leave x out of \`log\`.`);
      }

      // Build the rows the chart draws, under the tool's own field names: one row per record
      // and series. A value the chart can't show is left out and counted by reason: Vega would
      // drop it without saying, or, for a zero on a log scale, wreck the whole axis.
      const notDrawn = new Map<Reason, number>();
      const leftOut = (reason: Reason): undefined => void notDrawn.set(reason, (notDrawn.get(reason) ?? 0) + 1);
      const onLog = (s: Series): boolean => yLog && (xy ? s.axis === "left" : kind === "boxplot");
      /** The number in a cell, or null with the reason counted. A null stays in the rows, so a line breaks there. */
      const numberOf = (v: unknown, s: Series): number | null => {
        if (v == null || v === "" || (typeof v === "number" && !Number.isFinite(v))) return leftOut("missing") ?? null;
        if (!isNumeric(v)) return leftOut("text") ?? null;
        const n = Number(v);
        return onLog(s) && n <= 0 ? leftOut("log") ?? null : n;
      };
      /** An x as the axis reads it, or undefined with the reason counted. */
      const xOf = (v: unknown): unknown => {
        if (v == null || v === "") return leftOut("noX");
        // One box per period: the group is named here, from the date.
        if (a.groupBy) return periodOf(v, a.groupBy) ?? leftOut("badX");
        if (!xy) return v;
        if (xType === "temporal") {
          const t = asUtc(v);
          return Number.isNaN(new Date(t as string | number).getTime()) ? leftOut("badX") : t;
        }
        if (xType === "quantitative") {
          if (!isNumeric(v)) return leftOut("badX");
          return xLog && Number(v) <= 0 ? leftOut("logX") : Number(v);
        }
        return v;
      };
      let rows: Row[] = [];
      for (const r of records) {
        const row: Row = {};
        if (xName) {
          const x = xOf(r[xName]);
          if (x === undefined) continue;
          row.x = x;
        }
        if (a.color) row.color = r[a.color] ?? null;
        for (const s of plotted) {
          // A joined series has nothing at a time it doesn't hold; that is not a gap in it.
          if (table.sparse && !(s.name in r)) continue;
          const value = numberOf(r[s.name], s);
          if (a.size && s.mark === "point") {
            if (!isNumeric(r[a.size])) {
              if (value !== null) leftOut("size");
              continue;
            }
            rows.push({ ...row, value, series: s.name, size: Number(r[a.size]) });
          } else {
            rows.push({ ...row, value, series: s.name });
          }
        }
      }

      const counts = (Object.keys(NOT_DRAWN) as Reason[]).filter((r) => notDrawn.has(r));
      const notDrawnText = counts.length ? `Values not drawn: ${counts.map((r) => `${notDrawn.get(r)} ${NOT_DRAWN[r]}`).join(", ")}.` : undefined;
      if (!rows.some((r) => r.value !== null)) return errorReply(`There is nothing to draw. ${notDrawnText ?? "The table has no rows."}`);
      if (notDrawnText) (counts.some((r) => FAULTS.includes(r)) ? warnings : notes).push(notDrawnText);

      // A line joins its points in x order, so an x that occurs twice in one line sends it back
      // on itself: the mark of several groups in one column, or of a series stored twice.
      if (xy) {
        const seen = new Set<string>();
        const repeats = new Map<string, number>();
        const lines = new Set(plotted.filter((s) => s.mark === "line").map((s) => s.name));
        for (const r of rows) {
          if (r.value === null || !lines.has(r.series as string)) continue;
          const key = JSON.stringify([r.series, r.color ?? null, r.x]);
          if (seen.has(key)) repeats.set(r.series as string, (repeats.get(r.series as string) ?? 0) + 1);
          else seen.add(key);
        }
        for (const [name, n] of repeats) {
          warnings.push(
            `"${name}" has ${n} x values that occur more than once, so its line doubles back on itself. ` +
              "If the table holds several groups, set `color` to draw one line per group."
          );
        }
      }

      // A long line is thinned to what the image can show, after everything above has counted
      // and checked all of it.
      const lines = new Set(plotted.filter((s) => s.mark === "line").map((s) => s.name));
      if (xy && xType !== "ordinal" && lines.size) {
        const position = xType === "temporal" ? (x: unknown) => new Date(x as string | number).getTime() : xLog ? (x: unknown) => Math.log10(x as number) : (x: unknown) => x as number;
        const thinned = thinLines(rows, lines, position);
        if (thinned.of) {
          rows = thinned.rows;
          notes.push(`The line is drawn from ${thinned.drawn.toLocaleString("en-US")} of ${thinned.of.toLocaleString("en-US")} points: the first, last, lowest and highest in each pixel column.`);
        }
      }
      const valuesOn = function* (side: Side): Iterable<unknown> {
        const on = new Set(plotted.filter((s) => s.axis === side).map((s) => s.name));
        for (const r of rows) if (on.has(r.series as string)) yield r.value;
      };
      const barsOn = (side: Side): boolean => plotted.some((s) => s.axis === side && s.mark === "bar");
      const xValues = rows.map((r) => r.x);

      const titleOf = (side: Side): string => {
        const on = plotted.filter((p) => p.axis === side);
        return sharedTitle(on) ?? (on.length === 1 ? on[0].name : "value");
      };
      let xTitle: string | null = a.labels?.x ?? xName ?? null;
      let yTitle = a.labels?.y ?? titleOf("left");
      let xSort: string[] | undefined;
      if (a.groupBy) {
        const groups = inRowOrder(rows, "x") as string[];
        const { cycle } = PERIODS[a.groupBy];
        if (cycle) {
          const first = cycle.indexOf(groups[0]);
          xSort = [...cycle.slice(first), ...cycle.slice(0, first)].filter((g) => groups.includes(g));
          if (first > 0) notes.push(`The ${a.groupBy}s run from ${groups[0]}, where the record starts.`);
        } else {
          xSort = [...groups].sort();
        }
        xTitle = a.labels?.x ?? a.groupBy;
      } else if (kind === "boxplot" && !xName) {
        xSort = plotted.map((p) => p.name);
      } else if (kind === "histogram" || kind === "density") {
        // The values run along x and the count or density up y.
        xTitle = a.labels?.x ?? titleOf("left");
        yTitle = a.labels?.y ?? (kind === "histogram" ? "count" : "density");
      }
      const spec = buildSpec({
        kind,
        title: a.title,
        rows,
        series: plotted,
        xField: xName ? "x" : "series",
        xType,
        xTitle,
        xSort,
        xLog,
        yLog,
        zero: { x: startsAtZero(xValues), left: barsOn("left") || startsAtZero(valuesOn("left")), right: barsOn("right") || startsAtZero(valuesOn("right")) },
        xYears: xType === "quantitative" && xValues.every((x) => Number.isInteger(x) && (x as number) >= 1500 && (x as number) <= 2200),
        yTitle,
        y2Title: a.labels?.y2 ?? titleOf("right"),
        horizontal: a.horizontal,
        stacked: a.stacked,
        colored: !!a.color,
        sized: !!a.size,
        sizeTitle: a.labels?.size ?? a.size,
      });

      let svg: string;
      let png: Buffer;
      try {
        svg = await renderSvg(spec, warnings);
        png = svgToPng(svg);
      } catch (e) {
        return errorReply(`The chart couldn't be drawn: ${(e as Error).message}`);
      }
      // The last check, for whatever the ones above didn't foresee: a chart with nothing on it
      // is not a result.
      if (drawnMarks(svg) === 0) {
        return errorReply(`The chart came out empty: nothing was drawn from ${records.length} rows.${warnings.map((w) => ` ${w}`).join("")}`);
      }

      const sid = await ctx.session(a.session, table.handles);
      const specRes = await ctx.put(sid, spec, { kind: "artifact", dtype: "vega-lite", forceHandle: true });
      const specHandle = specRes.kind === "handle" ? specRes.descriptor.handle : undefined;
      await ctx.log(sid, {
        tool: "make_chart",
        params: {
          title: a.title, x: a.x, y: a.y, mark: a.mark, log: a.log, horizontal: a.horizontal, stacked: a.stacked,
          groupBy: a.groupBy, color: a.color, size: a.size, rightAxis: a.rightAxis, labels: a.labels,
        },
        inputHandles: table.handles,
        outputHandles: specHandle ? [specHandle] : [],
        durationMs: Date.now() - t0,
        status: "ok",
      });

      // The spec holds every point drawn, so it comes back in the reply only under the store's own
      // rule for an inline result. Otherwise the reply is the same size whatever
      // the chart, and points read by handle stay on the server.
      const inlineSpec = shouldInline(rows) && shouldInline(spec);
      const seriesNames = plotted.map((p) => (p.axis === "right" ? `${p.name} (right axis)` : p.name));
      const text =
        `Chart "${a.title}": ${records.length} rows, series: ${seriesNames.join(", ")}. Rendered as a PNG (below).` +
        ` Vega-Lite spec artifact ${specHandle}${inlineSpec ? " (also inline)" : ""}.` +
        notes.map((n) => ` ${n}`).join("") +
        warnings.map((w) => ` Warning: ${w}`).join("");
      return {
        content: [
          { type: "text", text },
          { type: "image", data: png.toString("base64"), mimeType: "image/png" },
        ] satisfies ReplyContent[],
        structuredContent: {
          handle: specHandle,
          mimeType: "application/vnd.vegalite.v6+json",
          ...(inlineSpec ? { spec } : {}),
          ...(counts.length ? { notDrawn: Object.fromEntries(counts.map((r) => [r, notDrawn.get(r)])) } : {}),
          ...(warnings.length ? { warnings } : {}),
        },
      };
    }
  );
}
