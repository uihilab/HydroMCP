// table.* namespace — relational transforms via arquero. Params are structured
// (no code eval) so ops stay provenance-clean and safe. Input is a JSON array of records, or
// CSV text (a vendor's CSV download is stored as it came); output is a JSON array of records.
// The host turns the other stored layouts (a timeseries, a table by columns, a vendor body
// with its records under a key) into records before they get here.

import * as aq from "arquero";
import { COMPARISONS, compareCells, isMissing, keyOf, matcher, readCell, requireColumn, sampleValues, textNote } from "./compare.mjs";

const JOINS = ["inner", "left", "right", "full"];

/** A plain number as CSV writes one. Not '05454500': a leading zero marks an identifier (a USGS
 *  site number), which read as a number loses the zero. */
const CSV_NUMBER = /^-?(0|[1-9]\d*)?(\.\d+)?([eE][-+]?\d+)?$/;

/** Records from CSV text with a header row. A column is numbers when every value in it is a
 *  plain number, else text as written (dates and identifiers stay what they are); an empty
 *  cell is null. arquero's own typing turns identifiers into numbers and dates into timestamps. */
function csvRecords(text) {
  const rows = aq.fromCSV(text, { autoType: false }).objects();
  const columns = rows.length ? Object.keys(rows[0]) : [];
  for (const c of columns) {
    const filled = rows.map((r) => r[c]).filter((v) => v !== undefined && v !== null && String(v).trim() !== "");
    const numeric = filled.length > 0 && filled.every((v) => CSV_NUMBER.test(String(v).trim()) && /\d/.test(String(v)));
    for (const r of rows) {
      const v = r[c];
      r[c] = v === undefined || v === null || String(v).trim() === "" ? null : numeric ? Number(v) : v;
    }
  }
  return rows;
}

export function parseRecords(buf) {
  const text = buf.toString("utf8");
  const first = text.trimStart()[0];
  if (first !== "[" && first !== "{") {
    // Not JSON: CSV, as a vendor's download is stored.
    const rows = csvRecords(text);
    if (!rows.length) throw new Error("table input is neither JSON records nor CSV with a header row and rows");
    return rows;
  }
  const data = JSON.parse(text);
  if (!Array.isArray(data) || data.some((r) => !r || typeof r !== "object" || Array.isArray(r))) {
    throw new Error("table input must be a JSON array of record objects");
  }
  // arquero takes a table's columns from its first row, so a column the first row lacks would
  // be dropped by every op. Give each row every column, empty where it had none.
  const columns = columnsOf(data);
  if (data.every((r) => Object.keys(r).length === columns.length)) return data;
  return data.map((r) => Object.fromEntries(columns.map((c) => [c, r[c] ?? null])));
}

/** Every column the records have, in the order first seen: a later row can hold one the first lacks. */
function columnsOf(records) {
  return [...new Set(records.flatMap((r) => Object.keys(r)))];
}

export function tableResult(records) {
  const columns = columnsOf(records);
  return {
    bytes: Buffer.from(JSON.stringify(records), "utf8"),
    encoding: "json",
    descriptor: { kind: "table", rows: records.length, columns },
    summary: { rows: records.length, columns },
  };
}

const AGGS = new Set(["sum", "mean", "min", "max", "median", "count", "stdev"]);
const ARITH = { "+": (a, b) => a + b, "-": (a, b) => a - b, "*": (a, b) => a * b, "/": (a, b) => a / b };
/** A cell as a number: a number, or text that reads as one; NaN for anything else, empty included. */
const numberOf = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);

/** A column in an arquero expression. Written d["flow rate"], not d.flow rate: a column is
 *  named by its vendor, and `flow rate` and `00060` are not JavaScript identifiers. The name is
 *  a JSON string, so nothing in it can end the expression. */
const col = (name) => `d[${JSON.stringify(String(name))}]`;

/** A list of column names, each of which the table has; a single name is taken as a list of one. */
function columnList(records, value, what) {
  const names = typeof value === "string" ? [value] : value;
  if (!Array.isArray(names) || !names.length || !names.every((n) => typeof n === "string")) throw new Error(`${what}: string[]`);
  for (const n of names) requireColumn(records, n);
  return names;
}

/** table.filter — keep rows where `column op value` (how they compare: ops/compare.mjs). */
async function filter({ params, inputs }) {
  const { column, op, value } = params ?? {};
  const test = matcher(op, value);
  if (!column || !test) throw new Error(`filter requires params.column and params.op in ${COMPARISONS.join(",")}`);
  const records = parseRecords(inputs.data);
  requireColumn(records, column);
  const kept = records.filter((r) => test(r?.[column]));
  const result = tableResult(kept);
  const notes = [];
  if (!kept.length && records.length) notes.push(`No row has ${column} ${op} ${JSON.stringify(value)}. '${column}' holds values like ${sampleValues(records, column)}.`);
  const text = textNote(records, column, value);
  if (text) notes.push(text);
  if (notes.length) result.summary.note = notes.join(" ");
  return result;
}

/**
 * Aggregates over records, each reading its column through a hidden column of its own: for
 * count, 1 where the cell has something (an empty cell or '' is not counted; arquero's valid()
 * counts ''), and for the others the cell as a number (a number held as text, '5', is 5; text that
 * isn't a number is left out, as arquero would make the whole group's sum NaN). `add` returns the
 * arquero expression for one aggregate; `prepared()` the records with the hidden columns, and
 * `notes()` what was left out.
 */
function aggregator(records, what) {
  const hidden = [];
  const notNumbers = new Map();
  return {
    add(fn, column, label) {
      if (!AGGS.has(fn)) throw new Error(`${what(label)} fn '${fn}' not in ${[...AGGS].join(",")}`);
      if (fn === "count" && (column === undefined || column === null || column === "")) return "count()";
      if (typeof column !== "string" || !column) throw new Error(`${what(label)} '${fn}' needs the column to aggregate`);
      requireColumn(records, column);
      const name = `\u0000agg${hidden.length}`;
      hidden.push({ name, column, fn });
      return fn === "count" ? `valid(${col(name)})` : `${fn}(${col(name)})`;
    },
    prepared() {
      if (!hidden.length) return records;
      return records.map((r, i) => {
        const out = { ...r };
        for (const { name, column, fn } of hidden) {
          const v = r[column];
          const empty = isMissing(v) || (typeof v === "string" && v.trim() === "");
          if (fn === "count") { out[name] = empty ? null : 1; continue; }
          const n = empty ? NaN : numberOf(v);
          if (!empty && !Number.isFinite(n)) (notNumbers.get(column) ?? notNumbers.set(column, new Set()).get(column)).add(i);
          out[name] = Number.isFinite(n) ? n : null;
        }
        return out;
      });
    },
    notes() {
      return [...notNumbers].map(([c, rows]) => `${rows.size} cell(s) of '${c}' hold text that isn't a number and were left out.`);
    },
    /** The rows without the hidden columns. */
    strip: (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith("\u0000agg")))),
  };
}

/** table.groupby-aggregate — group by columns, roll up { outCol: { fn, col } }. */
async function groupbyAggregate({ params, inputs }) {
  const records = parseRecords(inputs.data);
  const groupBy = columnList(records, params?.groupBy, "groupby-aggregate requires params.groupBy");
  const aggregates = params?.aggregates;
  if (!aggregates || typeof aggregates !== "object" || Array.isArray(aggregates) || !Object.keys(aggregates).length) {
    throw new Error("groupby-aggregate requires params.aggregates: { outCol: { fn, col } }, e.g. { mean_flow: { fn: 'mean', col: 'flow' } }");
  }
  const agg = aggregator(records, (label) => `aggregate '${label}'`);
  const rollup = {};
  const clash = Object.keys(aggregates).find((outCol) => groupBy.includes(outCol));
  if (clash !== undefined) throw new Error(`aggregate '${clash}' has the name of a groupBy column, which it would replace: name it otherwise (e.g. '${clash}_value').`);
  for (const [outCol, spec] of Object.entries(aggregates)) {
    if (!spec || typeof spec !== "object") throw new Error(`aggregate '${outCol}' must be { fn, col }, e.g. { fn: 'mean', col: 'flow' }; got ${JSON.stringify(spec)}`);
    rollup[outCol] = agg.add(spec.fn, spec.col, outCol);
  }
  const result = tableResult(aq.from(agg.prepared()).groupby(...groupBy).rollup(rollup).objects());
  const notes = agg.notes();
  if (notes.length) result.summary.note = notes.join(" ");
  return result;
}

/** table.select — keep only params.columns (string[]). */
async function select({ params, inputs }) {
  const records = parseRecords(inputs.data);
  const cols = columnList(records, params?.columns, "select requires params.columns");
  return tableResult(aq.from(records).select(...cols).objects());
}

/** table.rename — rename columns per params.map { oldName: newName }. */
async function rename({ params, inputs }) {
  const map = params?.map;
  if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error("rename requires params.map: { oldName: newName }");
  const records = parseRecords(inputs.data);
  for (const old of Object.keys(map)) requireColumn(records, old);
  // arquero leaves a column unrenamed, silently, when the new name isn't text.
  const bad = Object.entries(map).find(([, name]) => typeof name !== "string" || !name.trim());
  if (bad) throw new Error(`rename's new name for '${bad[0]}' must be text; got ${JSON.stringify(bad[1])}`);
  // A new name another column already has would replace that column and its data.
  const kept = columnsOf(records).filter((c) => !Object.hasOwn(map, c));
  const names = [...kept, ...Object.values(map).map(String)];
  const clash = names.find((n, i) => names.indexOf(n) !== i);
  if (clash !== undefined) throw new Error(`rename would give two columns the name '${clash}'. Rename or drop the other one first.`);
  return tableResult(aq.from(records).rename(map).objects());
}

/** table.sort — order by params.by (string[]), each in turn; params.desc true for descending.
 *  Cells order as compare.mjs reads them: numbers by size (a number held as text too), times by
 *  time, text by letters, a number before text. A row with nothing in a column goes last in
 *  either order (as the smallest value it would come first when ascending). Rows that tie keep
 *  their order. */
async function sort({ params, inputs }) {
  const records = parseRecords(inputs.data);
  const by = columnList(records, params?.by, "sort requires params.by");
  const sign = params?.desc ? -1 : 1;
  const empty = (v) => isMissing(v) || (typeof v === "string" && v.trim() === "");
  const out = records.map((r, i) => ({ r, i })).sort((x, y) => {
    for (const c of by) {
      const a = x.r[c], b = y.r[c];
      if (empty(a) || empty(b)) { if (empty(a) !== empty(b)) return empty(a) ? 1 : -1; continue; }
      // Text among numbers ('Ice', 'Eqp' in a flow column) goes after the numbers either way:
      // sorted descending it came first, and table.head reported it as the largest.
      const ta = readCell(a).sort === "text", tb = readCell(b).sort === "text";
      if (ta !== tb) return ta ? 1 : -1;
      const d = compareCells(a, b);
      if (d) return sign * d;
    }
    return x.i - y.i;
  });
  return tableResult(out.map((x) => x.r));
}

/** table.dedupe — distinct rows, by params.keys (string[]) if given, else all columns. */
async function dedupe({ params, inputs }) {
  const records = parseRecords(inputs.data);
  const keys = params?.keys === undefined || (Array.isArray(params.keys) && !params.keys.length) ? [] : columnList(records, params.keys, "dedupe takes params.keys");
  const t = aq.from(records);
  return tableResult((keys.length ? t.dedupe(...keys) : t.dedupe()).objects());
}

/** table.head — first params.n rows (default 10). */
async function head({ params, inputs }) {
  const n = params?.n ?? 10;
  if (!Number.isInteger(n) || n < 1) throw new Error(`head n must be a whole number of rows, 1 or more; got ${JSON.stringify(n)}`);
  return tableResult(parseRecords(inputs.data).slice(0, n));
}

/** table.derive — new column params.newCol = left <op> right (col names or numbers). */
async function derive({ params, inputs }) {
  const { newCol, op, left, right } = params ?? {};
  if (!newCol || !ARITH[op] || left === undefined || right === undefined) {
    throw new Error("derive requires params.newCol, params.op in +,-,*,/, params.left, params.right (column name or number)");
  }
  const records = parseRecords(inputs.data);
  // Each operand as a function of the row: the number itself, or the row's value in the column.
  // An empty or non-numeric cell is NaN, so the result is empty: in JavaScript null * 2 is 0,
  // and a gap would become a value.
  const term = (v, side) => {
    if (typeof v === "number" && Number.isFinite(v)) return () => v;
    if (typeof v !== "string" || !v) throw new Error(`derive ${side} must be a column name or a number; got ${JSON.stringify(v)}`);
    requireColumn(records, v);
    return (r) => numberOf(r[v]);
  };
  const a = term(left, "left"), b = term(right, "right"), fn = ARITH[op];
  let filled = 0;
  const out = records.map((r) => {
    const x = fn(a(r), b(r));
    if (Number.isFinite(x)) filled++;
    return { ...r, [newCol]: Number.isFinite(x) ? x : null };
  });
  const result = tableResult(out);
  if (!filled && records.length) result.summary.note = `No row has a number in both operands, so '${newCol}' is empty in every row.`;
  return result;
}

/** table.join — join with a second table (inputs.other). params.on (key name or
 *  [leftKeys, rightKeys]); params.how in inner|left|right|full (default inner). */
async function join({ params, inputs }) {
  if (!inputs.other) throw new Error("join requires a second table (provide handleB)");
  const on = params?.on;
  if (on === undefined) throw new Error("join requires params.on (key column, or [leftKeys, rightKeys])");
  const how = params?.how ?? "inner";
  // A kind of join this doesn't have must not run as an inner join, which drops rows.
  if (!JOINS.includes(how)) throw new Error(`join how must be one of ${JOINS.join("|")}; got '${how}'`);
  const left = parseRecords(inputs.data), right = parseRecords(inputs.other);
  // A key, [leftKeys, rightKeys] (each a name or a list), or a list of plain names: several keys
  // both tables have (as in pandas). ["site", "date"] used to run as left site against right date.
  const pair = Array.isArray(on) && on.length === 2 && on.some(Array.isArray);
  const [leftKeys, rightKeys] = pair ? on.map((k) => [k].flat()) : Array.isArray(on) ? [on, on] : [[on], [on]];
  if (![...leftKeys, ...rightKeys].every((k) => typeof k === "string" && k)) throw new Error(`join on is a key column, a list of key columns both tables have, or [leftKeys, rightKeys]; got ${JSON.stringify(on)}`);
  const joinOn = pair ? [leftKeys, rightKeys] : leftKeys.length === 1 ? leftKeys[0] : [leftKeys, rightKeys];
  for (const k of leftKeys ?? []) requireColumn(left, k, "column in the first table called");
  for (const k of rightKeys ?? []) requireColumn(right, k, "column in the second table (handleB) called");
  if (leftKeys.length !== rightKeys.length) throw new Error(`join on [leftKeys, rightKeys] needs as many keys on each side; got ${leftKeys.length} and ${rightKeys.length}`);
  // Keys match by what they hold, not how they are written: a site number stored as 5454500
  // meets '05454500', and a date 2024-06-01 meets 2024-06-01T00:00Z (compare.mjs keyOf). Each key
  // of the second table that means a value of the first's is written as the first writes it.
  let rewritten = 0;
  const example = [];
  const rightAs = right.map((r) => ({ ...r }));
  leftKeys.forEach((lk, i) => {
    const rk = rightKeys[i];
    const written = new Map();
    for (const r of left) { const k = keyOf(r[lk]); if (k !== null && !written.has(k)) written.set(k, r[lk]); }
    for (const r of rightAs) {
      const k = keyOf(r[rk]);
      if (k === null || !written.has(k) || written.get(k) === r[rk]) continue;
      if (example.length < 1) example.push(`${JSON.stringify(r[rk])} to ${JSON.stringify(written.get(k))}`);
      r[rk] = written.get(k);
      rewritten++;
    }
  });
  const L = aq.from(left), R = aq.from(rightAs);
  const out = how === "left" ? L.join_left(R, joinOn) : how === "right" ? L.join_right(R, joinOn) : how === "full" ? L.join_full(R, joinOn) : L.join(R, joinOn);
  const result = tableResult(out.objects());
  const notes = [];
  if (rewritten) notes.push(`${rewritten} key(s) of the second table are written differently from the first's and were matched by value (e.g. ${example[0]}); a date matches midnight UTC of its day.`);
  const sample = (rows, keys) => keys.map((k) => `${k}: ${sampleValues(rows, k)}`).join("; ");
  if (!result.summary.rows && left.length && right.length) {
    notes.push(`No key matched. The first table's keys hold values like ${sample(left, leftKeys)}; the second's ${sample(right, rightKeys)}.`);
  }
  if (notes.length) result.summary.note = notes.join(" ");
  return result;
}

/** table.unpivot — fold params.columns (string[]) into key/value rows (wide → long). */
async function unpivot({ params, inputs }) {
  const records = parseRecords(inputs.data);
  const cols = columnList(records, params?.columns, "unpivot requires params.columns");
  // fold writes key and value: a column of either name that isn't folded would be replaced.
  const taken = ["key", "value"].filter((n) => !cols.includes(n) && records.some((r) => Object.hasOwn(r, n)));
  if (taken.length) throw new Error(`unpivot writes the columns key and value, and the table already has ${taken.map((n) => `'${n}'`).join(" and ")}, which would be replaced: table.rename it first.`);
  return tableResult(aq.from(records).fold(cols).objects());
}

/** table.pivot — spread params.on into columns, aggregating params.value with params.fn
 *  (default sum); optional params.groupBy (long → wide). */
async function pivot({ params, inputs }) {
  const { on, value, fn = "sum" } = params ?? {};
  if (typeof on !== "string" || !on || typeof value !== "string" || !value) throw new Error("pivot requires params.on (column to spread) and params.value (column to aggregate)");
  const records = parseRecords(inputs.data);
  requireColumn(records, on);
  const agg = aggregator(records, () => "pivot");
  const expr = agg.add(fn, value);
  const groups = params.groupBy !== undefined && !(Array.isArray(params.groupBy) && !params.groupBy.length) ? columnList(records, params.groupBy, "pivot takes params.groupBy") : [];
  let t = aq.from(agg.prepared());
  if (groups.length) t = t.groupby(...groups);
  const result = tableResult(t.pivot(on, { [value]: expr }).objects());
  const notes = agg.notes();
  // Several rows landing in one cell are combined by fn, which is easy to miss with the default sum.
  const perCell = new Map();
  for (const r of records) { const k = JSON.stringify([...groups.map((g) => r[g]), r[on]]); perCell.set(k, (perCell.get(k) ?? 0) + 1); }
  const shared = [...perCell.values()].filter((n) => n > 1).length;
  if (shared) notes.push(`${shared} cell(s) combine several rows, by ${fn}${params.fn === undefined ? " (the default)" : ""}${groups.length ? "" : "; give groupBy to keep a row per group"}.`);
  if (notes.length) result.summary.note = notes.join(" ");
  return result;
}

export const table = {
  filter, "groupby-aggregate": groupbyAggregate,
  select, rename, sort, dedupe, head, derive, join, pivot, unpivot,
};
