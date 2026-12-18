// The geo tools: list_geo_ops, describe_geo_op and run_geo_op, the same
// find / describe / run shape as the gateway and the datasource tools, over the transform
// service's raster, vector and table ops. The op descriptors live with the op code
// (containers/geo-transform/src/ops/meta.mjs) and are fetched from the service (GET /ops,
// geo/ops-registry.ts), so nothing about an op is written twice.

import { z } from "zod";
import { DATA_CARD_META } from "../cards/register.ts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerContext } from "../context.ts";
import { runTransform } from "../geo/remote.ts";
import { listOps, type OpDescriptor } from "../geo/ops-registry.ts";
import { geoIndex, findOps, flow, resolveOp, unresolved, OTHER } from "../geo/find.ts";
import { textReply, errorReply, type ToolReply } from "../lib/tool-io.ts";
import { validateParams } from "../lib/validate.ts";
import { coerceParams, paramsObject } from "../geo/coerce.ts";
import { editDistance, nearestParams } from "../catalog/suggest.ts";
import { rangeWarnings } from "../geo/ranges.ts";
import { fieldWarnings, layerFields, namesFields } from "../geo/fields.ts";
import { drawsViews } from "./jobs.ts";

const NAMESPACES = ["raster", "vector", "table"] as const;

/** run_geo_op's arguments, and other names a caller gives the op's id. */
const RUN_ARGUMENTS = ["id", "handle", "handleB", "params", "session", "wait"];
const OP_NAMES = ["op", "operation", "opId", "op_id"];

/** What to say about an argument sent beside id that is no param of the op: the argument or
 *  param it most likely meant. */
function besideOpId(k: string, op: OpDescriptor): string {
  const [argument] = RUN_ARGUMENTS.filter((n) => editDistance(k.toLowerCase(), n.toLowerCase()) <= 2);
  if (argument) return `run_geo_op has no argument '${k}'; did you mean '${argument}'?`;
  const near = nearestParams(k, op.params);
  return `'${k}' is neither an argument of run_geo_op (${RUN_ARGUMENTS.join(", ")}) nor a param of ${op.id}${near.length ? `; did you mean params.${near[0]}?` : "."} describe_geo_op("${op.id}") has its params.`;
}

/** The kind of handle an op reads: its namespace, or for GDAL's algorithms (`gdal.raster.slope`)
 *  what it consumes. */
const kindOf = (op: OpDescriptor): (typeof NAMESPACES)[number] => {
  const ns = op.id.slice(0, op.id.indexOf("."));
  return (NAMESPACES as readonly string[]).includes(ns) ? (ns as (typeof NAMESPACES)[number]) : ((op.consumes?.kind ?? "raster") as (typeof NAMESPACES)[number]);
};

/** The call's params with a param given under another of its names (toCrs for output-crs, the
 *  name it had before it took GDAL's, or the name another op uses for the same idea) put under
 *  the op's own. Both given: left as they are, and the check refuses the other name. The same
 *  for a value under its former spelling ('near' for 'nearest'), and for `width` and `height`
 *  where the op now takes GDAL's `size`, [width, height]. */
export function canonicalParams(op: OpDescriptor, params: Record<string, unknown>): Record<string, unknown> {
  const out = { ...params };
  for (const p of op.params) {
    for (const alias of p.aliases ?? []) {
      if (alias in out && !(p.name in out)) {
        out[p.name] = out[alias];
        delete out[alias];
      }
    }
    if (p.name === "size" && !("size" in out) && ("width" in out || "height" in out) && !op.params.some((x) => x.name === "width" || x.name === "height")) {
      // One of the two alone is 0 where the op lets the other follow from the extent.
      out.size = [out.width ?? 0, out.height ?? 0].map((v) => (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : v));
      delete out.width;
      delete out.height;
    }
    const value = out[p.name];
    if (typeof value === "string" && p.valueAliases && Object.hasOwn(p.valueAliases, value)) out[p.name] = p.valueAliases[value];
  }
  return out;
}

/** Everything wrong with a call, checked before anything is written or sent:
 *  its params against the op's descriptor, and its input handles against what the op
 *  consumes. Empty when the call can run. */
async function callProblems(
  ctx: ServerContext,
  op: OpDescriptor,
  a: { handle: string; handleB?: string; params: Record<string, unknown>; session?: string }
): Promise<string[]> {
  const problems = validateParams(op.params, a.params, { what: op.id, describeCall: `describe_geo_op("${op.id}")`, strictTypes: true });
  const need = op.consumes?.kind ?? op.id.split(".")[0];
  let input;
  try {
    input = await ctx.store.getDescriptor(a.handle);
  } catch {
    return [...problems, `'${a.handle}' isn't a stored handle. Use a handle from an earlier tool's reply.`];
  }
  const what = [input.dtype, input.standard_name].filter(Boolean).join(", ");
  // A stored timeseries is a table of time and value to a table op.
  const fits = input.kind === need || (need === "table" && input.kind === "timeseries");
  if (!fits) {
    problems.push(`Got a ${input.kind} handle${what ? ` (${what})` : ""}; ${op.id} needs a ${need}${op.consumes ? `: ${op.consumes.description}` : ""}.`);
  } else if (op.forGeotiff && input.dtype === "image/tiff") {
    // A gridded-file op given a GeoTIFF: said first, since the params' problems don't matter then.
    problems.unshift(`${op.id} reads GRIB, NetCDF and Zarr files, and this handle is a GeoTIFF: ${op.forGeotiff}.`);
  } else if (input.method && op.consumes?.notFrom?.includes(input.method)) {
    // Another op's output where the op needs what that op started from (flow directions where
    // a DEM is needed): name the handle it came from.
    const parent = input.derived_from?.[0];
    problems.push(
      `This raster is ${input.method}'s output, not ${op.consumes.description}.` +
        (parent ? ` Pass the raster it was made from instead: ${parent}.` : "")
    );
  }
  if (op.handleB && !a.handleB) problems.push(`${op.id} needs a second input, handleB: ${op.handleB}.`);
  if (!op.handleB && a.handleB) problems.push(`${op.id} takes one input; drop handleB.`);
  // The second input's kind, checked here: the op would refuse it with GDAL's words for a file
  // it can't open.
  if (op.handleB && a.handleB) {
    let other;
    try {
      other = await ctx.store.getDescriptor(a.handleB);
    } catch {
      problems.push(`handleB '${a.handleB}' isn't a stored handle. Use a handle from an earlier tool's reply.`);
    }
    const needB = op.handleBKind;
    if (other && needB && other.kind !== needB && !(needB === "table" && other.kind === "timeseries")) {
      const whatB = [other.dtype, other.standard_name].filter(Boolean).join(", ");
      problems.push(`handleB is a ${other.kind} handle${whatB ? ` (${whatB})` : ""}; ${op.id} needs a ${needB} there: ${op.handleB}.`);
    }
  }
  problems.push(...(await handleParams(ctx, op, a.params)).problems);
  if (a.session !== undefined && !(await sessionExists(ctx, a.session))) {
    problems.push(`'${a.session}' isn't a session of this workspace. Leave session out to use the current one.`);
  }
  return problems;
}

/**
 * The params whose value is a handle: a GDAL algorithm's other datasets (`zones`, `like`,
 * `mask`, ...) and its further inputs (`input`). Each must be a stored handle of a
 * kind the param takes. `more` names each for the service: `param.<name>` (`.<i>` in a list),
 * and `input.<i>` for further inputs.
 */
async function handleParams(
  ctx: ServerContext,
  op: OpDescriptor,
  params: Record<string, unknown>
): Promise<{ problems: string[]; more: Record<string, string> }> {
  const problems: string[] = [];
  const more: Record<string, string> = {};
  for (const p of op.params) {
    if (!/^handle(\[\])?$/.test(p.type) || params[p.name] === undefined) continue;
    const list = p.type === "handle[]";
    const values = list && Array.isArray(params[p.name]) ? (params[p.name] as unknown[]) : [params[p.name]];
    if (list !== Array.isArray(params[p.name])) {
      problems.push(`Param '${p.name}' is ${list ? "a list of handles" : "one handle"}, e.g. ${list ? '["ws://…"]' : '"ws://…"'}.`);
      continue;
    }
    for (const [i, h] of values.entries()) {
      if (typeof h !== "string") { problems.push(`Param '${p.name}' takes handles from earlier tools' replies; got ${JSON.stringify(h)}.`); continue; }
      let d;
      try {
        d = await ctx.store.getDescriptor(h);
      } catch {
        problems.push(`Param '${p.name}': '${h}' isn't a stored handle. Use a handle from an earlier tool's reply.`);
        continue;
      }
      if (p.kinds?.length && !p.kinds.includes(d.kind)) problems.push(`Param '${p.name}' takes a ${p.kinds.join(" or ")} handle; '${h}' is a ${d.kind}.`);
      more[p.name === "input" ? `input.${i + 1}` : list ? `param.${p.name}.${i + 1}` : `param.${p.name}`] = h;
    }
  }
  return { problems, more };
}

/** Whether `id` is a stored session. An id that isn't one fails in Postgres's words, and only
 *  after the op has run. */
async function sessionExists(ctx: ServerContext, id: string): Promise<boolean> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return false;
  const { rowCount } = await ctx.store.pool.query("SELECT 1 FROM session WHERE session_id = $1::uuid", [id]);
  return (rowCount ?? 0) > 0;
}

/** Text cut to `width` characters at a word, with an ellipsis when cut. */
function cut(text: string, width: number): string {
  if (text.length <= width) return text;
  const at = text.lastIndexOf(" ", width - 1);
  return text.slice(0, at > width / 2 ? at : width - 1).replace(/[\s,;:.(—-]+$/, "") + "…";
}

const UNAVAILABLE = (e: unknown): ToolReply => errorReply(`geo runtime unavailable (${(e as Error).message}). Is the transform container running?`);

/** The units of what an op gives: one the op names, or the one a param of it chooses. A unit
 *  given as the input's ("the DEM's elevation units") is the input's, worked out by the runner. */
function outputUnits(op: { produces?: { units?: string; unitsBy?: { param: string; by: Record<string, string>; default: string } } }, params: unknown): string | undefined {
  const by = op.produces?.unitsBy;
  if (by) {
    const chosen = (params as Record<string, unknown> | undefined)?.[by.param];
    return by.by[typeof chosen === "string" && chosen in by.by ? chosen : by.default];
  }
  return op.produces?.units;
}

export function registerGeoTransformTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "list_geo_ops",
    {
      title: "List geo-transform ops",
      description:
        "Find a geo op for a stored raster (DEM hydrology, terrain, reprojection, clipping, zonal statistics, " +
        "GRIB/NetCDF/Zarr), vector layer or table, ours or GDAL's (gdal.*). `filter` searches by task ('delineate " +
        "a watershed'); without it, every op by group with what it takes and returns. Then describe_geo_op, " +
        "run_geo_op. Elsewhere: data (retrieve_data, which subsets at the source), series statistics " +
        "(list_analysis_functions), charts (make_chart).",
      inputSchema: {
        namespace: z.enum(NAMESPACES).optional().describe("Only ops on this kind of input."),
        filter: z.string().optional().describe("A few words: the task or the op's name."),
        limit: z.number().int().positive().default(40).describe("Most ops a search returns."),
      },
    },
    async (a): Promise<ToolReply> => {
      let all;
      try {
        all = await listOps();
      } catch (e) {
        return UNAVAILABLE(e);
      }
      // A delisted op is out of the listing and the search; its id still describes and runs.
      const { ops: ordered, index } = geoIndex(all.filter((o) => !o.delisted));
      const ops = a.namespace ? ordered.filter((o) => kindOf(o) === a.namespace) : ordered;
      const row = (o: OpDescriptor) => ({ id: o.id, summary: o.summary, takes: flow(o), group: o.group ?? OTHER });
      const line = (width: number) => (r: { id: string; summary: string; takes: string }) => `  ${r.id} (${r.takes}) — ${cut(r.summary, width)}`;
      const filter = a.filter?.trim();

      if (filter) {
        // By keyword and by shared words: one list, best first.
        const found = findOps(ops, filter, a.limit);
        const HOW = { keyword: "keyword", group: "its group", other: "some words", words: "shared words" } as const;
        const rows = found.rows.map((r) => ({ ...row(r.op), match: r.match, matched: r.matched }));
        const sure = rows.some((r) => r.match === "keyword" || r.match === "group");
        // What a caller should make of the list, in the structured reply too: some clients show a
        // model only that.
        const note = !rows.length
          ? `No op matched '${filter}'${a.namespace ? ` among the ${a.namespace} ops` : ""}. Call list_geo_ops with no filter to see every op by group.`
          : !sure
            ? `No keyword matched '${filter}': these are the nearest ops, and none may do the task. Read what each does, or call list_geo_ops with no filter to see every op by group.`
            : found.moreOther ? `${found.moreOther} more possible by some words. Use more words, or call with no filter to see every op by group.` : undefined;
        const text = rows.length
          ? [
              `Ops for '${filter}', best first (how each was found in brackets).`,
              ...rows.map((r) => `${line(160)(r)} [${HOW[r.match]}${r.match === "keyword" || r.match === "words" ? `: ${r.matched.slice(0, 2).join(", ")}` : ""}]`),
              ...(note ? [note] : []),
            ].join("\n")
          : note!;
        return textReply(text, { total: rows.length + found.moreOther, shown: rows.length, ...(note ? { note } : {}), ops: rows });
      }

      // Every op, by group, so none is out of sight behind a cut.
      const rows = ops.map(row);
      const lines = [`${rows.length} op(s), by group. Each: id (what it takes → what it returns) — what it does.`];
      for (const g of index.groupOrder) {
        const inGroup = rows.filter((r) => r.group === g);
        if (inGroup.length) lines.push(`${g}:`, ...inGroup.map(line(90)));
      }
      return textReply(lines.join("\n"), { total: rows.length, shown: rows.length, ops: rows });
    }
  );

  server.registerTool(
    "describe_geo_op",
    {
      title: "Describe a geo-transform op",
      description:
        "What one op from list_geo_ops takes and returns: its input, params (types, units, allowed " +
        "values, defaults), pitfalls and an example. Read it before run_geo_op.",
      inputSchema: { id: z.string().describe("Op id, e.g. 'raster.watershed'.") },
    },
    async ({ id }): Promise<ToolReply> => {
      let found;
      try {
        found = resolveOp(await listOps(), id);
      } catch (e) {
        return UNAVAILABLE(e);
      }
      if (!("op" in found)) return errorReply(unresolved(id, found));
      const op = found.op;
      const renamed = op.aliases?.includes(id) ? `('${id}' was renamed to ${op.id}; both work.)\n` : "";
      const delisted = op.delisted ? `(No longer listed: ${op.delisted.by} replaces it: ${op.delisted.why}. This id still runs.)\n` : "";
      const params = op.params.length
        ? op.params.map((p) => {
            const bits = [`${p.name}${p.required ? "*" : ""}`, p.type];
            if (p.units) bits.push(`units: ${p.units}`);
            if (p.min !== undefined || p.max !== undefined) bits.push(`range: ${p.min ?? "…"} to ${p.max ?? "…"}`);
            if (p.allowed?.length) bits.push(`one of: ${p.allowed.join(", ")}`);
            if (p.default !== undefined) bits.push(`default: ${JSON.stringify(p.default)}`);
            if (p.example !== undefined) bits.push(`e.g. ${typeof p.example === "string" ? p.example : JSON.stringify(p.example)}`);
            if (p.description) bits.push(p.description);
            return `  ${bits.join(" — ")}`;
          }).join("\n")
        : "  (none)";
      const lines = [
        `${renamed}${delisted}${op.id}`,
        ...(op.gdalSummary ? [`  (GDAL's own description: ${op.gdalSummary})`] : []),
        op.summary,
        op.consumes ? `  input: a ${op.consumes.kind} handle: ${op.consumes.description}` : null,
        op.forGeotiff ? `  for a GeoTIFF: ${op.forGeotiff}` : null,
        op.handleB ? `  handleB: ${op.handleB}` : null,
        op.produces
          ? `  returns: ${op.produces.kind === "inline" ? "inline" : op.produces.kind === "artifact" ? "a picture handle" : `a ${op.produces.kind} handle`}: ${op.produces.description}${op.produces.units ? ` (${op.produces.units})` : ""}`
          : `  returns: ${op.returns}`,
        op.notes ? `  note: ${op.notes}` : null,
        `  params [* = required]:\n${params}`,
        op.example ? `  example: run_geo_op(id="${op.id}", handle=<${op.example.input}>, params=${JSON.stringify(op.example.params)})` : null,
      ];
      const text = lines.filter((l) => l !== null).join("\n");
      // The search words and list order are for finding an op, not for calling it; a param's other
      // names are taken quietly, not offered.
      const { keywords: _k, rank: _r, ...rest } = op;
      const descriptor = { ...rest, params: rest.params.map(({ aliases: _a, valueAliases: _v, ...p }) => p) };
      return textReply(text, { descriptor: descriptor as unknown as Record<string, unknown> });
    }
  );

  server.registerTool(
    "run_geo_op",
    {
      title: "Run a geo-transform op",
      // Its result as a card where the client draws views.
      _meta: DATA_CARD_META,
      description:
        "Run one op on handles from retrieve_data or an op, not inline data. The result is a new handle for the next op's handle " +
        "or handleB; the reply says what it holds. Reports reply inline (raster.info, raster.extractPoint, " +
        "raster.zonalStats; GDAL's info, compare, pixel-info, export-schema). A GDAL algorithm's other datasets (zones, like, mask) are params " +
        "whose value is a handle. A call that can't run is refused, usually with what to change.",
      // Arguments the tool doesn't have are kept, to be read below: until 2026-10-15 `op` for
      // `id` got "Required at id", and a param sent beside id was dropped without a word.
      inputSchema: z
        .object({
          id: z.string().optional().describe("Op id, e.g. 'raster.reproject'."),
          handle: z.string().optional().describe("The input's handle (raster, vector or table)."),
          handleB: z.string().optional().describe("The second input's handle, for ops that take one."),
          params: z.preprocess(paramsObject, z.record(z.unknown()).default({})).describe("The op's params (describe_geo_op)."),
          session: z.string().optional().describe("Session id."),
          wait: z.number().optional().describe("For an op that may run long: seconds to wait before it is handed back as a job to follow with check_job (default: the server's, 30 unless set)."),
        })
        .passthrough(),
    },
    async (given): Promise<ToolReply> => {
      const sent = given as Record<string, unknown>;
      const id = [given.id, ...OP_NAMES.map((k) => sent[k])].find((v): v is string => typeof v === "string" && v.trim() !== "");
      if (!id) return errorReply("run_geo_op needs id: the op's id, as list_geo_ops gives it, e.g. 'raster.reproject'.");
      if (!given.handle) {
        const near = Object.keys(sent).find((k) => k !== "handleB" && editDistance(k.toLowerCase(), "handle") <= 2);
        return errorReply(`run_geo_op needs handle: the ws:// handle of the input, from retrieve_data or an earlier op${near ? ` ('${near}' isn't an argument: did you mean 'handle'?)` : ""}. describe_geo_op("${id}") says what it takes.`);
      }
      // The kind of the input settles a name two ops share ("reproject" on a raster or a layer).
      const input = await ctx.store.getDescriptor(given.handle).catch(() => undefined);
      const kind = input?.kind;
      let found;
      try {
        found = resolveOp(await listOps(), id, kind);
      } catch (e) {
        return UNAVAILABLE(e);
      }
      if (!("op" in found)) return errorReply(unresolved(id, found));
      const op = found.op;
      // A param of the op sent beside id is read as one; anything else beside id is refused.
      const params: Record<string, unknown> = { ...given.params };
      const refused: string[] = [];
      for (const k of Object.keys(sent).filter((k) => !RUN_ARGUMENTS.includes(k) && !OP_NAMES.includes(k))) {
        const param = op.params.find((p) => p.name === k || p.aliases?.includes(k));
        if (param && params[k] === undefined) params[k] = sent[k];
        else refused.push(besideOpId(k, op));
      }
      if (refused.length) return errorReply(refused.join(" "));
      const a = { id, handle: given.handle, handleB: given.handleB, session: given.session, params: coerceParams(op, canonicalParams(op, params)) };
      // Coordinates that can't be what they say, and a field the layer doesn't have, are warned
      // of, not refused (geo/ranges.ts, geo/fields.ts).
      const warnings = rangeWarnings(op, a.params, input?.crs ?? undefined);
      // Our own vector ops refuse a field the layer doesn't have in their own words; GDAL's
      // stop without saying why, or run on zeros.
      if (kind === "vector" && op.id.startsWith("gdal.") && namesFields(a.params)) {
        const fields = layerFields(await ctx.get(a.handle).catch(() => null));
        if (fields?.size) warnings.push(...fieldWarnings(a.params, fields));
      }
      const problems = await callProblems(ctx, op, a);
      if (problems.length) {
        const warned = warnings.length ? `\n${warnings.map((w) => `Warning: ${w}`).join("\n")}` : "";
        return errorReply(`${op.id} wasn't run:\n${problems.map((p) => `- ${p}`).join("\n")}\ndescribe_geo_op("${op.id}") has its params and input.${warned}`);
      }
      const { more } = await handleParams(ctx, op, a.params);
      return runTransform(ctx, {
        tool: "run_geo_op", opId: op.id, kind: kindOf(op),
        params: a.params, handle: a.handle, handleB: a.handleB, more, session: a.session, units: outputUnits(op, a.params),
        warnings, background: op.background === true, views: drawsViews(server), ...(typeof given.wait === "number" ? { wait: Math.max(0, given.wait) } : {}),
      });
    }
  );
}
