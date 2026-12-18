// retrieve_data. Loose static schema (source/datatype/params
// record) whose CONTENT is validated server-side against the datasource catalog before
// dispatch: fail closed on uncatalogued/inactive sources, illegal datatypes, missing
// required params, or unknown keys — with catalog-derived, actionable errors. Execution
// dispatches to a native retrieval adapter (v1: USGS); catalogued-but-not-executable
// sources fail closed. The agent discovers legal source/datatype/params via
// find_datasource / describe_datasource first.

import { z } from "zod";
import { DATA_CARD_META } from "../cards/register.ts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerContext } from "../context.ts";
import { getRetriever, isDatatypeExecutable, datatypeNeedsKey, keyEnvVar, keyOptional, EXECUTABLE_SOURCES, type RetrievalAuth } from "../retrievers/registry.ts";
import { resolveKey } from "../retrievers/keys.ts";
import { isHandle } from "@hydromcp/workspace-store";
import { isGeojson, describeGeojson } from "../retrievers/geojson.ts";
import { classifyBinary, maybeGunzip } from "../retrievers/formats.ts";
import { geotiffCrs } from "../lib/geotiff-crs.ts";
import { replyForPut, errorReply, textReply, type ToolReply } from "../lib/tool-io.ts";
import { unknownQuantity } from "../lib/standard-names.ts";
import { UNKNOWN_UNITS } from "../lib/describe.ts";
import type { TSPoint } from "../lib/tool-io.ts";
import { SOURCE_DEFS } from "../sources/index.ts";
import { checkPeriod, formatPeriod } from "../lib/period.ts";
import { PlanOnly, asPlan } from "../lib/plan.ts";
import { callText, classifyFailure, explainFailure } from "../lib/failure.ts";
import { describeRecords } from "../lib/records.ts";
import { nearestValues } from "../catalog/suggest.ts";
import { keyInParams, normalizeParams, recordFailure, recordSuccess, repeatedFailure, requestKey } from "../lib/guard.ts";
import { withoutTimeLimit } from "../geo/remote.ts";
import type { Completed } from "../jobs/finishers.ts";
import { followWords, waitOf } from "../jobs/start.ts";
import { drawsViews } from "./jobs.ts";

/** Whether an error message names one of an example request's values (4+ characters). */
function sharesValue(example: string, message: string): boolean {
  try {
    const values = Object.values(JSON.parse(example) as Record<string, unknown>).flat().map(String);
    return values.some((v) => v.length >= 4 && message.includes(v));
  } catch {
    return false;
  }
}

/** The reply with the stored table's records shown (lib/records.ts): a client limited to the
 *  datasource tools can't open the artifact, so the count, columns and first rows go in the
 *  reply, and an incomplete page is flagged. */
function withRecords(reply: ToolReply, body: unknown): ToolReply {
  const rec = describeRecords(body);
  if (!rec) return reply;
  const first = reply.content[0];
  if (first?.type === "text") first.text = `${first.text}\n${rec.text}`;
  if (reply.structuredContent) Object.assign(reply.structuredContent, { records: rec.rows, matched: rec.matched, incomplete: rec.truncated });
  return reply;
}

export function registerRetrieve(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "retrieve_data",
    {
      title: "Retrieve hydrologic data",
      // Its result as a card where the client draws views.
      _meta: DATA_CARD_META,
      description:
        "Fetch data from a cataloged source and store it as a workspace artifact (handle + summary): a time series, " +
        "a gridded field or raster (e.g. a DEM, a forecast window), a table, or geometries (GeoJSON), whichever the " +
        "datatype returns. " +
        "The request is validated against the datasource catalog: pass `source`, `datatype`, and a " +
        "`params` object whose keys/values are legal for that (source, datatype). Discover them first " +
        "with find_datasource → describe_datasource. Example: source='usgs', datatype='daily-values', " +
        "params={ site:'05454500', startDT:'2015-01-01', endDT:'2023-12-31', parameterCd:'00060' }.",
      inputSchema: {
        // Required: a default silently sent incomplete calls to USGS.
        source: z.string().max(80).describe("Cataloged source key, e.g. 'usgs' (from find_datasource)."),
        datatype: z.string().max(80).describe("Datatype legal for the source, e.g. 'daily-values'."),
        params: z
          .record(
            z.union([
              z.string().max(4000),
              z.number(),
              z.boolean(),
              z.array(z.union([z.string().max(400), z.number(), z.boolean()])).max(1000),
              z.record(z.union([z.string().max(4000), z.number(), z.boolean(), z.array(z.union([z.string().max(400), z.number(), z.boolean()])).max(1000)])),
            ])
          )
          .refine((p) => Object.keys(p).length <= 50, { message: "at most 50 params" })
          .default({})
          .describe(
            "Param object; keys/values must satisfy the (source, datatype) spec. Values may be " +
              "strings, numbers, booleans, or arrays (e.g. variables:['elevation'], bbox:[-96,40,-90,43])."
          ),
        session: z.string().optional(),
        dry_run: z
          .boolean()
          .optional()
          .describe(
            "Only for queued or large datatypes (describe_datasource says so): check the request and say what it would cost " +
              "(a CDS job's size and queue, the chunks a read would decode) without fetching anything."
          ),
        wait: z.number().optional().describe("For a large gridded read: seconds to wait before it is handed back as a job to follow with check_job (default: the server's, 30 unless set)."),
      },
    },
    async (a): Promise<ToolReply> => {
      const status = await ctx.catalog.sourceStatus(a.source);
      // Params in a readable wrong form (nested in another params, a list as JSON text, an
      // object param as an object) are read as meant, and the reply says so.
      // A value that already matches its param's pattern stays text.
      const paramDefs = SOURCE_DEFS.find((s) => s.source === a.source)?.datatypes.find((d) => d.datatype === a.datatype)?.params ?? [];
      const normalized = normalizeParams(a.params as Record<string, unknown>, (name, value) => {
        const pattern = paramDefs.find((p) => p.name === name)?.pattern;
        return pattern !== undefined && new RegExp(pattern).test(value);
      });
      a.params = normalized.params as typeof a.params;
      const readAs = normalized.changes.length ? `(Read the params as meant: ${normalized.changes.join("; ")}.)` : "";
      const rkey = requestKey(a.session, a.source, a.datatype, a.params);

      // 0. Safety: never accept an API key as a param — params are recorded in the
      // provenance log. Keys are injected server-side from an env var (keys.ts).
      if (status?.requires_key && status.key_name && status.key_name in a.params) {
        return errorReply(
          `'${status.key_name}' is an API key — do not pass it as a param (params are recorded in ` +
            `provenance). Configure it server-side via the ${keyEnvVar(a.source, a.datatype)} environment variable.`
        );
      }

      // 0b. Any configured key's value in any param (pasted into stationid, siteName, …)
      // is refused before it can reach a vendor or the provenance log. Only the env var is named.
      const leaked = keyInParams(a.params);
      if (leaked) {
        return errorReply(
          `Param '${leaked.param}' contains the server's ${leaked.envVar} API key. Keys are sent by the server itself and must ` +
            `never appear in params (they are recorded in provenance). Remove it and call again.`
        );
      }
      // 0c. The same request failing again and again (a client in a loop) stops here.
      const again = repeatedFailure(rkey);
      if (again) return errorReply(again);

      // 1. Catalog validation (fail closed, catalog-derived errors).
      const v = await ctx.catalog.validate(a.source, a.datatype, a.params);
      if (!v.ok) {
        recordFailure(rkey, v.errors.join(" "));
        return errorReply(`Request rejected by catalog:\n- ${v.errors.join("\n- ")}`);
      }
      // 2. Executable check: catalogued for discovery ≠ has a retriever.
      const retriever = getRetriever(a.source);
      if (!retriever) {
        return errorReply(
          `Source '${a.source}' is cataloged for discovery but not executable in v1 ` +
            `(executable: ${EXECUTABLE_SOURCES.join(", ")}). Request rejected (fail-closed).`
        );
      }
      // 2b. Source executable ≠ every one of its datatypes is (the site-information /
      // nasapower:global-data class of gap): some catalogued datatypes hit endpoints
      // confirmed dead. Reject before dispatch instead of surfacing a raw HTTP error.
      if (!isDatatypeExecutable(a.source, a.datatype)) {
        return errorReply(
          `'${a.datatype}' is cataloged under '${a.source}' but not actually wired to a working ` +
            `endpoint (see describe_datasource for why). Request rejected (fail-closed).`
        );
      }

      // 2c. The request's dates against the datatype's recorded span (lib/period.ts): entirely
      // outside it, or longer than one request may cover, is refused before anything is sent;
      // partly outside goes ahead, and the reply says what could come back.
      const def = SOURCE_DEFS.find((s) => s.source === a.source)?.datatypes.find((d) => d.datatype === a.datatype);
      const span = def ? checkPeriod(a.source, def, a.params) : { kind: "ok" as const };
      if (span.kind === "outside" || span.kind === "too-long") return errorReply(span.message);
      const periodNote = span.kind === "partial" ? span.note : undefined;

      // 3. Resolve an API key from the environment when the source needs one (fail
      // closed with the exact env var to set). The key value is never logged.
      let auth: RetrievalAuth | undefined;
      if (status?.requires_key && datatypeNeedsKey(a.source, a.datatype)) {
        const kr = resolveKey(a.source, true, status.key_name, keyEnvVar(a.source, a.datatype));
        if (kr.ok) auth = { keyName: kr.keyName!, key: kr.key! };
        // A source that works keyless (at a lower rate) goes without; others fail closed.
        else if (!keyOptional(a.source)) return errorReply(kr.error!);
      }

      // A failure says whose it is and what to do (lib/failure.ts): the datatype's known-good
      // call and span, the key that raises a limit, and what's odd about this request.
      const failed = async (message: string): Promise<ToolReply> => {
        // A rate-limited request was fine and is right to send again after the vendor's wait,
        // so it does not count toward the repeated-failure stop (0c).
        if (classifyFailure(message) !== "rate-limited") recordFailure(rkey, message);
        const dt = (await ctx.catalog.datatypes(a.source)).find((d) => d.datatype === a.datatype);
        const retired = (await ctx.catalog.vocabulary(a.source, a.datatype, ["retired"])).filter((v) =>
          [a.params[v.param]].flat().map(String).includes(v.code)
        );
        // The datatype's own lookup, for failures that are the request's (not outages): bounded
        // in time, and silent when it fails itself.
        const kind = classifyFailure(message);
        let diagnosis: string | null = null;
        if (def?.diagnose && (kind === "request" || kind === "no-data" || kind === "unknown")) {
          diagnosis = await Promise.race([
            def.diagnose(a.datatype, a.params, auth).catch(() => null),
            new Promise<null>((r) => setTimeout(() => r(null), 20_000).unref()),
          ]);
        }
        // A selector value that isn't a code this server knows (daily=temperature_max, where the
        // vendor's is temperature_2m_max): name the closest known ones. Only for rejected requests,
        // since the vocabulary lists the common codes, not every one the vendor takes.
        const codeHints: string[] = [];
        if (kind === "request") {
          const vocab = await ctx.catalog.vocabulary(a.source, a.datatype, ["active", "unverified"]);
          for (const param of new Set(vocab.map((v) => v.param))) {
            const given = [a.params[param]].flat().flatMap((x) => (x === undefined ? [] : String(x).split(","))).map((x) => x.trim()).filter(Boolean);
            const own = vocab.filter((v) => v.param === param);
            const codes = own.map((v) => v.code);
            for (const g of given.filter((x) => !codes.includes(x))) {
              const near = nearestValues(g, codes, own);
              if (near.length) codeHints.push(`${param}='${g}' isn't a code this server knows; closest: ${near.slice(0, 4).join(", ")}.`);
            }
          }
        }
        const findings = [
          ...codeHints,
          ...retired.map((v) => `${v.param}=${v.code} failed the last live check of this datatype; the source may no longer serve it.`),
          ...(periodNote ? [periodNote] : []),
        ];
        return errorReply(
          explainFailure(message, {
            source: a.source,
            datatype: a.datatype,
            keyEnvVar: status?.requires_key ? keyEnvVar(a.source, a.datatype) : null,
            // Not when the failure names one of the example's own values (a CDS model that
            // lacks the scenario asked for): the "known-good" call would repeat the mistake.
            exampleCall:
              dt?.example && dt.example_status === "verified" && !sharesValue(dt.example, message) ? callText(a.source, a.datatype, dt.example) : null,
            // A span without a fixed start ("records start per site") says nothing useful here.
            period: dt?.period_end && dt.period_start ? formatPeriod({ start: dt.period_start, end: dt.period_end }) : null,
            findings,
            diagnosis,
          })
        );
      };

      // 3a. A param that names a stored artifact (a basin's polygon, ParamDef.artifact) is read
      // here and handed to the retriever in the handle's place: a retriever has no store. The
      // request as logged, checked and repeated keeps the handle.
      const inputHandles: string[] = [];
      let callParams: Record<string, unknown> = a.params;
      for (const p of def?.params ?? []) {
        const v = a.params[p.name];
        if (!p.artifact || v === undefined || v === "") continue;
        if (!isHandle(v)) return errorReply(`Param '${p.name}' must be the handle of a stored ${p.artifact} artifact (ws://...), got ${JSON.stringify(v)}.${p.note ? ` It is ${p.note}.` : ""}`);
        try {
          const held = await ctx.store.getDescriptor(v);
          if (held.kind !== p.artifact) return errorReply(`Param '${p.name}': ${v} holds a ${held.kind}, and this takes a ${p.artifact}.${p.note ? ` It is ${p.note}.` : ""}`);
          callParams = { ...callParams, [p.name]: await ctx.get(v) };
          inputHandles.push(v);
        } catch (e) {
          return errorReply(`Param '${p.name}': ${v} could not be read (${(e as Error).message}).`);
        }
      }
      const derived = inputHandles.length ? { derived_from: inputHandles } : {};

      // 3b. A dry run (lib/plan.ts): the retriever runs in plan mode and stops where it would
      // queue a job or read chunks, with what that would cost.
      if (a.dry_run) {
        if (!def?.dryRun) {
          return errorReply(
            `No dry-run estimate for ${a.source} ${a.datatype}: dry_run covers queued or large-read datatypes only. ` +
              `The catalog checks passed, but the source's own per-call limits (a step or file cap; describe_datasource lists them) ` +
              `are only checked when it runs. Leave dry_run out to run it.`
          );
        }
        try {
          // A read that may run as a job is planned as it would run: with no chunk cap.
          const planned = () => asPlan(() => retriever(a.datatype, callParams, auth));
          await (JOB_SOURCES.has(a.source) ? withoutTimeLimit(planned) : planned());
        } catch (e) {
          if (e instanceof PlanOnly) return textReply(`Dry run of ${a.source}/${a.datatype}: ${e.estimate}${periodNote ? ` ${periodNote}` : ""}`, { dryRun: true, estimate: e.estimate });
          return failed((e as Error).message);
        }
        return errorReply(`${a.source} ${a.datatype} finished without an estimate (the result was already at hand); run it without dry_run.`);
      }

      // 4. Dispatch to the retriever (native adapter or HydroLang-generic), and store what it
      // gives: in the call, or, for a gridded read that outlasts the wait, as a job.
      const retrieveAndStore = async (): Promise<ToolReply> => {
        let series;
        try {
          series = await retriever(a.datatype, callParams, auth);
        } catch (e) {
          return failed((e as Error).message);
        }
        recordSuccess(rkey);
        if (periodNote || readAs) series.note = [series.note, periodNote, readAs].filter(Boolean).join(" ");

        const sid = await ctx.session(a.session, inputHandles);
        const t0 = Date.now();

        // Normalized timeseries → store as such; unrecognized shape → store raw payload
        // so the result is still usable (parse it with run_hydrolang_code), not lost.
        if (series.points.length > 0) {
          // The retriever describes the series (what it measures, where, how
          // complete, how missing is encoded); this is the one place it enters the
          // store, so every later tool derives from a described artifact.
          const res = await ctx.put(sid, series.points as unknown as TSPoint[], {
            kind: "timeseries",
            // "1" would assert the values are dimensionless, which no retrieved
            // quantity is. Say we were not told instead.
            units: series.units ?? UNKNOWN_UNITS,
            forceHandle: true,
            temporal: series.temporal,
            standard_name: series.standard_name ?? unknownQuantity(series.variableName),
            cf_standard_name: series.cf_standard_name,
            geometry: series.geometry,
            vertical_datum: series.vertical_datum,
            coverage: series.coverage,
            quality: series.quality,
            nodata: series.nodata,
            ...derived,
          });
          const handle = res.kind === "handle" ? res.descriptor.handle : undefined;
          await ctx.log(sid, {
            tool: "retrieve_data",
            params: { source: a.source, datatype: a.datatype, params: a.params },
            ...(inputHandles.length ? { inputHandles } : {}),
            outputHandles: handle ? [handle] : [],
            ...(res.kind === "inline" ? { result: res.value } : {}),
            durationMs: Date.now() - t0,
            status: "ok",
          });
          return replyForPut(
            res,
            `Retrieved ${series.points.length} ${a.datatype} points from ${a.source}` +
              `${series.siteName ? ` (${series.siteName})` : ""}` +
              `${series.variableName ? ` — ${series.variableName}` : ""}.` +
              `${series.note ? ` ${series.note}` : ""}`
          );
        }

        // Binary whole-file return (NetCDF/GRIB2/TIFF/…): the retriever couldn't coerce it
        // to text/JSON, so store the raw bytes as a binary artifact. Parsing gridded/binary
        // formats is future work; for now the file is returned whole.
        const bin = series.raw as { __binary__?: boolean; contentType?: string; bytes?: Buffer } | undefined;
        if (bin?.__binary__ && bin.bytes) {
          // Unwrap a gzipped payload first: several archives serve rasters as .tif.gz over
          // a generic content-type, and classification can only recognize the format once
          // the wrapper is off.
          let payloadBytes: Buffer;
          let inflatedFrom: number | undefined;
          try {
            ({ bytes: payloadBytes, inflatedFrom } = maybeGunzip(bin.bytes));
          } catch (e) {
            return errorReply(`${a.source}/${a.datatype}: ${(e as Error).message}`);
          }
          // Classify the bytes into the right artifact kind (raster/vector/table) + canonical
          // dtype, so downstream transform tools can pick it up by kind (formats.ts).
          const fmt = classifyBinary(bin.contentType, payloadBytes);
          // A GeoTIFF says its CRS in its GeoKeys: the descriptor carries it, so a later op can tell
          // a lon/lat box from one in the raster's own units.
          const crs = fmt.dtype === "image/tiff" ? geotiffCrs(payloadBytes) : undefined;
          const res = await ctx.put(sid, payloadBytes, {
            kind: fmt.kind,
            dtype: fmt.dtype,
            ...(crs ? { crs } : {}),
            summary: { bytes: payloadBytes.length },
            preview: {
              format: fmt.label,
              contentType: bin.contentType ?? fmt.dtype,
              bytes: payloadBytes.length,
              ...(inflatedFrom ? { gzipped: true, compressedBytes: inflatedFrom } : {}),
              ...(series.variableName ? { variable: series.variableName } : {}),
              ...(series.note ? { note: series.note } : {}),
            },
            // A decoded window (gridded retrieval) knows what it holds; a raw file may not.
            units: series.units,
            standard_name: series.standard_name,
            cf_standard_name: series.cf_standard_name,
            geometry: series.geometry,
            forceHandle: true,
          });
          const handle = res.kind === "handle" ? res.descriptor.handle : undefined;
          await ctx.log(sid, {
            tool: "retrieve_data",
            params: { source: a.source, datatype: a.datatype, params: a.params },
            ...(inputHandles.length ? { inputHandles } : {}),
            outputHandles: handle ? [handle] : [],
            durationMs: Date.now() - t0,
            status: "ok",
          });
          return replyForPut(
            res,
            `Retrieved ${a.source}/${a.datatype} — ${fmt.label} (${payloadBytes.length} bytes` +
              `${inflatedFrom ? `, inflated from ${inflatedFrom} gzipped` : ""})` +
              `${series.variableName ? ` of ${series.variableName}${series.units ? ` in ${series.units}` : ""}` : ""} stored as ${/^[aeiou]/i.test(fmt.kind) ? "an" : "a"} ` +
              `${fmt.kind} handle. ${series.note ? `${series.note} ` : ""}Decode/subset it with the ${fmt.kind} transform tools.`
          );
        }

        // GeoJSON (e.g. nws/metno application/geo+json): store the file whole as a vector
        // artifact and return only a type-aware descriptor — feature count, geometry types,
        // bbox, CRS. Per-feature attribute extraction / GeoJSON→timeseries is future work.
        if (isGeojson(series.raw)) {
          const gj = describeGeojson(series.raw);
          const bytes = Buffer.byteLength(JSON.stringify(series.raw), "utf8");
          const res = await ctx.put(sid, series.raw, {
            kind: "vector",
            dtype: "application/geo+json",
            crs: gj.crs,
            // A partial page records the total and the note in the descriptor itself, not
            // only in the reply text, so whatever reads the artifact sees it is partial.
            summary: { features: gj.features, bytes, ...(series.matched !== undefined ? { matched: series.matched } : {}) },
            preview: { geometryTypes: gj.geometryTypes, bbox: gj.bbox, properties: gj.properties, ...(series.note ? { note: series.note } : {}) },
            forceHandle: true,
          });
          const handle = res.kind === "handle" ? res.descriptor.handle : undefined;
          await ctx.log(sid, {
            tool: "retrieve_data",
            params: { source: a.source, datatype: a.datatype, params: a.params },
            ...(inputHandles.length ? { inputHandles } : {}),
            outputHandles: handle ? [handle] : [],
            durationMs: Date.now() - t0,
            status: "ok",
          });
          return withRecords(
            replyForPut(
              res,
              `Retrieved ${a.source}/${a.datatype} — GeoJSON stored whole (${gj.features} feature(s)` +
                `${gj.geometryTypes.length ? `, ${gj.geometryTypes.join("/")}` : ""}). ` +
                `${series.note ? `${series.note} ` : ""}A vector layer for the geo ops (list_geo_ops): clip, buffer, join, measure areas and lengths ` +
                `(gdal.vector.sql), or average a raster over it (raster.zonalStats).`
            ),
            series.raw
          );
        }

        if (series.raw !== undefined) {
          // Raw JSON that isn't a timeseries or GeoJSON (e.g. eauk/fema JSON): stored whole.
          // Typed extraction is future work.
          const res = await ctx.put(sid, series.raw, { kind: "table", forceHandle: true, ...derived });
          const handle = res.kind === "handle" ? res.descriptor.handle : undefined;
          await ctx.log(sid, {
            tool: "retrieve_data",
            params: { source: a.source, datatype: a.datatype, params: a.params },
            ...(inputHandles.length ? { inputHandles } : {}),
            outputHandles: handle ? [handle] : [],
            durationMs: Date.now() - t0,
            status: "ok",
          });
          // Rows the adapter built itself (several USGS series, a site list) are a table, not an
          // unparsed vendor file: say so, and what a row is.
          const rows = Array.isArray(series.raw) && series.raw.length > 0 && series.raw.every((r) => r && typeof r === "object" && !Array.isArray(r));
          return withRecords(replyForPut(
            res,
            rows
              ? `Retrieved ${a.source}/${a.datatype} as a table of ${(series.raw as unknown[]).length} row(s)` +
                  `${series.note ? ` — ${series.note.replace(/[.\s]+$/, "")}` : ""}. Filter or reshape it with run_geo_op (the table.* ops), or read it with run_hydrolang_code.`
              : `Retrieved ${a.source}/${a.datatype} — response shape not auto-normalized to a timeseries; ` +
                  `stored raw (whole file). ${series.note ? `${series.note} ` : ""}Parse it with run_hydrolang_code if needed.`
          ), series.raw);
        }

        return failed(`${a.source}/${a.datatype} returned no data.`);
      };

      // A gridded read (AORC, NWM, NLDAS) grows with the period and area asked, and may outlast
      // the call. It runs here, in this process, with no time limit on its calls to
      // the geo service, and the call waits for it; not done by then, it goes on as a job, which
      // ends with its result stored as the call would have stored it. It cannot be stopped partway.
      if (!JOB_SOURCES.has(a.source) || !def?.dryRun) return retrieveAndStore();
      let wait: number;
      try {
        wait = waitOf((m) => new Error(m), a.wait);
      } catch (e) {
        return errorReply((e as Error).message);
      }
      const began = Date.now();
      const work = withoutTimeLimit(retrieveAndStore).catch((e: unknown) => errorReply(`${a.source}/${a.datatype}: ${(e as Error).message}`));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const quick = await Promise.race([work, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), wait * 1000)))]);
      clearTimeout(timer);
      if (quick) return quick;
      const view = await ctx.jobs.createHere(
        ctx,
        {
          session: await ctx.session(a.session, inputHandles),
          fn: "retrieve_data",
          label: retrievalLabel(a.source, a.datatype, a.params),
          unit: "steps",
          total: 0,
          plan: null,
          call: { logged: { source: a.source, datatype: a.datatype, params: a.params }, inputHandles, kind: "timeseries" },
          began,
        },
        work.then(completedOf)
      );
      const said =
        `${a.source} ${a.datatype} goes on past this call, as a job: the read is still under way. When it is done, check_job gives the stored result's handle, as this call would have. ` +
        followWords(view.job, drawsViews(server));
      return textReply(said, { job: view, note: said });
    }
  );
}

/** A retrieval run as a job, in words a list of several can tell apart: the source and what was
 *  asked, where and when ("AORC point data: APCP_surface at 41.66, -91.53, 2005-01-01 to
 *  2024-12-31"). From the parameter names the gridded sources share. */
export function retrievalLabel(source: string, datatype: string, params: Record<string, unknown> = {}): string {
  const name = source.length <= 6 ? source.toUpperCase() : source;
  const what = [params.variables, params.variable].find((v) => v !== undefined);
  const vars = Array.isArray(what) ? what.join(", ") : what !== undefined ? String(what) : "";
  const num = (v: unknown) => Number(Number(v).toFixed(2));
  const where =
    params.latitude !== undefined && params.longitude !== undefined
      ? `at ${num(params.latitude)}, ${num(params.longitude)}`
      : Array.isArray(params.bbox)
        ? `over [${(params.bbox as unknown[]).map(num).join(", ")}]`
        : params.locations !== undefined
          ? "at several locations"
          : params.polygon !== undefined
            ? "over a polygon"
            : "";
  const day = (v: unknown) => String(v).slice(0, 10);
  const start = params.startDate ?? params.start, end = params.endDate ?? params.end;
  const when = start !== undefined ? (end !== undefined && day(end) !== day(start) ? `${day(start)} to ${day(end)}` : day(start)) : "";
  const tail = [vars, where].filter(Boolean).join(" ");
  return `${name} ${datatype.replace(/-/g, " ")}${tail ? `: ${tail}` : ""}${when ? `, ${when}` : ""}`;
}

/** The sources whose gridded reads may run as jobs. ECMWF's queue is a job already. */
const JOB_SOURCES = new Set(["aorc", "nwm", "nldas"]);

/** What a retrieval's reply comes to, for its job: the stored result's handle and the reply's words. */
function completedOf(r: ToolReply): Completed {
  const text = r.content.find((c) => c.type === "text")?.text ?? "";
  if (r.isError) return { failed: text.replace(/^Error: /, "") };
  const handle = (r.structuredContent as { descriptor?: { handle?: string } } | undefined)?.descriptor?.handle;
  // The reply's first sentence, cut short for the view: the whole reply goes to the model.
  const line = text.split("\n")[0];
  const sentence = line.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? line;
  const first = sentence.length > 160 ? `${sentence.slice(0, 157).trimEnd()}…` : sentence;
  return { brief: handle ? `${first} Stored as ${handle}.` : first, note: text, ...(r.structuredContent ? { structured: r.structuredContent as Record<string, unknown> } : {}), ...(handle ? { handle } : {}) };
}
