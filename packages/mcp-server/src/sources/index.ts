// Every source that runs on an endpoint definition (types.ts) rather than HydroLang's
// generic retrieve. Each file in defs/ exports one SourceDef; they are collected here so
// adding a source is adding a file. The registry dispatches these sources (to the engine,
// or to the definition's native executor), and the catalog takes their datatypes and
// params from here (catalog/definitions.ts). A file whose name starts with "_" is left out (the
// template, _template.ts), and so is a source taken out in removed.ts.

import { readdirSync } from "node:fs";
import type { SourceDef } from "./types.ts";
import { REMOVED_SOURCES } from "./removed.ts";

const DEFS_DIR = new URL("./defs/", import.meta.url);

const isSourceDef = (v: unknown): v is SourceDef =>
  !!v && typeof v === "object" && typeof (v as SourceDef).source === "string" && Array.isArray((v as SourceDef).datatypes);

async function load(): Promise<SourceDef[]> {
  const files = readdirSync(DEFS_DIR).filter((f) => f.endsWith(".ts") && !f.startsWith("_")).sort();
  const defs: SourceDef[] = [];
  for (const f of files) {
    const mod = await import(new URL(f, DEFS_DIR).href);
    const found = Object.values(mod).filter(isSourceDef);
    if (found.length !== 1) throw new Error(`sources/defs/${f} must export exactly one SourceDef (found ${found.length}).`);
    defs.push(found[0]);
  }
  const dup = defs.map((d) => d.source).find((s, i, all) => all.indexOf(s) !== i);
  if (dup) throw new Error(`two definitions for source '${dup}' in sources/defs/.`);
  for (const id of Object.keys(REMOVED_SOURCES)) {
    if (!defs.some((d) => d.source === id)) throw new Error(`sources/removed.ts: '${id}' is not a source in sources/defs/.`);
  }
  return defs.filter((d) => !(d.source in REMOVED_SOURCES));
}

export const SOURCE_DEFS: SourceDef[] = await load();
