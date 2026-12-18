// Params of a vector op that name a field of the input layer, checked against the fields the
// layer has: a warning, not a refusal (decided 2026-10-15). Before, a grid op whose zfield was
// misspelt stopped "without saying why", or ran with every point's value 0 (client tests,
// test/client-test/geo-vector-expected.txt 67).

import { nearestNames } from "../catalog/suggest.ts";

/** The params that name a field of the input layer, on an op that reads a layer. */
const FIELD_PARAMS = ["zfield", "column", "attribute-name", "fields", "field-name"];

/** The properties a GeoJSON layer's features have, or null when the payload isn't one. */
export function layerFields(payload: unknown): Set<string> | null {
  const features = (payload as { features?: unknown })?.features;
  if (!Array.isArray(features)) return null;
  const names = new Set<string>();
  for (const f of features.slice(0, 1000)) {
    const props = (f as { properties?: unknown })?.properties;
    if (props && typeof props === "object") for (const k of Object.keys(props)) names.add(k);
  }
  return names;
}

/** Whether a call has a param that names a field, so the layer is worth reading for it. */
export const namesFields = (params: Record<string, unknown>): boolean => FIELD_PARAMS.some((p) => params[p] !== undefined);

/** A warning for each field a param names that the layer doesn't have, with the nearest one it does. */
export function fieldWarnings(params: Record<string, unknown>, fields: Set<string>): string[] {
  const out: string[] = [];
  const known = [...fields];
  for (const p of FIELD_PARAMS) {
    const v = params[p];
    const names = (Array.isArray(v) ? v : typeof v === "string" ? [v] : []).filter((x): x is string => typeof x === "string");
    for (const name of names) {
      if (fields.has(name)) continue;
      const near = nearestNames(name, known, 1);
      out.push(`${p} '${name}' is not a field of the input layer${near.length ? `; did you mean '${near[0]}'?` : ""} Its fields are ${known.slice(0, 20).join(", ")}${known.length > 20 ? ", …" : ""}.`);
    }
  }
  return out;
}
