// What a table op is given, as rows. The service's table ops take an array of
// records. Stored data that a caller would call a table comes in other layouts too: a
// timeseries ([time, value] pairs), a table held by columns, a vendor's JSON body with its
// records under a key. Each is read as records here, before the op runs, so a retrieved series
// can be filtered, joined and aggregated, and the reply says what the columns are called.

import type { HandleDescriptor } from "@hydromcp/workspace-store";
import { recordsOf } from "../lib/records.ts";
import { columnsToPairs, columnsToRecords, isPairs, isRecords, isValues, type Row } from "../lib/layouts.ts";

export interface TableInput {
  rows: Row[];
  /** What was done to read it as a table, for the reply; undefined when it was records already. */
  note?: string;
  /** For a timeseries: the column its values were put in, beside `time`. */
  series?: string;
}

/**
 * The rows of a stored payload, or null when it holds no table.
 *
 * A timeseries becomes rows of `time` and a column named for what it measures (its
 * standard_name, or `value`), the names make_chart gives the same series. Values stored with
 * no times get an `index` column counted from 1.
 */
export function tableInput(payload: unknown, d: Pick<HandleDescriptor, "handle" | "kind" | "standard_name">): TableInput | null {
  if (isRecords(payload)) return { rows: payload };
  // A series stored under a key ({ data: [[t, v], ...] }) is still a series, not a table with
  // one column called data.
  const wrapped = payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as { data?: unknown }).data : undefined;
  const held = isPairs(wrapped) && wrapped.every((p) => Array.isArray(p) && p.length >= 2) ? wrapped : payload;
  const byColumns = held === payload ? columnsToRecords(payload) : undefined;
  if (byColumns) return { rows: byColumns, note: `${d.handle} is stored by columns and was read as rows.` };
  const name = d.standard_name && d.standard_name !== "time" && d.standard_name !== "index" ? d.standard_name : "value";
  if (isValues(held)) {
    return { rows: held.map((v, i) => ({ index: i + 1, [name]: v })), note: `${d.handle} holds values with no times and was read as a table with the columns index, ${name}.` };
  }
  if (isPairs(held) && held.every((p) => Array.isArray(p) && p.length >= 2)) {
    const pairs = columnsToPairs(held) ?? held;
    return { rows: pairs.map((p) => ({ time: p[0], [name]: p[p.length - 1] ?? null })), note: `${d.handle} is a timeseries and was read as a table with the columns time, ${name}.`, series: name };
  }
  const found = recordsOf(payload);
  if (found) return { rows: found.rows, note: `${d.handle} holds its records under '${found.path}'; those ${found.rows.length} were read as the table.` };
  return null;
}
