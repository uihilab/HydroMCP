// The layouts stored data comes in, and how to read each as rows. A table is held as records,
// or by columns; a timeseries as [time, value] pairs, as two columns, or as bare values. The
// tools that take a table (make_chart, the geo table ops) accept any of them and work on
// records.

export type Row = Record<string, unknown>;

export const isPairs = (p: unknown): p is unknown[][] => Array.isArray(p) && p.length > 0 && Array.isArray(p[0]);
export const isRecords = (p: unknown): p is Row[] =>
  Array.isArray(p) && (p.length === 0 || (typeof p[0] === "object" && p[0] !== null && !Array.isArray(p[0])));
/** A stored list of values with no times: numbers, with gaps as null. */
export const isValues = (p: unknown): p is unknown[] => Array.isArray(p) && p.length > 0 && p.every((v) => v === null || typeof v === "number");
export const isNumeric = (v: unknown): boolean => v != null && v !== "" && typeof v !== "boolean" && Number.isFinite(Number(v));

/** Records from a table held as columns ({x: [...], y: [...]}); undefined if it isn't one, or
 *  if the columns differ in length, when which values belong together can't be known. */
export function columnsToRecords(p: unknown): Row[] | undefined {
  if (!p || typeof p !== "object" || Array.isArray(p)) return undefined;
  const columns = Object.entries(p as Record<string, unknown>);
  if (columns.length === 0 || !columns.every(([, c]) => Array.isArray(c))) return undefined;
  const length = (columns[0][1] as unknown[]).length;
  if (!columns.every(([, c]) => (c as unknown[]).length === length)) return undefined;
  return Array.from({ length }, (_, i) => Object.fromEntries(columns.map(([name, c]) => [name, (c as unknown[])[i] ?? null])));
}

/** [time, value] pairs from a timeseries held as columns ([[t, ...], [v, ...]], HydroLang's own
 *  layout); undefined if it is already pairs. Columns are told from pairs by being fewer than
 *  they are long, with a last column of numbers. Two pairs of numbers stay pairs. */
export function columnsToPairs(p: unknown[][]): unknown[][] | undefined {
  const length = p[0].length;
  const values = p[p.length - 1];
  const columns = p.length >= 2 && length > 2 && p.length < length && p.every((c) => Array.isArray(c) && c.length === length) && values.every((v) => v == null || isNumeric(v));
  return columns ? p[0].map((t, i) => [t, values[i]]) : undefined;
}
