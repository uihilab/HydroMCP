// What a stored vendor table holds, in the reply itself: how many records, their columns,
// the first few, and whether the vendor had more than it sent. A client that can only call
// the three datasource tools can't open the artifact, so without this a raw result read as
// "{keys: 9}" and a model had to guess (or report no data). Also catches silent paging: a
// vendor that reports 31 matches and sends its default 25.

/** Keys vendors put their records under, most specific first. */
const RECORD_KEYS = ["features", "results", "items", "records", "data", "observations", "stations", "timeSeries", "timeseries", "value", "rows", "list"];

type Row = Record<string, unknown>;

const isRow = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);

/** The record rows in a vendor body: the body itself when it's an array of objects, else
 *  the largest array of objects under a known key, one or two levels down. GeoJSON
 *  features give their properties. */
export function recordsOf(body: unknown): { rows: Row[]; path: string } | null {
  const rowsIn = (v: unknown): Row[] | null => (Array.isArray(v) && v.length > 0 && v.every(isRow) ? (v as Row[]) : null);
  const flat = (rows: Row[]) => (rows.every((r) => r.type === "Feature" && isRow(r.properties)) ? rows.map((r) => r.properties as Row) : rows);
  const direct = rowsIn(body);
  if (direct) return { rows: flat(direct), path: "" };
  if (!isRow(body)) return null;
  let best: { rows: Row[]; path: string } | null = null;
  const consider = (v: unknown, path: string) => {
    const rows = rowsIn(v);
    if (rows && (!best || rows.length > best.rows.length)) best = { rows: flat(rows), path };
  };
  for (const k of RECORD_KEYS) consider(body[k], k);
  if (!best) {
    for (const [k, v] of Object.entries(body)) {
      if (!isRow(v)) continue;
      for (const k2 of RECORD_KEYS) consider(v[k2], `${k}.${k2}`);
    }
  }
  return best;
}

/** How many records the vendor says match, when its body says (CDO's
 *  metadata.resultset.count, OGC numberMatched, totalCount, …). */
export function matchedOf(body: unknown): number | null {
  if (!isRow(body)) return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const meta = isRow(body.metadata) ? body.metadata : null;
  const rs = meta && isRow(meta.resultset) ? meta.resultset : null;
  return n(rs?.count) ?? n(body.numberMatched) ?? n(body.totalCount) ?? n(body.total) ?? n(body.count) ?? null;
}

/** A body with no record list (a request form, a metadata document): its keys, and the
 *  names inside each object-valued key (a CDS form's inputs: variable, year, month, …). */
function describeObject(body: unknown): { text: string; truncated: boolean; rows: number; matched: number | null } | null {
  if (!isRow(body)) return null;
  const parts = Object.entries(body)
    .slice(0, 15)
    .map(([k, v]) => {
      if (isRow(v)) {
        const inner = Object.keys(v);
        return `${k}: {${inner.slice(0, 20).join(", ")}${inner.length > 20 ? `, +${inner.length - 20} more` : ""}}`;
      }
      if (Array.isArray(v)) return `${k}: [${v.length}]`;
      return `${k}: ${cell(v)}`;
    });
  return parts.length ? { text: `Contents: ${parts.join("; ")}.`, truncated: false, rows: 0, matched: null } : null;
}

const MAX_COLS = 12;
const MAX_ROWS = 3;
const CELL = 40;

const cell = (v: unknown): string => {
  const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.length > CELL ? `${s.slice(0, CELL - 1)}…` : s;
};

/**
 * The reply lines for a stored table: the record count (and the vendor's total when it sent
 * fewer), the columns, a few rows, and the range of each numeric column. Empty when the body
 * has no recognizable records.
 */
export function describeRecords(body: unknown): { text: string; truncated: boolean; rows: number; matched: number | null } | null {
  const found = recordsOf(body);
  if (!found) return describeObject(body);
  const { rows } = found;
  const matched = matchedOf(body);
  const truncated = matched !== null && matched > rows.length;
  const all = [...new Set(rows.slice(0, 20).flatMap((r) => Object.keys(r)))];
  // Link columns (navigation URLs, uris) cost the reply a lot and say little: listed last.
  const isLink = (c: string) => rows.slice(0, 5).every((r) => r[c] === undefined || r[c] === null || /^https?:\/\//.test(String(r[c])));
  const cols = [...all.filter((c) => !isLink(c)), ...all.filter(isLink)];
  const shown = cols.filter((c) => !isLink(c)).slice(0, MAX_COLS);
  const ranges = shown
    .map((c) => {
      const nums = rows.map((r) => r[c]).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
      if (nums.length < Math.max(2, rows.length / 2)) return null;
      let lo = Infinity;
      let hi = -Infinity;
      for (const x of nums) {
        if (x < lo) lo = x;
        if (x > hi) hi = x;
      }
      return `${c} ${lo}..${hi}`;
    })
    .filter(Boolean);
  // Records with no fields (a basin polygon's feature without properties): nothing to list.
  if (!cols.length) {
    const head = `${rows.length} record(s)${found.path ? ` (under '${found.path}')` : ""}, with no fields.`;
    return { text: truncated ? `INCOMPLETE: the source matched ${matched} record(s) but sent ${rows.length}.\n${head}` : head, truncated, rows: rows.length, matched };
  }
  const sample = rows.slice(0, MAX_ROWS).map((r) => `  ${shown.map((c) => `${c}=${cell(r[c])}`).join(", ")}`);
  const lines = [
    `${rows.length} record(s)${found.path ? ` (under '${found.path}')` : ""}${matched !== null && !truncated ? `, all ${matched} the source matched` : ""}. ` +
      `Columns: ${shown.join(", ")}${cols.length > shown.length ? ` (+${cols.length - shown.length} more)` : ""}.`,
    ...(ranges.length ? [`Ranges: ${ranges.join("; ")}.`] : []),
    `First ${Math.min(MAX_ROWS, rows.length)}:`,
    ...sample,
  ];
  if (truncated) {
    lines.unshift(
      `INCOMPLETE: the source matched ${matched} record(s) but sent ${rows.length} (its page size). Ask again with a larger limit (and offset for the next page) before totalling or counting.`
    );
  }
  return { text: lines.join("\n"), truncated, rows: rows.length, matched };
}
