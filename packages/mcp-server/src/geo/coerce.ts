// Plausible wrong-shaped params, converted quietly before run_geo_op checks them: a
// number written as text ("5"), a list of numbers written as text ("-92,41,-91,42" or
// "[-92, 41, -91, 42]", a bbox), and an object written as JSON text. The descriptions ask for
// the canonical shape and don't mention this. A value that would need a guess is left as it is
// for the check to refuse: "10,20" for a pour point could be pixels or degrees.

import type { OpDescriptor } from "./ops-registry.ts";

const NUMBER_TEXT = /^\s*[-+]?(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?\s*$/i;
/** A list of numbers, as the descriptors write it: "number[]", or fixed like "[number,number]". */
const NUMBER_LIST = /^(number\[\]|\[number(,number)*\])$/;

const asNumber = (v: unknown): unknown => (typeof v === "string" && NUMBER_TEXT.test(v) ? Number(v) : v);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Numbers from text: "[a, b]" as JSON, or "a,b" / "a b"; each element written as text a number. */
function asNumberList(v: unknown): unknown {
  if (typeof v === "string") {
    const t = v.trim();
    if (t.startsWith("[")) {
      const parsed = parseJson(t);
      return Array.isArray(parsed) ? parsed.map(asNumber) : v;
    }
    const parts = t.split(/\s*,\s*|\s+/);
    return parts.length > 1 && parts.every((p) => NUMBER_TEXT.test(p)) ? parts.map(Number) : v;
  }
  return Array.isArray(v) ? v.map(asNumber) : v;
}

/** `params` with the values above converted to the type their param declares. */
export function coerceParams(op: OpDescriptor, params: Record<string, unknown>): Record<string, unknown> {
  const out = { ...params };
  for (const p of op.params) {
    const v = out[p.name];
    if (v === undefined || v === null) continue;
    if (p.type === "number" || p.type === "integer") out[p.name] = asNumber(v);
    else if (NUMBER_LIST.test(p.type)) out[p.name] = asNumberList(v);
    else if (p.type === "number|[number,number]") out[p.name] = typeof v === "string" && NUMBER_TEXT.test(v) ? Number(v) : asNumberList(v);
    else if (p.type === "object" && typeof v === "string" && v.trim().startsWith("{")) {
      const parsed = parseJson(v);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) out[p.name] = parsed;
    }
  }
  return out;
}

/** The whole `params` written as JSON text: the object it holds, else the text (refused later). */
export function paramsObject(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const parsed = parseJson(v);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : v;
}
