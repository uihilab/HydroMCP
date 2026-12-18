// What each HydroLang function's code reads from its { params, args, data } argument, found by
// scanning the vendored source. A description is checked against this: a field the code reads
// and the description never names is one a caller cannot know to pass.
//
// The scan is of the text, not a parse. It sees destructuring (`const { a, b } = params`),
// defaults in the signature (`params = { q1: 0.25 }`), and property reads (`params.a`,
// `args["b"]`). It does not follow a container handed whole to another function.

export type Container = "params" | "args" | "data";
export const CONTAINERS: readonly Container[] = ["params", "args", "data"];

/** Members of arrays, objects and strings, which are not fields of the caller's input. */
const BUILT_IN = new Set(
  ("length map filter reduce forEach slice sort push concat join flat flatMap some every find findIndex indexOf " +
    "includes keys values entries reverse splice shift unshift pop fill toString hasOwnProperty constructor " +
    "trim split replace toLowerCase toUpperCase toFixed").split(" ")
);

/** The source with comments blanked out. Strings are kept, since `params["x"]` names a field,
 *  unless `strings` is false: an error message reading "data. Expected an array" names none. */
export function stripComments(src: string, strings = true): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const two = src.slice(i, i + 2);
    if (two === "//") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (two === "/*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      out += " ";
    } else if (c === '"' || c === "'" || c === "`") {
      const start = i++;
      while (i < src.length && src[i] !== c) i += src[i] === "\\" ? 2 : 1;
      i++;
      out += strings ? src.slice(start, i) : c + c;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The index of the brace that closes the one at `open`, skipping strings and comments. -1 when unbalanced. */
export function closingBrace(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 1;
    } else if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < src.length && src[i] !== c) i += src[i] === "\\" ? 2 : 1;
    } else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

/** The body of a function given as source text: what follows its parameter list. */
export function functionBody(source: string): string {
  let depth = 0;
  for (let i = source.indexOf("("); i >= 0 && i < source.length; i++) {
    if (source[i] === "(") depth++;
    else if (source[i] === ")" && --depth === 0) return source.slice(i + 1);
  }
  return source;
}

/** The entries of a `{ ... }` group, split on the commas that are not inside a nested group. */
function entries(inner: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    else if (c === "," && depth === 0) {
      out.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  out.push(inner.slice(start));
  return out.map((e) => e.trim()).filter(Boolean);
}

/** The names a destructuring pattern or an object literal gives: `a, b = 1, c: d` → a, b, c. */
function keysOf(inner: string): string[] {
  return entries(inner)
    .map((e) => e.replace(/^\.\.\./, "").split(/[:=]/)[0].trim())
    .filter((k) => /^[A-Za-z_$][\w$]*$/.test(k));
}

/** The fields of each container that the function's code reads. */
export function fieldsRead(signature: string, body: string): Record<Container, string[]> {
  const found: Record<Container, Set<string>> = { params: new Set(), args: new Set(), data: new Set() };
  const quoted = stripComments(body);
  const code = stripComments(body, false);

  // The signature: `params = { q1: 0.25 }` (a default) or `params: { a, b }` (a pattern).
  const sig = signature.trim();
  if (sig.startsWith("{")) {
    const end = closingBrace(sig, 0);
    for (const entry of entries(sig.slice(1, end < 0 ? undefined : end))) {
      const m = entry.match(/^(params|args|data)\s*[:=]\s*\{([\s\S]*)\}$/);
      if (m) for (const k of keysOf(m[2])) found[m[1] as Container].add(k);
    }
  }

  // `const { a, b = 2 } = params`, also `= params || {}`.
  for (const m of code.matchAll(/\}\s*=\s*(params|args|data)\b(?!\s*[.[(])/g)) {
    let depth = 0;
    let open = -1;
    for (let i = m.index!; i >= 0; i--) {
      if (code[i] === "}") depth++;
      else if (code[i] === "{" && --depth === 0) { open = i; break; }
    }
    if (open >= 0) for (const k of keysOf(code.slice(open + 1, m.index!))) found[m[1] as Container].add(k);
  }

  // `params.a`, `args?.b`, `data["c"]`.
  for (const m of code.matchAll(/(?<![\w$.])(params|args|data)\s*\??\.\s*([A-Za-z_$][\w$]*)/g)) {
    // `data.length` is an array's length; `params.length` is a field a caller sends.
    if (m[1] !== "data" || !BUILT_IN.has(m[2])) found[m[1] as Container].add(m[2]);
  }
  for (const m of quoted.matchAll(/(?<![\w$.])(params|args|data)\s*\[\s*["']([^"']+)["']\s*\]/g)) {
    found[m[1] as Container].add(m[2]);
  }

  return { params: [...found.params], args: [...found.args], data: [...found.data] };
}
