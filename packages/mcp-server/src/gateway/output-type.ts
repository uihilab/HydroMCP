// The type an analysis function's output is declared in, and the check that a
// result received through the tool matches it. One small vocabulary, so `describe` says the
// same thing the same way for every function, and a test can hold each declaration to what
// its example returns.
//
//   number, string, boolean, null
//   time           a time: ISO text or a number
//   value          number | null
//   series         value[] | [time, value][] | [time[], value[]] | stored series: a series
//                  in the layout it was sent in
//   stored series  a result stored in the workspace, which comes back as a handle
//   T[]            a list of T; (A | B)[] for a list of either
//   [A, B]         a list of exactly these
//   {a: T, b?: T}  an object with these fields (b may be absent) and no others; "..." last
//                  allows others, {...} is any object, {*: T} one whose every field is a T
//   A | B          either

export type OutType =
  | { t: "name"; name: string }
  | { t: "list"; of: OutType }
  | { t: "tuple"; of: OutType[] }
  | { t: "object"; fields: { name: string; optional: boolean; type: OutType }[]; open: boolean; each?: OutType }
  | { t: "union"; of: OutType[] };

const NAMES = ["number", "string", "boolean", "null", "time", "value", "series", "stored series"];

/** Parses a declared output type; throws on text outside the vocabulary. */
export function parseOutType(text: string): OutType {
  const tokens = text.match(/stored series|\.\.\.|\[\]|[A-Za-z_][A-Za-z0-9_]*|[*?:,|()[\]{}]/g) ?? [];
  if (tokens.join("").replace(/\s/g, "") !== text.replace(/\s/g, "")) throw new Error(`'${text}' has characters outside the output-type vocabulary`);
  let i = 0;
  const peek = () => tokens[i];
  const take = (want?: string): string => {
    const tok = tokens[i++];
    if (tok === undefined || (want !== undefined && tok !== want)) throw new Error(`'${text}': expected ${want ?? "more"} at token ${i}, found ${tok ?? "the end"}`);
    return tok;
  };
  const union = (): OutType => {
    const of = [postfix()];
    while (peek() === "|") {
      take("|");
      of.push(postfix());
    }
    return of.length === 1 ? of[0] : { t: "union", of };
  };
  const postfix = (): OutType => {
    let ty = primary();
    while (peek() === "[]") {
      take("[]");
      ty = { t: "list", of: ty };
    }
    return ty;
  };
  const primary = (): OutType => {
    const tok = take();
    if (tok === "(") {
      const ty = union();
      take(")");
      return ty;
    }
    if (tok === "[") {
      const of = [union()];
      while (peek() === ",") {
        take(",");
        of.push(union());
      }
      take("]");
      return { t: "tuple", of };
    }
    if (tok === "{") {
      const fields: { name: string; optional: boolean; type: OutType }[] = [];
      let open = false;
      let each: OutType | undefined;
      while (peek() !== "}") {
        if (peek() === "...") {
          take("...");
          open = true;
        } else if (peek() === "*") {
          take("*");
          take(":");
          each = union();
        } else {
          const name = take();
          const optional = peek() === "?";
          if (optional) take("?");
          take(":");
          fields.push({ name, optional, type: union() });
        }
        if (peek() === ",") take(",");
      }
      take("}");
      return { t: "object", fields, open, each };
    }
    if (!NAMES.includes(tok)) throw new Error(`'${text}': '${tok}' is not an output type`);
    return { t: "name", name: tok };
  };
  const ty = union();
  if (i !== tokens.length) throw new Error(`'${text}': unexpected '${tokens[i]}'`);
  return ty;
}

/** The result as the tool gave it: its JSON value, or that it was stored. */
export type Received = { stored: true } | { stored: false; value: unknown };

const isTime = (v: unknown) => typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
const isValue = (v: unknown) => v === null || typeof v === "number";

/** Where `got` does not match `type`, the path and why; null when it matches. */
export function mismatch(type: OutType, got: Received, path = "output"): string | null {
  if (got.stored) return accepts(type, "stored series") ? null : `${path}: stored, which the type does not allow`;
  return check(type, got.value, path);
}

function accepts(type: OutType, name: string): boolean {
  if (type.t === "name") return type.name === name || (name === "stored series" && type.name === "series");
  return type.t === "union" && type.of.some((x) => accepts(x, name));
}

function check(type: OutType, v: unknown, path: string): string | null {
  switch (type.t) {
    case "name":
      switch (type.name) {
        case "number": return typeof v === "number" ? null : `${path}: ${show(v)} is not a number`;
        case "string": return typeof v === "string" ? null : `${path}: ${show(v)} is not text`;
        case "boolean": return typeof v === "boolean" ? null : `${path}: ${show(v)} is not true or false`;
        case "null": return v === null ? null : `${path}: ${show(v)} is not null`;
        case "time": return isTime(v) ? null : `${path}: ${show(v)} is not a time`;
        case "value": return isValue(v) ? null : `${path}: ${show(v)} is not a number or null`;
        case "series": return check(SERIES, v, path);
        case "stored series": return `${path}: ${show(v)} came back inline, not stored`;
      }
      return `${path}: unknown type ${type.name}`;
    case "list":
      if (!Array.isArray(v)) return `${path}: ${show(v)} is not a list`;
      for (let k = 0; k < v.length; k++) {
        const m = check(type.of, v[k], `${path}[${k}]`);
        if (m) return m;
      }
      return null;
    case "tuple":
      if (!Array.isArray(v) || v.length !== type.of.length) return `${path}: ${show(v)} is not a list of ${type.of.length}`;
      for (let k = 0; k < v.length; k++) {
        const m = check(type.of[k], v[k], `${path}[${k}]`);
        if (m) return m;
      }
      return null;
    case "object": {
      if (!v || typeof v !== "object" || Array.isArray(v)) return `${path}: ${show(v)} is not an object`;
      const o = v as Record<string, unknown>;
      for (const f of type.fields) {
        if (!(f.name in o)) {
          if (f.optional) continue;
          return `${path}.${f.name} is missing`;
        }
        const m = check(f.type, o[f.name], `${path}.${f.name}`);
        if (m) return m;
      }
      const declared = new Set(type.fields.map((f) => f.name));
      for (const [k, x] of Object.entries(o)) {
        if (declared.has(k)) continue;
        if (type.each) {
          const m = check(type.each, x, `${path}.${k}`);
          if (m) return m;
        } else if (!type.open) return `${path}.${k} is not declared`;
      }
      return null;
    }
    case "union": {
      const why = type.of.map((x) => check(x, v, path));
      return why.includes(null) ? null : why.filter(Boolean).join("; or ");
    }
  }
}

const SERIES = parseOutType("value[] | [time, value][] | [time[], value[]]");

function show(v: unknown): string {
  const s = JSON.stringify(v);
  return s === undefined ? String(v) : s.length > 60 ? `${s.slice(0, 57)}...` : s;
}
