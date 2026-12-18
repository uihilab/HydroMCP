// The analysis functions added as files in functions/: each file there exports one
// OwnFunction, with its group, keywords, searches and test cases, so adding a function is
// adding a file. They are listed after the functions in functions.ts, in the order of their
// file names. A file whose name starts with "_" is left out (a template, a draft).

import { readdirSync } from "node:fs";
import type { OwnFunction } from "./types.ts";

const FUNCTIONS_DIR = new URL("./functions/", import.meta.url);

const isOwnFunction = (v: unknown): v is OwnFunction =>
  !!v &&
  typeof v === "object" &&
  typeof (v as OwnFunction).name === "string" &&
  Array.isArray((v as OwnFunction).inputs) &&
  typeof (v as OwnFunction).run === "function";

/** The file each function in functions/ came from, by name, for the tests to name it. */
export const FILE_OF = new Map<string, string>();

/** Every function in a folder of function files. */
export async function loadFunctionFiles(dir: URL): Promise<OwnFunction[]> {
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.startsWith("_")).sort();
  const found: OwnFunction[] = [];
  for (const f of files) {
    const mod = await import(new URL(f, dir).href);
    const fns = Object.values(mod).filter(isOwnFunction);
    if (fns.length !== 1) throw new Error(`hydromcp/functions/${f} must export exactly one analysis function (found ${fns.length}).`);
    found.push(fns[0]);
    FILE_OF.set(fns[0].name, `src/hydromcp/functions/${f}`);
  }
  const dup = found.map((fn) => fn.name).find((n, i, all) => all.indexOf(n) !== i);
  if (dup) throw new Error(`two functions named '${dup}' in hydromcp/functions/.`);
  return found;
}

export const ADDED_FUNCTIONS: OwnFunction[] = await loadFunctionFiles(FUNCTIONS_DIR);
