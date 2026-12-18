// Retriever registry. Every executable source has an endpoint definition (sources/defs/):
// the engine runs it, or the definition's native adapter where the engine can't (WaterML,
// SOAP networks, WFS, ImageServer, …). A source is `executable` iff getRetriever returns
// non-null; the catalog's executable flag mirrors this set. Sources catalogued for
// discovery but without a definition fail closed.

import type { RetrievedSeries } from "./usgs.ts";
import { SOURCE_DEFS } from "../sources/index.ts";
import { retrieveFromDef } from "../sources/engine.ts";
import { envVarForSource } from "./keys.ts";

/** Server-side API key + the header/param name to inject it under. Never logged. */
export interface RetrievalAuth {
  keyName: string;
  key: string;
}

export type Retriever = (
  datatype: string,
  params: Record<string, unknown>,
  auth?: RetrievalAuth
) => Promise<RetrievedSeries>;

const DEFINED = new Map(SOURCE_DEFS.map((d) => [d.source, d]));

/** False for a datatype its definition marks public (sent without the key, so it needs
 *  none) even though the source as a whole is key-gated; true otherwise. */
export function datatypeNeedsKey(source: string, datatype: string): boolean {
  return !DEFINED.get(source)?.auth?.publicDatatypes?.includes(datatype);
}

/** The env var holding the key for this datatype: the source's HYDRO_KEY_<SOURCE>
 *  unless its definition gives the datatype a key of its own. */
export function keyEnvVar(source: string, datatype?: string): string {
  return (datatype && DEFINED.get(source)?.auth?.keyEnv?.[datatype]) || envVarForSource(source);
}

/** True when the source's definition says its API works without a key. */
export function keyOptional(source: string): boolean {
  return DEFINED.get(source)?.auth?.optional === true;
}

/** The retriever for a source, or null if it's discovery-only (fail closed). */
export function getRetriever(source: string): Retriever | null {
  const def = DEFINED.get(source);
  return def ? (dt, p, auth) => retrieveFromDef(def, dt, p, auth) : null;
}

/** All sources that can actually execute. */
export const EXECUTABLE_SOURCES: string[] = [...DEFINED.keys()];

/** True if the source's definition has this datatype. A catalogued datatype of a
 *  non-executable source is discovery-only; getRetriever already fails those closed. */
export function isDatatypeExecutable(source: string, datatype: string): boolean {
  const def = DEFINED.get(source);
  return !def || def.datatypes.some((d) => d.datatype === datatype);
}
