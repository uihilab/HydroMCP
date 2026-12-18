// What the caller should know about a run that the result alone doesn't say: whose
// fault a failed op is, and what an op's output lacks.
//
// Whose fault a failed op is. The ops' own refusals say what to change, and
// pass as they are. An error from a library under them (GDAL through gdal-async or its command
// line, turf, arquero) is in the library's words, which don't say whether to change the call, the
// input or nothing, so it is labelled:
//   request  - a param value the library refused: change the params
//   either   - the words fit a param as well as the input (a point that won't transform, a
//              window outside the raster, no reason given): check the params first
//   input    - the data in a handle the library couldn't use: a different or prepared input
//   resources - out of memory or time: a smaller input
//   fault    - a failure in the service itself (a JavaScript error): not the caller's to fix
// The host turns the kind into a line of what to do (packages/mcp-server/src/geo/remote.ts).
// A param mistake filed as the input sent a client to change a handle that was fine: a missing
// --resolution, a byte type for -9999, a date as a subset bound, SQL on a table not there.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const RESOURCES = /out of memory|cannot allocate|bad_alloc|ENOMEM|ran out of memory|did not finish within|Invalid (typed )?array length|Array buffer allocation failed/i;
const REQUEST =
  /\boption\b|\bargument\b|invalid value|is not a valid|should be|must be|must specify|mutually exclusive|is required|unknown (field|column|function)|undefined function|no such (table|column|function)|unrecognized|syntax error|parse error|expected .* got|cannot be represented as data type|with no specified mapping|non numeric bound/i;
const EITHER = /transforming point|coordinate transformation failed|falls (completely )?outside|does not (intersect|overlap)|without saying why/i;

/** The line of source code a stack frame points to, or null. */
function frameLine(frame) {
  const m = /\(?((?:file:\/\/)?\/[^():]+):(\d+):\d+\)?$/.exec(frame.trim());
  if (!m) return null;
  try {
    const path = m[1].startsWith("file://") ? fileURLToPath(m[1]) : m[1];
    return { path, text: readFileSync(path, "utf8").split("\n")[Number(m[2]) - 1] ?? "" };
  } catch {
    return null;
  }
}

/** The kind of a failed op's error: "refusal" (ours, as written) or one of the kinds above. */
export function classifyError(e) {
  const message = e instanceof Error ? e.message : String(e);
  if (!(e instanceof Error)) return "fault";
  // GDAL's command line, run by gdal/ops.mjs: its words, after "GDAL".
  if (/^GDAL\b/.test(message)) return library(message);
  // JavaScript's own errors (reading a property of undefined) are faults; a RangeError can be an
  // array too large to allocate, and a SyntaxError is a handle's text that isn't JSON.
  if (e instanceof RangeError && RESOURCES.test(message)) return "resources";
  if (e instanceof SyntaxError) return "input";
  if (e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError) return "fault";
  const top = (e.stack ?? "").split("\n").find((l) => /^\s+at /.test(l));
  const at = top ? frameLine(top) : null;
  // Thrown where our code builds the message: a refusal of ours.
  if (at && !at.path.includes("/node_modules/") && /new Error\(|reject\(/.test(at.text)) return "refusal";
  // A library's: a JavaScript library's own code, or a native call (gdal-async) from a line of ours.
  return library(message);
}

/** A library's message: out of memory or time, a param it refused, words that fit a param or the
 *  input, or else the data it was given. */
function library(message) {
  return RESOURCES.test(message) ? "resources" : REQUEST.test(message) ? "request" : EITHER.test(message) ? "either" : "input";
}

/**
 * Notes on what an op produced that the caller can't see and should act on, whatever the op: a
 * raster with no CRS, and a result with no values. A note, not a refusal: an empty clip can be
 * the right answer. An op that already said so in its own words gets no second note.
 */
export function checkOutput(result) {
  const d = result.descriptor, s = result.summary;
  if (!d || !s || typeof s !== "object") return;
  const said = typeof s.note === "string" ? s.note : "";
  const notes = [];
  const stats = s.stats;
  if (stats && stats.cells > 0 && stats.noData === stats.cells && !/no-data|no values/i.test(said)) {
    notes.push("Every cell of the result is no-data: check that the area, times or range asked for overlap the input's values.");
  }
  if (d.noCrs && (d.kind ?? "raster") === "raster" && !/no CRS/i.test(said)) {
    notes.push("This raster has no CRS, so it can't be placed on the ground: a clip, reprojection or zonal statistics on it will fail or be wrong.");
  }
  if (notes.length) s.note = [said, ...notes].filter(Boolean).join(" ");
}
