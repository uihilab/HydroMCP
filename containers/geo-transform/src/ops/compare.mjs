// How two cells compare, behind table.filter, vector.attribute-filter, table.sort and table.join.
//
// Compared as they come, '999' sorts after '1000', `area > '950'` keeps nothing when the areas are
// held as text, a missing cell is "less than" any positive number (null < 5 in JavaScript), and
// `time <= '2024-06-30'` leaves out 2024-06-30T05:00Z. So a cell is read as what it holds:
// - a number, or text that is a plain decimal number, is a number;
// - text that is an ISO date or date-time is a time: date-times compare as instants (no offset
//   is UTC), and a date against a date-time compares the date-time's day as written, so
//   `<= '2024-06-30'` keeps all of that day and `== '2024-06-30'` matches any time in it;
// - anything else is text.
// Two cells of the same sort compare as that sort; a number and a time or text, as text. A
// missing cell matches only `!=`.

const COMPARATORS = {
  "==": (d) => d === 0, "!=": (d) => d !== 0,
  ">": (d) => d > 0, ">=": (d) => d >= 0, "<": (d) => d < 0, "<=": (d) => d <= 0,
};

export const COMPARISONS = Object.keys(COMPARATORS);

export const isMissing = (v) => v === null || v === undefined || (typeof v === "number" && Number.isNaN(v));

/** A plain decimal number written as text. Not hex, not 'Infinity', and at most 15 significant
 *  digits, past which a double no longer tells two identifiers apart. */
const DECIMAL = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
function textNumber(s) {
  const t = s.trim();
  if (!DECIMAL.test(t) || t.replace(/^[-+]?0*|[.eE].*$/g, "").length > 15) return NaN;
  return Number(t);
}

const ISO_DATE = /^(\d{4}-\d{2}-\d{2})$/;
const ISO_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

/** What a cell holds: { sort: "number", n } | { sort: "time", day, at? } | { sort: "text", s }. */
export function readCell(v) {
  if (typeof v === "number") return { sort: "number", n: v };
  if (typeof v === "boolean") return { sort: "text", s: String(v) };
  const s = String(v);
  const n = textNumber(s);
  if (Number.isFinite(n)) return { sort: "number", n };
  const t = s.trim();
  const d = ISO_DATE.exec(t);
  if (d) return { sort: "time", day: d[1] };
  const m = ISO_TIME.exec(t);
  if (m) {
    let zone = m[3] ? m[3].toUpperCase() : "Z";
    if (zone !== "Z") zone = zone.length === 3 ? `${zone}:00` : zone.replace(/^([+-]\d{2})(\d{2})$/, "$1:$2");
    const at = Date.parse(`${m[1]}T${m[2]}${zone}`);
    if (Number.isFinite(at)) return { sort: "time", day: m[1], at };
  }
  return { sort: "text", s };
}

const textOf = (c) => (c.sort === "number" ? String(c.n) : c.sort === "text" ? c.s : c.at === undefined ? c.day : new Date(c.at).toISOString());
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** How two present cells order: negative, 0 or positive. */
export function compareCells(a, b) {
  const x = readCell(a), y = readCell(b);
  if (x.sort === "number" && y.sort === "number") return order(x.n, y.n);
  if (x.sort === "time" && y.sort === "time") {
    if (x.at !== undefined && y.at !== undefined) return order(x.at, y.at);
    return order(x.day, y.day);
  }
  // A number before text, as in a column of mixed cells.
  if (x.sort === "number" && y.sort === "text") return -1;
  if (x.sort === "text" && y.sort === "number") return 1;
  return order(x.sort === "text" ? x.s : textOf(x), y.sort === "text" ? y.s : textOf(y));
}

const isBlank = (v) => typeof v === "string" && v.trim() === "";

/** Text that reads as no number, compared with a number: a qualifier in a column of numbers (USGS
 *  writes 'Ice', 'Eqp', '***' where a value is missing). It isn't a value, so it is missing. */
export const textAgainstNumber = (cell, value) => !isMissing(cell) && readCell(cell).sort === "text" && !isMissing(value) && readCell(value).sort === "number";

/** A test `(cell) => boolean` for `cell op value`, or null when `op` isn't a comparison. A blank
 *  cell (''), and against a number a cell of text that is no number ('Ice'), is missing too:
 *  it matches only '!='. As text, 'Ice' sorted after every number and `>= 100` kept it. */
export function matcher(op, value) {
  const test = COMPARATORS[op];
  if (!test) return null;
  return (cell) => {
    if (isMissing(cell) || (isBlank(cell) && !isBlank(value)) || textAgainstNumber(cell, value)) return op === "!=";
    return test(compareCells(cell, value));
  };
}

/** A note for a comparison with a number where some cells hold text that is no number. */
export function textNote(records, column, value) {
  const texts = records.map((r) => r?.[column]).filter((c) => !isBlank(c) && textAgainstNumber(c, value));
  if (!texts.length) return undefined;
  const seen = [...new Set(texts)].slice(0, 3).map((v) => JSON.stringify(v)).join(", ");
  return `${texts.length} cell(s) of '${column}' hold text that isn't a number (${seen}); compared with a number they match only '!='.`;
}

/** A key that two cells meaning the same thing share: 5454500 and '05454500'; 2024-06-01 and
 *  2024-06-01T00:00Z (a date is its day's midnight, UTC). For joining on cells written differently. */
export function keyOf(v) {
  if (isMissing(v)) return null;
  const c = readCell(v);
  if (c.sort === "number") return `n:${c.n}`;
  if (c.sort === "time") return `t:${c.at ?? Date.parse(`${c.day}T00:00Z`)}`;
  return `s:${c.s}`;
}

/** Refuse a column no record has, naming the ones there are: a filter on a misspelled column
 *  would otherwise keep nothing and say nothing. `records` are plain objects. */
export function requireColumn(records, column, what = "column") {
  if (!records.length || records.some((r) => r && Object.hasOwn(r, column))) return;
  const names = [...new Set(records.flatMap((r) => Object.keys(r ?? {})))];
  throw new Error(`no ${what} '${column}'. It has: ${names.slice(0, 40).join(", ") || "none"}${names.length > 40 ? `, and ${names.length - 40} more` : ""}.`);
}

/** A few of a column's values, for a note on a filter that kept nothing. */
export function sampleValues(records, column, n = 3) {
  const seen = [...new Set(records.map((r) => r?.[column]).filter((v) => !isMissing(v)))].slice(0, n);
  return seen.map((v) => JSON.stringify(v)).join(", ");
}
