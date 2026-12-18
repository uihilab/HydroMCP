// Compute the compact summary + preview the agent sees, from a payload.
// Purely descriptive; never mutates the payload.

import type { ArtifactKind } from "./handle.ts";
import { previewMaxElements } from "./threshold.ts";

export interface Summarized {
  summary?: Record<string, number>;
  preview?: unknown;
  shape?: number[];
  dtype?: string;
}

function isNumber(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x);
}

/** Pull a flat numeric series out of the common payload shapes, or null. */
function extractNumbers(payload: unknown): number[] | null {
  if (Array.isArray(payload)) {
    if (payload.length === 0) return [];
    // [[ts, value], ...] pairs → take the last column
    if (Array.isArray(payload[0])) {
      const row = payload[0] as unknown[];
      const col = row.length - 1;
      return (payload as unknown[][]).map((r) => (r[col] as number));
    }
    // flat numbers
    if (typeof payload[0] === "number") return payload as number[];
    return null;
  }
  if (payload && typeof payload === "object" && "data" in payload) {
    const data = (payload as { data: unknown }).data;
    // Only an array of numbers is a series: a vendor's {data: [{validTime, primary, …}]}
    // records were once counted as that many missing values.
    if (Array.isArray(data)) return data.length === 0 || typeof data[0] === "number" || data[0] === null ? (data as number[]) : null;
    if (ArrayBuffer.isView(data)) return Array.from(data as unknown as ArrayLike<number>);
  }
  return null;
}

/** A one-line stand-in for a nested value, so an object's preview stays small
 *  without collapsing to nothing — "here's the shape" rather than "here's a
 *  truncated dump of the actual values". */
function shapeHint(v: unknown): unknown {
  if (Array.isArray(v)) return `array[${v.length}]`;
  if (v && typeof v === "object") return `object{${Object.keys(v).length} keys}`;
  return v;
}

function numericSummary(values: number[]): Record<string, number> {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let count = 0;
  let missing = 0;
  for (const v of values) {
    if (isNumber(v)) {
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
      count += 1;
    } else {
      missing += 1;
    }
  }
  const s: Record<string, number> = { count, missing };
  if (count > 0) {
    s.min = min;
    s.max = max;
    s.mean = sum / count;
  }
  return s;
}

/**
 * Summarize a payload for its kind. `meta` may override/supply summary, shape,
 * or dtype (useful for binary rasters the store can't introspect numerically).
 */
export function summarize(
  payload: unknown,
  kind: ArtifactKind,
  meta: { shape?: number[]; dtype?: string; summary?: Record<string, number> } = {}
): Summarized {
  const out: Summarized = {};

  if (payload instanceof Uint8Array || Buffer.isBuffer(payload)) {
    out.summary = { bytes: (payload as Uint8Array).byteLength };
  } else {
    const n = previewMaxElements();
    const nums = extractNumbers(payload);
    if (nums) {
      out.summary = numericSummary(nums);
      out.shape = [nums.length];
      out.dtype = "float64";
      out.preview = Array.isArray(payload) ? payload.slice(0, n) : nums.slice(0, n);
    } else if (Array.isArray(payload)) {
      out.shape = [payload.length];
      out.preview = payload.slice(0, n);
    } else if (payload && typeof payload === "object") {
      // A plain object (e.g. run_hydrolang_code returning { sites, series } rather
      // than a bare array) previously got no summary/shape/preview at all — the
      // only recognized shapes above are arrays and {data: array}. describe_handle
      // then had nothing to show beyond kind/units. Give it at least the key
      // count and a one-line-per-key shape hint, not the full nested payload.
      const keys = Object.keys(payload as Record<string, unknown>);
      out.summary = { keys: keys.length };
      const preview: Record<string, unknown> = {};
      for (const k of keys) preview[k] = shapeHint((payload as Record<string, unknown>)[k]);
      out.preview = preview;
    }
  }

  // 2D raster hint from an object payload
  if (
    payload &&
    typeof payload === "object" &&
    "width" in payload &&
    "height" in payload
  ) {
    const w = (payload as { width: number }).width;
    const h = (payload as { height: number }).height;
    out.shape = [h, w];
  }

  // caller-supplied metadata wins
  if (meta.shape) out.shape = meta.shape;
  if (meta.dtype) out.dtype = meta.dtype;
  if (meta.summary) out.summary = { ...out.summary, ...meta.summary };

  return out;
}
