// A table and a timeseries are the same data in two layouts, and a caller should not have to
// care which one a handle holds. A timeseries read as a table is
// geo/table-input.ts. This is the other way: a table read as one series, and a table op's
// result on a series kept as a series.

import { deriveMeta, type HandleDescriptor, type PutMeta } from "@hydromcp/workspace-store";
import { coverageOf } from "./temporal.ts";
import { columnsToRecords, isNumeric, isRecords, type Row } from "./layouts.ts";

/** What a time column is called. */
const TIME_NAMES = new Set(["time", "date", "datetime", "date_time", "timestamp", "valid_time", "validtime"]);
const ZONED = /(Z|[+-]\d{2}:?\d{2})$/i;

/** A time as milliseconds since 1970, text with no zone read as UTC; NaN when it is no time. */
export function instantOf(t: unknown): number {
  if (typeof t === "number") return t;
  if (typeof t !== "string") return NaN;
  const s = t.trim();
  if (!/^\d{4}-\d{2}/.test(s)) return NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(`${s}T00:00:00Z`);
  return Date.parse(ZONED.test(s) || !/\d{2}:\d{2}/.test(s) ? s : `${s.replace(" ", "T")}Z`);
}

export interface TableSeries {
  /** [time, value] pairs in time order, or plain values when the table has no time column. */
  data: unknown[];
  /** The time column; undefined for plain values. */
  time?: string;
  /** The column the values are from. */
  value: string;
}

/**
 * A table read as one series: its time column and its one column of numbers, in time order.
 * Columns of text beside them (a site's id, a quality flag) are left out. Returns the series;
 * `{ problem }` when it is a table with times that holds several series, saying which; or null
 * when the payload is no table or holds no series, which leaves it as it is.
 */
export function seriesOfTable(payload: unknown): TableSeries | { problem: string } | null {
  const rows: Row[] | undefined = isRecords(payload) && payload.length ? payload : columnsToRecords(payload);
  if (!rows?.length) return null;
  const names = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const held = (name: string) => rows.map((r) => r[name]).filter((v) => v !== null && v !== undefined && v !== "");
  const dated = (name: string) => { const v = held(name); return v.length > 0 && v.every((x) => typeof x === "string" && Number.isFinite(instantOf(x))); };
  const time = names.find((n) => TIME_NAMES.has(n.toLowerCase()) && (dated(n) || held(n).every((v) => typeof v === "number"))) ?? (names.filter(dated).length === 1 ? names.find(dated) : undefined);
  // A count of the rows is their place, not a measurement.
  const numeric = names.filter((n) => n !== time && n.toLowerCase() !== "index" && held(n).length > 0 && held(n).every(isNumeric));
  if (numeric.length !== 1) {
    if (!time || numeric.length === 0) return null;
    return { problem: `it is a table with ${numeric.length} columns of numbers (${numeric.slice(0, 8).join(", ")}), and a series is one of them: keep '${time}' and one column first (run_geo_op, op table.select)` };
  }
  const [value] = numeric;
  const number = (v: unknown): number | null => (isNumeric(v) ? Number(v) : null);
  if (!time) return { data: rows.map((r) => number(r[value])), value };
  const pairs = rows.filter((r) => r[time] !== null && r[time] !== undefined && r[time] !== "").map((r) => [r[time], number(r[value])] as [unknown, number | null]);
  const at = pairs.map((p) => instantOf(p[0]));
  if (at.every(Number.isFinite) && at.some((t, i) => i > 0 && t < at[i - 1])) {
    const order = pairs.map((_, i) => i).sort((a, b) => at[a] - at[b] || a - b);
    return { data: order.map((i) => pairs[i]), time, value };
  }
  return { data: pairs, time, value };
}

/**
 * A table op's result on a stored timeseries, when it is still that series: every row has the
 * series' two columns and no other, the values are numbers or missing, and the times are in
 * order and no time is twice. Returns the pairs and how to store them, with what the series
 * measures, its units and its step carried over; or null, which leaves the result a table (a
 * series sorted by its values, grouped by year, joined to another or with a column renamed).
 */
export function seriesStill(rows: unknown, parent: HandleDescriptor, valueColumn: string): { pairs: [unknown, number | null][]; meta: PutMeta } | null {
  if (!isRecords(rows) || !rows.length || !parent.temporal) return null;
  const pairs: [unknown, number | null][] = [];
  let last = -Infinity;
  for (const r of rows) {
    const keys = Object.keys(r);
    if (keys.length !== 2 || !("time" in r) || !(valueColumn in r)) return null;
    const v = r[valueColumn];
    if (v !== null && typeof v !== "number") return null;
    const t = instantOf(r.time);
    if (!Number.isFinite(t) || t <= last) return null;
    last = t;
    pairs.push([r.time, v as number | null]);
  }
  const present = pairs.filter((p) => typeof p[1] === "number" && Number.isFinite(p[1])).length;
  const temporal = { ...parent.temporal, start: String(pairs[0][0]), end: String(pairs[pairs.length - 1][0]) };
  const meta = deriveMeta(parent, {
    kind: "timeseries",
    temporal,
    coverage: coverageOf(temporal, present),
    nodata: { sentinel: null, count: pairs.length - present },
    forceHandle: true,
  });
  return { pairs, meta };
}
