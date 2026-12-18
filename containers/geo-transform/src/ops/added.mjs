// The geo ops added as files in added/, one op to a file, and the ops taken out in removed.mjs.
// A file is one of three kinds:
//
//   An op of our own, with `run`:   { id: "<raster|vector|table>.<name>", summary, …, run }
//   One of GDAL's algorithms:        { gdal: "<group>.<name>", summary, group, keywords, example }
//   The work of a remote analysis    { id: "model.<name>", internal: true, summary, …, run }
//   function (src/hydromcp/functions/ in the server), which the server calls by id and callers
//   never see: it is not listed, so it has no group, keywords or searches. It takes its series in
//   params, and with background: true it can run as a job; its run is then given hooks: call
//   hooks.started() when the work begins and hooks.progress({ done, total, unit }) as it goes,
//   which check_job reports, and stop when hooks.cancelled settles. Its cases are optional.
//
// meta.mjs, gdal/listing.mjs, gdal/overlay.mjs and ops/gdal-relay.mjs add each file's entries
// after their own, and index.mjs registers each op of our own, so adding an op is adding its file
// and taking one out is deleting it. A file whose name starts with "_" is left out (a template).
//
// This module and the files it loads are read where the service's packages are not installed
// (the server's tests read the op descriptions, packages/mcp-server/test/geo-ops.ts): a file
// imports what its `run` needs inside `run`, with `await import(...)`, never at its top.

import { readdirSync } from "node:fs";
import { REMOVED } from "./removed.mjs";

export { REMOVED };

const DIR = new URL("./added/", import.meta.url);
const KINDS = ["raster", "vector", "table"];
// An internal op only: callers never see it.
const INTERNAL_KINDS = ["model"];

/** Load every op file in a folder: { ops: ours, gdal: GDAL's }, each with its `file`. */
export async function loadOpFiles(dir = DIR) {
  const ops = [];
  const gdal = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".mjs") && !n.startsWith("_")).sort()) {
    let mod;
    try {
      mod = await import(new URL(f, dir).href);
    } catch (e) {
      // A package the host lacks (GDAL, turf, arquero) is imported at the top of the file.
      const missing = e.code === "ERR_MODULE_NOT_FOUND" || /Cannot find (package|module)/.test(e.message);
      throw new Error(`ops/added/${f} could not be loaded (${e.message}).${missing ? " Import what run needs inside run, with await import(...), not at the top of the file." : ""}`);
    }
    const found = Object.values(mod).filter((v) => v && typeof v === "object" && (typeof v.id === "string" || typeof v.gdal === "string"));
    if (found.length !== 1) throw new Error(`ops/added/${f} must export exactly one op (found ${found.length}).`);
    const op = { ...found[0], file: `containers/geo-transform/src/ops/added/${f}` };
    if (typeof op.gdal === "string") {
      if (typeof op.run === "function") throw new Error(`ops/added/${f}: a GDAL algorithm (gdal) has no run of its own.`);
      gdal.push({ ...op, id: `gdal.${op.gdal}` });
    } else {
      const kind = op.id.split(".")[0];
      if (op.id.split(".").length < 2 || !(KINDS.includes(kind) || (INTERNAL_KINDS.includes(kind) && op.internal === true))) {
        throw new Error(`ops/added/${f}: id must be <raster|vector|table>.<name>, or model.<name> with internal: true (it is '${op.id}').`);
      }
      if (typeof op.run !== "function") throw new Error(`ops/added/${f}: an op of our own needs run.`);
      ops.push(op);
    }
  }
  const ids = [...ops, ...gdal].map((o) => o.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) throw new Error(`two files in ops/added/ add ${dup}.`);
  return { ops, gdal };
}

const loaded = await loadOpFiles();
/** Ops of our own, added as files. */
export const ADDED_OPS = loaded.ops;
/** GDAL algorithms offered by a file in added/, as { gdal: "<group>.<name>", id: "gdal.…", … }. */
export const ADDED_GDAL = loaded.gdal;

/** The description of an added op of our own, as OP_META holds one: its file's fields but run,
 *  its cases and searches, and what places it in the list. */
export function metaOf(op) {
  const { id, file, run, cases, searches, group, keywords, ...meta } = op;
  return meta;
}
