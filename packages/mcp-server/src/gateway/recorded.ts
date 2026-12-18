// What each listed analysis function's example returns, as recorded by
// test/reference/recorded-examples.test.ts. `describe_analysis_function` shows it
// after the example, so a caller sees what a call gives before making one.

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface Recorded {
  inputs: Record<string, unknown>;
  /** The result as a client receives it; a stored result's values as stored. */
  returns: unknown;
  stored?: true;
  units?: unknown;
}

export const RECORDED_PATH = fileURLToPath(new URL("./recorded-examples.json", import.meta.url));

let cache: Record<string, Recorded> | null = null;

/** The recorded result of a function's example, written for a reader: a stored result says so,
 *  and a long one is cut. Undefined when none is recorded. */
export function recordedReturns(id: string, width = 300): string | undefined {
  cache ??= existsSync(RECORDED_PATH) ? JSON.parse(readFileSync(RECORDED_PATH, "utf8")) : {};
  const r = cache![id];
  if (!r) return undefined;
  const text = JSON.stringify(r.returns);
  const shown = text.length > width ? `${text.slice(0, width)}… (${text.length} characters)` : text;
  return `${r.stored ? "stored as a series: " : ""}${shown}${r.units !== undefined ? `, units ${JSON.stringify(r.units)}` : ""}`;
}
