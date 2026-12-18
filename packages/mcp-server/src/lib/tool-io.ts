// Shared helpers: canonical timeseries shape, handle/inline input resolution,
// and MCP tool-result formatting that honors the handle contract (the model sees
// a handle + compact summary in structuredContent, never the full payload).

import type { ServerContext } from "../context.ts";
import type { HandleDescriptor, PutResult } from "@hydromcp/workspace-store";
import { isHandle } from "@hydromcp/workspace-store";
import { sameStep } from "./temporal.ts";

/** Canonical timeseries point: [ISO-8601 timestamp, value]. */
export type TSPoint = [string, number];

/** A tool input that is either an existing handle or inline data. */
export interface SeriesInput {
  handle?: string;
  data?: unknown;
}

/** Resolve a series input to its payload, following a handle if given. */
export async function resolvePayload(ctx: ServerContext, input: SeriesInput): Promise<unknown> {
  if (input.handle) {
    if (!isHandle(input.handle)) throw new Error(`Not a workspace handle: ${input.handle}`);
    return ctx.get(input.handle);
  }
  if (input.data !== undefined) return input.data;
  throw new Error("Provide either a `handle` or inline `data`.");
}

/** Pull a flat numeric array out of the common payload shapes. */
export function toValues(payload: unknown): number[] {
  const num = (x: unknown): number => (x == null ? NaN : Number(x)); // null/undefined → missing
  if (Array.isArray(payload)) {
    if (payload.length === 0) return [];
    if (Array.isArray(payload[0])) {
      // [[t, v], ...] → last column
      const col = (payload[0] as unknown[]).length - 1;
      return (payload as unknown[][]).map((r) => num(r[col]));
    }
    return (payload as unknown[]).map(num);
  }
  if (payload && typeof payload === "object" && "data" in payload) {
    return toValues((payload as { data: unknown }).data);
  }
  throw new Error("Payload is not a recognizable numeric series.");
}

/** Pull [t, v] pairs when present; otherwise synthesize integer indices. */
export function toPoints(payload: unknown): TSPoint[] {
  if (Array.isArray(payload) && Array.isArray(payload[0])) {
    return (payload as unknown[][]).map((r) => {
      const v = r[r.length - 1];
      return [String(r[0]), v == null ? NaN : Number(v)];
    });
  }
  const vals = toValues(payload);
  return vals.map((v, i) => [String(i), v]);
}

export type ReplyContent =
  | { type: "text"; text: string }
  // MCP image content (base64): every client accepts it, and the model can look at it.
  | { type: "image"; data: string; mimeType: string };

export interface ToolReply {
  content: ReplyContent[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
  // The SDK's CallToolResult carries an index signature (_meta etc.); mirror it
  // so our replies are structurally assignable to the ToolCallback return type.
  [key: string]: unknown;
}

/** Format a stored result: inline value or handle descriptor, plus a text summary. */
export function replyForPut(res: PutResult, note: string): ToolReply {
  if (res.kind === "inline") {
    return {
      // Whole: an inline result is small by definition, and a cut one could not be fetched.
      content: [{ type: "text", text: `${note}\nResult (inline): ${JSON.stringify(res.value)}` }],
      structuredContent: { kind: "inline", value: res.value },
    };
  }
  const d = res.descriptor;
  const next = mapHint(d);
  return {
    content: [{ type: "text", text: `${note}\n${describeHandle(d)}${next ? `\n${next}` : ""}` }],
    structuredContent: { kind: "handle", descriptor: d as unknown as Record<string, unknown>, ...(next ? { next } : {}) },
  };
}

/** For a stored raster or vector, how to see it on a map: the next step a reply names
 *  is the one a model takes without the user naming the tool. */
export function mapHint(d: HandleDescriptor): string | null {
  const spatial = d.kind === "raster" || d.kind === "vector" || (d.kind === "artifact" && /geo\+json/.test(d.dtype ?? ""));
  return spatial ? `To see it on a map: make_map with layers ["${d.handle}"].` : null;
}

/** One-line human-readable rendering of a handle descriptor. */
export function describeHandle(d: HandleDescriptor): string {
  const bits = [`handle: ${d.handle}`, `kind: ${d.kind}`];
  if (d.dtype) bits.push(`dtype: ${d.dtype}`);
  if (d.units) bits.push(`units: ${d.units}`);
  if (d.crs) bits.push(`crs: ${d.crs}`);
  if (d.shape) bits.push(`shape: [${d.shape.join(",")}]`);
  if (d.summary) bits.push(`summary: ${compact(d.summary)}`);
  return bits.join(" | ");
}

export function textReply(text: string, structured: Record<string, unknown>): ToolReply {
  return { content: [{ type: "text", text }], structuredContent: structured };
}

export function errorReply(message: string): ToolReply {
  return { content: [{ type: "text", text: `Error: ${message}` }], structuredContent: { error: message }, isError: true };
}

// ---- how much text one reply carries (2026-11-24) ----
// A value a tool stores is given inline only when it is small (HYDRO_INLINE_MAX_BYTES). Two
// parts of a reply had no such bound, and a reply of either went whole into the model's next
// request: what a run_hydrolang_code snippet printed, and a run_geo_op report. In the v2 study
// runs of 2026-11-23, three runs ended at turns 7 to 12 on printouts of 1.05 to 4.17 million
// characters, and a gdal.raster.pixel-info report came to 299,550.

/** A whole number above 0 set in the environment under `name`; `fallback` when it is not. */
function limitOf(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** The most characters of printed output a run_hydrolang_code reply carries
 *  (HYDRO_CODE_LOG_MAX_CHARS, default 20,000). */
export const codeLogMaxChars = (): number => limitOf("HYDRO_CODE_LOG_MAX_CHARS", 20_000);

/** The most characters of a run_geo_op report given inline; a longer one is stored and given
 *  by handle (HYDRO_GEO_REPORT_MAX_CHARS, default 20,000). */
export const geoReportMaxChars = (): number => limitOf("HYDRO_GEO_REPORT_MAX_CHARS", 20_000);

export interface CutLogs {
  /** The lines kept: whole lines, then the start of the line the limit falls in. */
  lines: string[];
  /** The characters kept, and those printed, with one for each break between lines. */
  shown: number;
  total: number;
}

/** What a snippet printed, cut after `max` characters. The start is kept: it says what was
 *  being printed, and a value wanted whole is returned, not printed. */
export function cutLogs(logs: string[], max: number = codeLogMaxChars()): CutLogs {
  const total = logs.reduce((n, l) => n + l.length, 0) + Math.max(0, logs.length - 1);
  if (total <= max) return { lines: logs, shown: total, total };
  const lines: string[] = [];
  let used = 0;
  for (const line of logs) {
    const room = max - used - (lines.length ? 1 : 0);
    if (room <= 0) break;
    lines.push(line.length <= room ? line : line.slice(0, room));
    used += (lines.length > 1 ? 1 : 0) + Math.min(line.length, room);
    if (line.length >= room) break;
  }
  return { lines, shown: used, total };
}

function compact(v: unknown): string {
  const s = JSON.stringify(v);
  return s.length > 400 ? s.slice(0, 400) + "…" : s;
}

/** What alignOnTime matched, and what it had to leave out. */
export interface AlignedSeries {
  timestamps: string[];
  a: number[];
  b: number[];
  /** Points present in one series but not the other. */
  droppedA: number;
  droppedB: number;
}

/**
 * Match two timeseries on their timestamps.
 *
 * Comparison tools used to flatten both inputs to bare numbers and check only
 * that the arrays were the same length, so a series offset by one day, or an
 * hourly series against a daily one of equal length, scored as if aligned. This
 * joins on the timestamp instead and refuses inputs whose timesteps differ,
 * because resampling one to the other is a modeling choice the caller has to
 * make, not something a scoring tool should do silently.
 *
 * Timestamps are compared as parsed instants where both parse, and as exact
 * strings otherwise (so year labels like "2008" from an annual reduction still
 * match).
 */
export function alignOnTime(
  a: TSPoint[],
  b: TSPoint[],
  opts: { stepA?: string; stepB?: string; requireSameStep?: boolean } = {}
): AlignedSeries {
  if (opts.requireSameStep !== false && opts.stepA && opts.stepB) {
    const same = sameStep(opts.stepA, opts.stepB);
    if (same === false) {
      throw new Error(
        `Timestep mismatch: ${opts.stepA} vs ${opts.stepB}. Resample one series to the other ` +
          `before comparing — which one, and by what rule, changes the result.`
      );
    }
  }

  const key = (t: string): string => {
    const ms = Date.parse(t);
    return Number.isFinite(ms) ? String(ms) : t;
  };

  const bByKey = new Map<string, number>();
  for (const [t, v] of b) bByKey.set(key(t), v);

  const timestamps: string[] = [];
  const av: number[] = [];
  const bv: number[] = [];
  let droppedA = 0;
  for (const [t, v] of a) {
    const match = bByKey.get(key(t));
    if (match === undefined) {
      droppedA++;
      continue;
    }
    if (!Number.isFinite(v) || !Number.isFinite(match)) {
      droppedA++;
      continue;
    }
    timestamps.push(t);
    av.push(v);
    bv.push(match);
  }

  return { timestamps, a: av, b: bv, droppedA, droppedB: b.length - timestamps.length };
}
