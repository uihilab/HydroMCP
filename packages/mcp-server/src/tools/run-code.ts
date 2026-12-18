// run_hydrolang_code — Tier 3 sandbox. Runs a JS snippet with HydroLang
// pre-imported and input handles materialized as `inputs.<name>`, so a multi-step
// pipeline the curated tools didn't anticipate is one round-trip. Outputs are forced
// back through the handle contract AND the deterministic verifiers — the escape
// hatch can't bypass verification.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerContext } from "../context.ts";
import { runSandbox, DEFAULT_ALLOWLIST } from "../sandbox/runner.ts";
import { verifyOutput } from "../verify/verifiers.ts";
import { cutLogs, errorReply, textReply, type ToolReply } from "../lib/tool-io.ts";
import { inferStep } from "../lib/temporal.ts";
import { describeGeojson, isGeojson } from "../retrievers/geojson.ts";
import { editDistance } from "../catalog/suggest.ts";

const ARGUMENTS = {
  source: z.string().describe("JS body; has `hydro`, `inputs`, `console`; must `return` a value."),
  inputHandles: z
    .record(z.string())
    .default({})
    .describe("Map of variable name → ws:// handle; each is fetched and placed on `inputs`."),
  timeoutMs: z.number().int().positive().max(30000).default(10000),
  memoryMb: z.number().int().positive().max(1024).default(256),
  expectUnits: z.string().optional().describe("Units of the output, to enable range verifiers (e.g. 'ft3/s')."),
  outputKind: z
    .enum(["timeseries", "table", "vector", "model", "artifact"])
    .default("table")
    .describe("Artifact kind for the stored result. vector: a GeoJSON the snippet returns, stored as a layer for the geo ops."),
  standardName: z
    .string()
    .optional()
    .describe(
      "What the returned values measure, e.g. 'discharge'. Required when outputKind is " +
        "'timeseries', which must also return [ISO-timestamp, value] pairs so the series has a time axis."
    ),
  session: z.string().optional(),
};

/** Names a caller gives the handles by, taken for inputHandles and not described: the snippet
 *  reads them as `inputs`, and invoke_analysis_function names its own `inputs`. Until
 *  2026-10-14 they were dropped without a word and the snippet saw no input. */
const HANDLE_ALIASES = ["inputs", "handles", "input_handles"];

/** What to say about an argument the tool doesn't have, with the one it most likely meant. */
function unknownArgument(name: string): string {
  const [nearest] = Object.keys(ARGUMENTS)
    .map((known) => ({ known, distance: editDistance(name.toLowerCase(), known.toLowerCase()) }))
    .filter((c) => c.distance <= Math.max(2, Math.floor(c.known.length / 3)))
    .sort((a, b) => a.distance - b.distance);
  return `run_hydrolang_code has no argument "${name}".${nearest ? ` Did you mean "${nearest.known}"?` : ""}`;
}
const isHandleMap = (v: unknown): v is Record<string, string> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((h) => typeof h === "string");

export function registerRunCode(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "run_hydrolang_code",
    {
      title: "Run a HydroLang pipeline (sandbox)",
      description:
        "Run a JavaScript snippet in an isolated process with HydroLang pre-imported as `hydro` " +
        "(e.g. hydro.analyze.stats.mean({data})) and input handles materialized as `inputs.<name>`. " +
        "The snippet MUST `return` its result; large results are stored and returned as a handle. " +
        "Use this to chain >3 deterministic steps in one call. Network is limited to data-API hosts " +
        `(${DEFAULT_ALLOWLIST.join(", ")}); memory and wall-clock are capped.`,
      // Arguments it does not have are kept, to be read below: the handles under another name,
      // or a refusal that names the argument meant.
      inputSchema: z.object(ARGUMENTS).passthrough(),
    },
    async (a): Promise<ToolReply> => {
      const extra = Object.keys(a).filter((k) => !(k in ARGUMENTS));
      const unknown = extra.filter((k) => !HANDLE_ALIASES.includes(k));
      if (unknown.length) return errorReply(unknown.map(unknownArgument).join(" "));
      const aliased = extra.map((k) => (a as Record<string, unknown>)[k]).find(isHandleMap);
      const handles: Record<string, string> = Object.keys(a.inputHandles).length ? a.inputHandles : aliased ?? {};

      // What the call asked for, the code whole: its result can be had again from the log.
      const asked = { source: a.source, timeoutMs: a.timeoutMs, memoryMb: a.memoryMb, expectUnits: a.expectUnits, outputKind: a.outputKind, standardName: a.standardName };

      // Materialize input handles.
      const inputs: Record<string, unknown> = {};
      const inputHandleList: string[] = [];
      for (const [name, handle] of Object.entries(handles)) {
        try {
          inputs[name] = await ctx.get(handle);
          inputHandleList.push(handle);
        } catch (e) {
          return errorReply(`Failed to resolve input '${name}' (${handle}): ${(e as Error).message}`);
        }
      }

      const sid = await ctx.session(a.session, inputHandleList);
      const t0 = Date.now();
      let value: unknown;
      let logs: string[] = [];
      try {
        ({ value, logs } = await runSandbox({
          source: a.source,
          inputs,
          timeoutMs: a.timeoutMs,
          memoryMb: a.memoryMb,
        }));
      } catch (e) {
        await ctx.log(sid, {
          tool: "run_hydrolang_code",
          params: asked,
          inputHandles: inputHandleList,
          durationMs: Date.now() - t0,
          status: "error",
        });
        return errorReply(`Sandbox error: ${(e as Error).message}`);
      }

      if (value === undefined) {
        return errorReply("Snippet returned undefined — remember to `return` a value from the code.");
      }

      // Route the output through the deterministic verifiers before trusting it.
      const report = verifyOutput(value, { units: a.expectUnits });
      const verified = !report.applicable || report.ok;

      // A timeseries artifact has to be interpretable by whatever reads it next,
      // so the snippet's caller states what the values measure and returns dated
      // points. Anything else is stored as a table, where no time axis is implied.
      let temporal: { start: string; end: string; step: string } | undefined;
      if (a.outputKind === "timeseries") {
        if (!a.standardName) {
          return errorReply(
            "outputKind 'timeseries' needs standardName (e.g. 'discharge'), or use outputKind 'table'."
          );
        }
        // Defaulting to "1" here used to satisfy the store's presence check while
        // telling every later tool the values were dimensionless.
        if (!a.expectUnits) {
          return errorReply(
            "outputKind 'timeseries' needs expectUnits (e.g. 'ft3/s'). Pass 'unknown' only if the " +
              "values genuinely have no known units, or use outputKind 'table'."
          );
        }
        const pts = Array.isArray(value) ? (value as unknown[]).filter(Array.isArray) : [];
        const step = pts.length ? inferStep(pts as [string, unknown][]) : null;
        if (!pts.length || !step) {
          return errorReply(
            "outputKind 'timeseries' needs the snippet to return [ISO-timestamp, value] pairs " +
              "so the series has a time axis; got something else. Return pairs, or use outputKind 'table'."
          );
        }
        temporal = { start: String(pts[0][0]), end: String(pts[pts.length - 1][0]), step };
      }

      // A layer is stored as the retrieved ones are, by handle (the geo ops take nothing else), with
      // its CRS and what it holds.
      let vector: { meta: Record<string, unknown> } | undefined;
      if (a.outputKind === "vector") {
        if (!isGeojson(value)) {
          return errorReply("outputKind 'vector' needs the snippet to return GeoJSON: a FeatureCollection, a Feature or a geometry. Return one, or use outputKind 'table'.");
        }
        const gj = describeGeojson(value);
        vector = {
          meta: {
            dtype: "application/geo+json", crs: gj.crs, forceHandle: true,
            summary: { features: gj.features },
            preview: { geometryTypes: gj.geometryTypes, bbox: gj.bbox, properties: gj.properties },
          },
        };
      }

      const res = await ctx.put(sid, value, {
        kind: a.outputKind,
        units: a.expectUnits,
        standard_name: a.standardName,
        temporal,
        derived_from: inputHandleList,
        ...(vector?.meta ?? {}),
      });
      const outHandle = res.kind === "handle" ? res.descriptor.handle : undefined;
      await ctx.log(sid, {
        tool: "run_hydrolang_code",
        params: asked,
        inputHandles: inputHandleList,
        outputHandles: outHandle ? [outHandle] : [],
        ...(res.kind === "inline" ? { result: res.value } : {}),
        durationMs: Date.now() - t0,
        status: verified ? "ok" : "verifier_fail",
      });

      // res.kind==="inline" means shouldInline(value) was true, which already
      // guarantees the JSON text fits under HYDRO_INLINE_MAX_BYTES (2048 by default)
      // — so it's safe to show in full. The old `.slice(0, 400)` truncated well
      // inside that guarantee with no marker, silently dropping data that had
      // already passed the inline-size check. The 4000-char cap below is a
      // defensive ceiling for an unusual env override, not the normal path; the
      // full value is always in structuredContent.value regardless.
      let resultLine: string;
      if (res.kind === "inline") {
        const json = JSON.stringify(res.value);
        resultLine = json.length > 4000
          ? `result (inline, truncated — ${json.length} chars total; full value is in structuredContent.value): ${json.slice(0, 4000)}…`
          : `result (inline): ${json}`;
      } else {
        resultLine = `result handle: ${outHandle}`;
      }
      const verifyLine = report.applicable
        ? `verifiers: ${verified ? "PASS" : "FAIL"} — ${report.checks.map((c) => `${c.name}:${c.ok ? "ok" : c.detail}`).join(", ")}`
        : "verifiers: none applicable";
      // What the snippet printed, up to codeLogMaxChars: until 2026-11-24 the whole of it, and a
      // printed array of 4.17 million characters ended a run at its next request (lib/tool-io.ts).
      const printed = cutLogs(logs);
      const cutNote =
        printed.total > printed.shown
          ? `\n  [printed output cut: the first ${printed.shown} of ${printed.total} characters are above, and the rest is not kept. ` +
            `To have a value whole, return it: a returned value is stored and comes back as a handle. To read part of a stored value, return that part.]`
          : "";
      const logLine = printed.lines.length ? `\nlogs:\n  ${printed.lines.join("\n  ")}${cutNote}` : "";

      return textReply(`Sandbox ran in ${Date.now() - t0}ms.\n${resultLine}\n${verifyLine}${logLine}`, {
        // As the other tools give a result: kind, and the value or the descriptor beside it.
        ...(res.kind === "inline" ? { kind: "inline", value: res.value } : { kind: "handle", descriptor: res.descriptor as unknown as Record<string, unknown> }),
        verifier: report as unknown as Record<string, unknown>,
        verified,
        logs: printed.lines,
        ...(printed.total > printed.shown ? { logsCut: { shown: printed.shown, total: printed.total } } : {}),
      });
    }
  );
}
