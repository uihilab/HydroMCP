// Dispatch to the transformation container.
// The container is invisible to the model: the host resolves the input handle,
// hands off via the shared blob volume (not the HTTP wire), calls POST /op, runs
// the verifier gate on the returned descriptor, ingests the output as a new
// handle, and logs one provenance row. Fail-closed if the container is down.

import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ServerContext } from "../context.ts";
import type { ArtifactKind, HandleDescriptor, PutMeta } from "@hydromcp/workspace-store";
import { resolvePayload, replyForPut, errorReply, geoReportMaxChars, type ToolReply } from "../lib/tool-io.ts";
import { describeGeojson, isGeojson } from "../retrievers/geojson.ts";
import { tableInput } from "./table-input.ts";
import { seriesStill } from "../lib/table-series.ts";
import { registerFinisher, type JobProgress } from "../jobs/finishers.ts";
import { serviceJob, serviceJobResult, startServiceJob } from "../jobs/service.ts";
import { estimateWords, followWords, jobWaitS } from "../jobs/start.ts";
import type { ServiceJob } from "../jobs/service.ts";

/** Base URL of the transform container; override with GEO_CONTAINER_URL (read at call time). */
export const containerUrl = (): string => process.env.GEO_CONTAINER_URL ?? "http://localhost:8808";
export const opTimeoutMs = (): number => Number(process.env.GEO_OP_TIMEOUT_MS ?? 120_000);

interface GeoDescriptor {
  kind?: string;
  dtype?: string;
  crs?: string | null;
  bbox?: number[] | null;
  shape?: number[];
  bands?: number;
  [k: string]: unknown;
}
export interface OpResponse {
  descriptor: GeoDescriptor | null;
  summary: Record<string, unknown> | null;
  outputRef?: string;
  encoding?: "binary" | "json";
  /** A PNG (base64) for the reply to show: raster.render's picture. Not stored with the result. */
  shown?: string;
  error?: { message: string; op?: string; kind?: FailureKind };
}

/** Whose fault a failed op is, as the service classifies it (containers/geo-transform/src/checks.mjs):
 *  `refusal` is an op's own message, which says what to change; the rest are a library's words. */
export type FailureKind = "refusal" | "request" | "either" | "input" | "resources" | "fault";

/** A failed op as the tool reports it: the message, and for a library's words, what to do. */
export function failureText(opId: string, error: { message: string; kind?: FailureKind }): string {
  const todo: Partial<Record<FailureKind, string>> = {
    request: `A param value was refused (the library's words above). describe_geo_op("${opId}") gives each param's rules.`,
    either:
      `The library's words above fit a param as well as the input. Check the params first against describe_geo_op("${opId}"): ` +
      "those that place or name things (bbox and bbox-crs, a point's lon and lat, a field name, a CRS, a value's form); then that the handle holds what the op takes.",
    input:
      `The library couldn't use the input it was given (its words above). Check that the handle holds what ` +
      `describe_geo_op("${opId}") says the op takes, in a CRS it can use; prepare it with another op (reproject, make the geometry valid) or use a different input. ` +
      "If its words name a param or a value you sent, change that instead.",
    resources: "Out of memory or time: not a problem with the params. Make the input smaller (larger cells with gdal.raster.resize, or a smaller area) and run it again.",
    fault: "A failure in the geo service, not in the call or the input: running it again unchanged gives the same. Use another op for the step if there is one, and tell the user.",
  };
  const label = { request: "a param refused", either: "a param or the input", input: "the input", resources: "out of memory or time", fault: "a service fault" } as Record<string, string>;
  const kind = error.kind;
  if (!kind || kind === "refusal" || !todo[kind]) return `${opId}: ${error.message}`;
  return `${opId} failed (${label[kind]}): ${error.message}\nWhat to do: ${todo[kind]}`;
}

/** Minimal geo verifier gate; extend in src/verify as ops grow. */
function verifyGeo(kind: ArtifactKind, d: GeoDescriptor | null): string[] {
  const fails: string[] = [];
  if (!d) return fails;
  if (d.bbox && (d.bbox.length !== 4 || d.bbox.some((n) => !Number.isFinite(n)))) fails.push("bbox not finite");
  if (kind === "raster" && d.bands !== undefined && !(d.bands > 0)) fails.push("raster has no bands");
  return fails;
}

const untimed = new AsyncLocalStorage<true>();

/** `fn` run with no time limit on its calls to the service: a retrieval run as a job,
 *  which waits as long as its reads take. */
export const withoutTimeLimit = <T>(fn: () => Promise<T>): Promise<T> => untimed.run(true, fn);

/** Whether the current call runs with no time limit: a read that may run as a job, whose reads
 *  have no chunk cap either (gridded/remote-zarr.ts). */
export const isUntimed = (): boolean => untimed.getStore() === true;

/** One op on the service. Node's http and not fetch: fetch (undici) gives up on a reply whose
 *  headers take over 300 s whatever the caller allows, so a raised GEO_OP_TIMEOUT_MS stopped
 *  working there. The abort at opTimeoutMs is the one limit, but in a job; it rejects with an
 *  AbortError. */
export function callContainer(op: string, params: unknown, inputRefs: Record<string, string>): Promise<OpResponse> {
  const body = JSON.stringify({ op, params, inputRefs });
  const url = new URL("/op", containerUrl());
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const ctrl = new AbortController();
    const timer = untimed.getStore() ? undefined : setTimeout(() => ctrl.abort(), opTimeoutMs());
    const done = (f: () => void) => {
      clearTimeout(timer);
      f();
    };
    const req = send(url, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) }, signal: ctrl.signal }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("error", (e) => done(() => reject(e)));
      res.on("end", () =>
        done(() => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as OpResponse);
          } catch (e) {
            reject(e);
          }
        })
      );
    });
    req.on("error", (e) => done(() => reject(e)));
    req.end(body);
  });
}


const round = (v: number, digits = 6): number => Number(v.toPrecision(digits));
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * What a result holds, as a line of the reply. The caller never sees a raster or a
 * layer, only this: without the range of its values a slope raster that is 90 degrees in every
 * cell reads like any other, and without a layer's properties the next filter has to guess a name.
 * Null when the summary has nothing to say (an empty result's own note says why).
 */
export function describeResult(outKind: string, summary: Record<string, unknown> | null, crs?: string | null, units?: string): string | null {
  if (!summary) return null;
  if (outKind === "table") {
    if (!Array.isArray(summary.columns)) return null;
    const columns = (summary.columns as unknown[]).map(String);
    return `${summary.rows ?? "?"} row(s); columns: ${columns.slice(0, 40).join(", ")}${columns.length > 40 ? `, and ${columns.length - 40} more` : ""}.`;
  }
  if (outKind === "vector") {
    const n = summary.features;
    if (!isNum(n) || n === 0) return null;
    const types = Array.isArray(summary.geometryTypes) && summary.geometryTypes.length ? ` (${summary.geometryTypes.join(", ")})` : "";
    const b = Array.isArray(summary.bbox) && summary.bbox.length === 4 && summary.bbox.every(isNum) ? (summary.bbox as number[]) : null;
    const lonLat = !crs || crs === "EPSG:4326";
    const extent = !b ? "" : lonLat
      ? `; extent lon ${round(b[0], 8)} to ${round(b[2], 8)}, lat ${round(b[1], 8)} to ${round(b[3], 8)}`
      : `; extent x ${round(b[0], 9)} to ${round(b[2], 9)}, y ${round(b[1], 9)} to ${round(b[3], 9)} (${crs})`;
    const props = Array.isArray(summary.properties) ? (summary.properties as unknown[]).map(String) : [];
    return `${n} feature(s)${types}${extent}${props.length ? `; properties: ${props.join(", ")}` : "; no properties"}.`;
  }
  // A raster, or a picture of one. Its statistics, or for a decoded grid (whose preview is kept
  // small) the outer edges of its histogram.
  const stats = summary.stats as { min?: unknown; max?: unknown; mean?: unknown; cells?: unknown; noData?: unknown } | undefined;
  const edges = (summary.histogram as { edges?: unknown[] } | null | undefined)?.edges;
  const min = isNum(stats?.min) ? stats.min : Array.isArray(edges) && isNum(edges[0]) ? edges[0] : null;
  const max = isNum(stats?.max) ? stats.max : Array.isArray(edges) && isNum(edges[edges.length - 1]) ? (edges[edges.length - 1] as number) : null;
  if (min === null || max === null) return null;
  const unit = units ?? (typeof summary.units === "string" ? summary.units : undefined);
  if (outKind === "artifact") {
    const lo = isNum(summary.vmin) ? summary.vmin : min, hi = isNum(summary.vmax) ? summary.vmax : max;
    const shown = Array.isArray(summary.shown) ? ` Shown below at ${summary.shown.join("x")}, each pixel the mean of the cells it covers.` : " Shown below.";
    return `A ${summary.width}x${summary.height} picture; its colors (${summary.ramp ?? "viridis"}) run from ${round(lo)} to ${round(hi)}.${shown}`;
  }
  const mean = isNum(stats?.mean) ? `, mean ${round(stats.mean)}` : "";
  const cells = isNum(stats?.cells) ? `; ${stats.cells} cells, ${isNum(stats?.noData) && stats.noData > 0 ? stats.noData : "none"} no-data` : "";
  return `Values ${round(min)} to ${round(max)}${unit ? ` (${unit})` : ""}${mean}${cells}.`;
}

/** A reply with the call's warnings first in its text and in `structuredContent.notes`, which is
 *  what Claude Code shows. */
function withWarnings(warnings: string[]): (reply: ToolReply) => ToolReply {
  return (reply) => {
    if (!warnings.length) return reply;
    const said = warnings.map((w) => `Warning: ${w}`);
    const [first, ...rest] = reply.content;
    const content = first?.type === "text" ? [{ ...first, text: `${said.join("\n")}\n${first.text}` }, ...rest] : [{ type: "text" as const, text: said.join("\n") }, ...reply.content];
    const structured = (reply.structuredContent ?? {}) as Record<string, unknown>;
    const own = Array.isArray(structured.notes) ? structured.notes : [];
    return { ...reply, content, structuredContent: { ...structured, notes: [...said, ...own] } };
  };
}

/** The shared runner behind run_geo_op. `units` is what the op's descriptor says its output is in. */
export async function runTransform(
  ctx: ServerContext,
  args: {
    tool: string;
    /** The op's id, e.g. "raster.reproject" or "gdal.raster.slope". */
    opId: string;
    /** The kind of handle the op reads: raster, vector or table. */
    kind: "raster" | "vector" | "table";
    params: unknown;
    handle: string;
    handleB?: string;
    /** Further input handles by the name the service reads them by: a GDAL algorithm's dataset
     *  params (`param.<name>`) and further inputs (`input.<i>`). */
    more?: Record<string, string>;
    session?: string;
    units?: string;
    /** What looks wrong in the call (geo/ranges.ts): said with the result, or with the failure. */
    warnings?: string[];
    /** The op may run as a job: started in the service's background and waited for
     *  `wait` seconds; not done by then, the call hands back a job, which check_job finishes. */
    background?: boolean;
    wait?: number;
    /** The client draws views: the reply that hands back a job says its card keeps itself current. */
    views?: boolean;
  }
): Promise<ToolReply> {
  const warned = withWarnings(args.warnings ?? []);
  const kind = args.kind as ArtifactKind;
  const opId = args.opId;
  const op = opId.slice(opId.indexOf(".") + 1);
  const inDir = join(ctx.blobRoot, "_geo_in");
  const t0 = Date.now();

  // What the input's values are in: a result in "the input's units" takes them, and what is
  // worked out from a raster's values (its mean over a polygon) is said in them.
  const inputUnits = await ctx.store.getDescriptor(args.handle).then((d) => (d.units && d.units !== "unknown" ? d.units : undefined), () => undefined);
  const units = args.units && /\b(DEM's|input's|its) .*units\b|\bin its units\b/.test(args.units) ? inputUnits : args.units;

  // 1. Resolve the input handle(s) → bytes on the shared volume (not over HTTP).
  //    `handle` → inputs.data; optional `handleB` → inputs.other (two-input ops); the rest by name.
  const inputHandles: Record<string, string> = { data: args.handle, ...(args.more ?? {}) };
  if (args.handleB) inputHandles.other = args.handleB;
  const inHandleList = Object.values(inputHandles);
  const refs: Record<string, string> = {};
  const written: string[] = [];
  /** What was done to an input to read it as a table, said in the reply. */
  const inputNotes: string[] = [];
  /** The stored timeseries the op's table is, when it is one, and the column its values are in. */
  let series: { parent: HandleDescriptor; column: string } | undefined;
  const cleanup = async () => { for (const n of written) await rm(join(ctx.blobRoot, n), { force: true }); };
  try {
    await mkdir(inDir, { recursive: true });
    for (const [name, h] of Object.entries(inputHandles)) {
      let payload = await resolvePayload(ctx, { handle: h });
      const binary = payload instanceof Uint8Array || Buffer.isBuffer(payload);
      // A table op takes rows of records. A stored series, a table by columns or a vendor body
      // is read as rows first; bytes (a CSV download) go as they are.
      if (kind === "table" && !binary) {
        const described = await ctx.store.getDescriptor(h);
        const table = tableInput(payload, described);
        if (!table) throw new Error(`${h} holds no table: it isn't rows of records, a table by columns, a timeseries, or a body with a list of records.`);
        if (table.note) inputNotes.push(table.note);
        if (name === "data" && table.series && described.kind === "timeseries") series = { parent: described, column: table.series };
        payload = table.rows;
      }
      const bytes = binary
        ? Buffer.from(payload as Uint8Array)
        : Buffer.from(JSON.stringify(payload), "utf8");
      const nm = join("_geo_in", randomUUID());
      await writeFile(join(ctx.blobRoot, nm), bytes);
      written.push(nm);
      refs[name] = nm.split("\\").join("/");
    }
  } catch (e) {
    await cleanup();
    return errorReply((e as Error).message);
  }

  // One provenance row for every run that was sent, whatever came of it. A failure
  // to log must not hide the op's own failure.
  const sid = await ctx.session(args.session, inHandleList);
  const plan: TransformPlan = {
    tool: args.tool, opId, kind, params: args.params, units, inputUnits, inHandleList, inputNotes, sid, began: t0, warnings: args.warnings ?? [], written,
    ...(series ? { series } : {}),
  };
  const unavailable = async (e: unknown): Promise<ToolReply> => {
    await logOf(ctx, plan)("error").catch(() => undefined);
    // No answer in time: the service is up, and the op too large for the time the host gives it.
    if ((e as Error).name === "AbortError") {
      return warned(errorReply(failureText(opId, { message: `no result within ${opTimeoutMs() / 1000} s`, kind: "resources" })));
    }
    return errorReply(`geo runtime unavailable at ${containerUrl()} (${(e as Error).message}). Is the transform container running?`);
  };

  // 2a. An op that may run as a job: started in the background and waited for.
  if (args.background) {
    let started: Awaited<ReturnType<typeof startServiceJob>>;
    try {
      started = await startServiceJob(opId, args.params, refs);
    } catch (e) {
      await cleanup();
      return unavailable(e);
    }
    if ("reply" in started) {
      await cleanup();
      return finishTransform(ctx, plan, started.reply);
    }
    const until = Date.now() + (args.wait ?? jobWaitS()) * 1000;
    let last: ServiceJob | undefined;
    for (;;) {
      const s = await serviceJob(started.job).catch(() => undefined);
      if (s) last = s;
      if (s === null) {
        await cleanup();
        return errorReply(`${opId}: the geo service lost the run as it started (it was restarted). Call again.`);
      }
      if (s && ["done", "failed", "cancelled"].includes(s.state)) {
        const reply = await serviceJobResult(started.job).catch((e: unknown) => ({ descriptor: null, summary: null, error: { message: (e as Error).message } }) as OpResponse);
        await cleanup();
        return finishTransform(ctx, plan, reply);
      }
      const left = until - Date.now();
      if (left <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000, left)));
    }
    // Not done in the wait: a job, its inputs kept until it ends.
    const count = countOf(opId);
    const view = await ctx.jobs.create(ctx, {
      session: sid,
      fn: opId,
      label: `${opId} on ${args.handle}`,
      unit: count.unit,
      total: count.total,
      serviceJob: started.job,
      plan,
      call: { logged: { op: opId, params: args.params }, inputHandles: inHandleList, kind },
      began: t0,
    });
    const said =
      `${opId} goes on past this call, as a job.${estimateWords(last)} When it is done, check_job stores the result and gives its handle, as this call would have. ` +
      followWords(view.job, args.views === true);
    return warned({ content: [{ type: "text", text: said }], structuredContent: { job: view, note: said } });
  }

  // 2b. Call the container — fail closed if it's unreachable.
  let resp: OpResponse;
  try {
    resp = await callContainer(opId, args.params, refs);
  } catch (e) {
    return unavailable(e);
  } finally {
    await cleanup();
  }
  return finishTransform(ctx, plan, resp);
}

/** What a run's reply is made into a stored result from, besides the reply: kept with a job, so
 *  the result can be stored by a later check_job, in a later process. */
export interface TransformPlan {
  tool: string;
  opId: string;
  kind: ArtifactKind;
  params: unknown;
  units?: string;
  inputUnits?: string;
  inHandleList: string[];
  inputNotes: string[];
  series?: { parent: HandleDescriptor; column: string };
  sid: string;
  began: number;
  warnings: string[];
  /** The input files written for the op, under the blob root. */
  written: string[];
}

/** One provenance row for every run that was sent, whatever came of it. A result
 *  given inline (raster.info, a zonal mean) is stored nowhere else: the log keeps it. */
const logOf = (ctx: ServerContext, p: TransformPlan) => (status: "ok" | "error" | "verifier_fail", outputHandles: string[] = [], result?: unknown) =>
  ctx.log(p.sid, { tool: p.tool, params: { op: p.opId.startsWith("gdal.") ? p.opId : p.opId.slice(p.opId.indexOf(".") + 1), params: p.params }, inputHandles: p.inHandleList, outputHandles, durationMs: Date.now() - p.began, status, ...(result !== undefined ? { result } : {}) });

/** What a job of an op counts: GDAL's per cent, aggregateGrid's time steps (their number known
 *  when it starts, from the file), or nothing, for the ops that run HydroLang's algorithms whole. */
function countOf(opId: string): { total: number; unit: string } {
  if (opId.startsWith("gdal.")) return { total: 100, unit: "%" };
  if (opId === "raster.aggregateGrid") return { total: 0, unit: "time steps" };
  return { total: 0, unit: "steps" };
}

/** The reply of a run made into a stored result and the tool's reply: by the call, or by check_job
 *  for a job when its run is done. */
export async function finishTransform(ctx: ServerContext, plan: TransformPlan, resp: OpResponse): Promise<ToolReply> {
  const warned = withWarnings(plan.warnings);
  const { opId, kind, units, inputUnits, inHandleList, inputNotes, series, sid } = plan;
  const log = logOf(ctx, plan);
  const logFailure = (status: "error" | "verifier_fail") => log(status).catch(() => undefined);

  if (resp.error) {
    await logFailure("error");
    // A latitude past 90 fails in PROJ's words: the warning says which number and why.
    return warned(errorReply(failureText(opId, resp.error)));
  }

  // The container's output file is removed however the rest goes: stored, refused or failed.
  const outPath = resp.outputRef ? join(ctx.blobRoot, resp.outputRef) : null;
  try {
    // 3. Verifier gate on the returned descriptor.
    const fails = verifyGeo(kind, resp.descriptor);
    if (fails.length) {
      await logFailure("verifier_fail");
      return errorReply(`${opId} output failed verification: ${fails.join("; ")}`);
    }

    // 4a. No output blob (e.g. raster.info) → return the summary inline. Worked out from a
    // raster's values (a mean over a polygon), it is in the raster's units, and says so.
    if (!outPath) {
      const summary = (resp.summary ?? {}) as Record<string, unknown>;
      const value = kind === "raster" && inputUnits && summary.units === undefined && !("variables" in summary) ? { ...summary, units: inputUnits } : summary;
      // A report over geoReportMaxChars is stored whole and given by handle, as a value of that
      // size from any other tool is. A report is a few numbers as a rule, but one that has a row
      // for each of a layer's features grows with the layer: on 2026-11-23
      // gdal.raster.pixel-info with a position-dataset replied in 299,550 characters, and the
      // run's next request was past its model's context (lib/tool-io.ts).
      const reportText = JSON.stringify(value);
      if (reportText.length > geoReportMaxChars()) {
        const gj = isGeojson(value) ? describeGeojson(value) : null;
        const res = await ctx.put(
          sid,
          value,
          gj
            ? { kind: "vector", dtype: "application/geo+json", crs: gj.crs, summary: { features: gj.features }, preview: { geometryTypes: gj.geometryTypes, bbox: gj.bbox, properties: gj.properties }, derived_from: inHandleList, method: opId, forceHandle: true }
            : { kind: "table", derived_from: inHandleList, method: opId, forceHandle: true }
        );
        await log("ok", res.kind === "handle" ? [res.descriptor.handle] : []);
        return warned(
          replyForPut(
            res,
            `${opId}: the report is ${reportText.length} characters, more than the ${geoReportMaxChars()} a reply gives inline, so it is stored whole. ` +
              `Read the part you need with run_hydrolang_code (the handle in inputHandles). It begins: ${reportText.slice(0, 600)}…`
          )
        );
      }
      await log("ok", [], value);
      return warned({
        content: [{ type: "text", text: `${opId}: ${JSON.stringify(value)}` }],
        structuredContent: { kind: "inline", value },
      });
    }

    // 4b. Ingest the container's output blob as a new handle. The output kind can
    // differ from the input namespace (e.g. raster.vectorize → vector), so trust the
    // container's descriptor.kind when it sets one.
    const outBuf = await readFile(outPath);
    const outPayload = resp.encoding === "json" ? JSON.parse(outBuf.toString("utf8")) : outBuf;
    const d = resp.descriptor ?? {};
    // A table op's result on a timeseries that is still that series (filtered, cut short, its
    // repeats dropped) is stored as a timeseries, with what it measures, its units and its step,
    // so the tools that read a series' description go on working.
    const still = series && ((d.kind as ArtifactKind) ?? kind) === "table" ? seriesStill(outPayload, series.parent, series.column) : null;
    if (still) {
      const res = await ctx.put(sid, still.pairs, { ...still.meta, preview: resp.summary, derived_from: inHandleList, method: opId });
      await log("ok", res.kind === "handle" ? [res.descriptor.handle] : [], res.kind === "inline" ? res.value : undefined);
      const lines = [
        ...inputNotes,
        `${still.pairs.length} time(s) of ${series!.parent.standard_name}${series!.parent.units ? ` (${series!.parent.units})` : ""}: still a series, so stored as a timeseries. As a table its columns are time, ${series!.column}.`,
        ...(typeof resp.summary?.note === "string" ? [resp.summary.note] : []),
      ];
      return warned(replyForPut(res, [`${opId} → new timeseries artifact.`, ...lines].join("\n")));
    }
    const outKind = (d.kind as ArtifactKind) ?? kind;
    // The container names its own output dtype when it isn't the namespace default
    // (e.g. render's PNG, trim's pass-through GRIB2/NetCDF/Zarr). Fall back
    // to the long-standing per-kind defaults when it doesn't.
    const defaultDtype = outKind === "raster" ? "image/tiff" : outKind === "vector" ? "application/geo+json" : undefined;
    const meta: PutMeta = {
      kind: outKind,
      crs: d.crs ?? undefined,
      shape: d.shape,
      dtype: d.dtype ?? defaultDtype,
      // A raster's values in the units the op gives them, so the next op and the reply have them.
      ...(outKind === "raster" && units ? { units } : {}),
      preview: resp.summary,
      forceHandle: true,
      // Record which handles this op consumed so lineage can be walked forward
      // from an input rather than scanned out of the invocation log.
      derived_from: inHandleList,
      method: opId,
    };
    const res = await ctx.put(sid, outPayload, meta);
    await log("ok", res.kind === "handle" ? [res.descriptor.handle] : []);

    // The reply: how each input was read, what the result holds, and what the op found that
    // the caller should act on (an empty stream network, a watershed's area to check).
    const lines = [...inputNotes];
    const holds = describeResult(outKind, resp.summary, d.crs, units);
    if (holds) lines.push(holds);
    if (typeof resp.summary?.note === "string") lines.push(resp.summary.note);
    const reply = replyForPut(res, [`${opId} → new ${outKind === "artifact" ? "picture" : outKind} artifact.`, ...lines].join("\n"));
    // A picture is shown, as make_chart's is: the user sees it, and so can the model.
    if (resp.shown) reply.content.push({ type: "image", data: resp.shown, mimeType: "image/png" });
    return warned(reply);
  } finally {
    if (outPath) await rm(outPath, { force: true });
  }
}

/** A geo job's progress: GDAL's per cent, or aggregateGrid's time steps, with the seconds the op
 *  has run; nothing for an op that does not count. */
function geoProgress(p: unknown): JobProgress | undefined {
  const q = p as { done?: number; total?: number; unit?: string; seconds?: number } | null;
  if (!q || typeof q.done !== "number" || !q.total) return undefined;
  const secondsLeft = q.done > 0 && q.seconds ? Math.round((q.seconds * (q.total - q.done)) / q.done) : null;
  return { done: q.done, total: q.total, ...(q.unit ? { unit: q.unit } : {}), secondsLeft, ...(q.unit === "time steps" ? { detail: `time step ${q.done} of ${q.total}` } : {}) };
}

registerFinisher("run_geo_op", {
  async complete(ctx, job, reply) {
    const plan = job.plan as TransformPlan;
    const r = await finishTransform(ctx, plan, reply);
    const text = r.content.find((c) => c.type === "text")?.text ?? "";
    if (r.isError) return { failed: text.replace(/^Error: /, "") };
    const st = r.structuredContent as { descriptor?: { handle?: string } } | undefined;
    const handle = st?.descriptor?.handle;
    const first = text.split("\n")[0];
    return { brief: handle ? `${first} Stored as ${handle}.` : first, note: text, ...(r.structuredContent ? { structured: r.structuredContent as Record<string, unknown> } : {}), ...(handle ? { handle } : {}), done: job.total };
  },
  refused: (plan, error) => failureText((plan as TransformPlan).opId, error as { message: string; kind?: FailureKind }),
  progress: (p) => geoProgress(p),
  // The input files written for the op: kept while it waited and ran, cleared when it ends.
  async ended(ctx, plan) {
    for (const n of (plan as TransformPlan).written ?? []) await rm(join(ctx.blobRoot, n), { force: true });
  },
});
