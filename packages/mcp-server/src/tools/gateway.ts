// The three library-agnostic gateway meta-tools. They fan out over the provider
// registry. Reading stored inputs for the handles a call names, storing the result and logging
// the call live HERE in the core: providers touch neither the store nor the session.

import { z } from "zod";
import { DATA_CARD_META } from "../cards/register.ts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerContext } from "../context.ts";
import { canonicalId, canonicalProvider, type ProviderRegistry } from "../gateway/registry.ts";
import { searchFunctions, groupsNamed } from "../gateway/search.ts";
import { KEYWORDS, GROUP_ORDER } from "../gateway/keywords.ts";
import { flag, renderDescriptor } from "../gateway/render.ts";
import { inputProblems, missingFields, resultProblem, storedWhereNotTaken } from "../gateway/validate.ts";
import { placeFields, textInputs } from "../gateway/placement.ts";
import { editDistance } from "../catalog/suggest.ts";
import type { FnDescriptor, InvokeContext } from "../gateway/types.ts";
import { isHandle, type ArtifactKind } from "@hydromcp/workspace-store";

import { replyForPut, textReply, errorReply, type ToolReply } from "../lib/tool-io.ts";
import { storeResult } from "../gateway/store-result.ts";
import { followWords } from "../jobs/start.ts";
import { drawsViews } from "./jobs.ts";
import { seriesOfTable } from "../lib/table-series.ts";

/** The group of a function without one in keywords.ts. */
const OTHER = "Other";
const groupOf = (id: string): string => KEYWORDS[id]?.group ?? OTHER;

/** Text cut to `width` characters at a word, with an ellipsis when cut. */
function cut(text: string, width: number): string {
  if (text.length <= width) return text;
  const at = text.lastIndexOf(" ", width - 1);
  return text.slice(0, at > width / 2 ? at : width - 1).replace(/[\s,;:.(—-]+$/, "") + "…";
}

/** Other names a caller gives the function's id. */
const ID_NAMES = ["function", "function_id", "functionId", "fn", "name"];

/** `inputs` sent as JSON text: the object it holds, else the text (refused by the schema). */
function inputsObject(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    const parsed = JSON.parse(v);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : v;
  } catch {
    return v;
  }
}

/** What to say about an argument sent beside id that is no input: the field it is, or the
 *  argument it most likely meant. */
function besideId(k: string, names: string[], d: FnDescriptor): string {
  const holder = d.inputs.find((i) => i.fields?.some((f) => f.name === k));
  if (holder) return `'${k}' goes inside inputs.${holder.name}: inputs: {${holder.name}: {${k}: …}}.`;
  const [near] = ["id", "inputs", "session"]
    .map((n) => ({ n, distance: editDistance(k.toLowerCase(), n) }))
    .filter((c) => c.distance <= 2)
    .sort((x, y) => x.distance - y.distance);
  return `invoke_analysis_function has no argument '${k}'${near ? `; did you mean '${near.n}'?` : "."} Its arguments are id, inputs and session; the function's inputs (${names.join(", ")}) go inside inputs.`;
}

const ARTIFACT_KINDS: readonly string[] =["timeseries", "raster", "vector", "table", "model", "artifact"];

/** A gateway function's declared output kind, when it names a storable artifact kind. */
export function asArtifactKind(declared: string | undefined): ArtifactKind {
  return declared && ARTIFACT_KINDS.includes(declared) ? (declared as ArtifactKind) : "table";
}

/** The options of a call, for the provenance log: left out when they are large, as inline series are. */
function loggable(v: unknown): unknown {
  if (v === undefined) return undefined;
  const text = JSON.stringify(v);
  return text !== undefined && text.length <= 1000 ? v : undefined;
}

export function registerGatewayTools(server: McpServer, ctx: ServerContext, registry: ProviderRegistry): void {
  server.registerTool(
    "list_analysis_functions",
    {
      title: "List analysis functions",
      description:
        "Find analysis functions: statistics, trends, frequency analysis, cleaning a series, scoring a model, rainfall, " +
        "runoff and routing, land surface and streamflow models, neural networks, evapotranspiration, infiltration, groundwater. With `filter`, functions whose keywords match " +
        "come first, then the rest of a group the filter names, then up to 5 other possible matches. Without it, " +
        "every function, by group. Read describe_analysis_function before calling one.",
      inputSchema: {
        filter: z.string().optional().describe("A few words: the task or the method's name, e.g. 'trend test', 'flood frequency', 'Hargreaves'."),
        group: z.string().optional().describe("Only this group, as the unfiltered list names it, e.g. 'Statistical tests'."),
        provider: z.string().optional().describe("Only this provider: 'hydrolang' or 'hydromcp'."),
        invokableOnly: z.boolean().default(true).describe("Hide functions that cannot be invoked."),
        limit: z.number().int().positive().default(40).describe("Most functions a search returns."),
      },
    },
    async (a): Promise<ToolReply> => {
      if (a.provider) a.provider = canonicalProvider(a.provider);
      if (a.provider && !registry.ids().includes(a.provider)) {
        return errorReply(`No provider '${a.provider}'. The providers are: ${registry.ids().join(", ")}.`);
      }
      const groups = [...GROUP_ORDER, OTHER];
      let group: string | undefined;
      if (a.group?.trim()) {
        // The group's name, or words of it ("tests", "rainfall events").
        const want = a.group.trim().toLowerCase();
        group = groups.find((g) => g.toLowerCase() === want) ?? groupsNamed(a.group, groups, 4)[0];
        if (!group) return errorReply(`No group '${a.group}'. The groups are: ${groups.join("; ")}.`);
      }
      let fns = await registry.list({ provider: a.provider });
      if (a.invokableOnly) fns = fns.filter((d) => d.invokable);
      // Delisted functions (array, matrix and unit handling, duplicates) stay callable by id and are not shown.
      fns = fns.filter((d) => !d.delisted);
      if (group) fns = fns.filter((d) => groupOf(d.id) === group);
      const row = (d: FnDescriptor) => ({
        id: d.id,
        summary: (d.invokable ? "" : "[not invokable] ") + flag(d) + d.summary,
        group: groupOf(d.id),
      });
      // Summaries are cut at a word, longer in a search, where the lines are few.
      const line = (width: number) => (r: { id: string; summary: string }) => `  ${r.id} — ${cut(r.summary, width)}`;
      const filter = a.filter?.trim();

      if (filter) {
        const found = searchFunctions(fns, filter, a.limit);
        const rows = [
          ...found.keyword.map((h) => ({ ...row(h.descriptor), match: "keyword", matched: h.matched })),
          ...found.group.map((h) => ({ ...row(h.descriptor), match: "group", matched: h.matched })),
          ...found.other.map((h) => ({ ...row(h.descriptor), match: "other", matched: h.matched })),
        ];
        // What a caller should make of the list, in the structured reply too: some clients show a
        // model only that.
        const sure = rows.some((r) => r.match === "keyword" || r.match === "group");
        const note = !rows.length
          ? fns.length
            ? `No functions matched '${filter}'. Call without a filter to see every function by group.`
            : `No functions to search: none is listed${a.provider ? ` for provider '${a.provider}'` : ""}${group ? ` in group '${group}'` : ""}.`
          : !sure
            ? `No keyword matched '${filter}': these are guesses from its words, and none may do the task. Read what each does, or call without a filter to see every function by group.`
            : undefined;
        const block = (title: string, match: string) => {
          const these = rows.filter((r) => r.match === match);
          return these.length ? [`${title} (${these.length}):`, ...these.map(line(160))] : [];
        };
        const named = [...new Set(found.group.map((h) => groupOf(h.descriptor.id)))].map((g) => `'${g}'`).join(" and ");
        const more = found.moreOther
          ? [`  …and ${found.moreOther} more possible. Use more words, or list a group with group='…' (groups: call with no filter).`]
          : [];
        const text = rows.length
          ? [
              `Functions for '${filter}', best first.`,
              ...block("Matched by keyword", "keyword"),
              ...block(`The rest of the group ${named}`, "group"),
              ...block("Other possible matches", "other"),
              ...more,
              ...(note ? [note] : []),
            ].join("\n")
          : note!;
        return textReply(text, { total: rows.length + found.moreOther, shown: rows.length, ...(note ? { note } : {}), functions: rows });
      }

      // Every function, by group, so nothing is out of sight behind a cut.
      const rows = fns.map(row);
      const order = [...GROUP_ORDER, OTHER];
      const listed = Object.keys(KEYWORDS);
      const at = (id: string) => (listed.includes(id) ? listed.indexOf(id) : listed.length);
      rows.sort((x, y) => order.indexOf(x.group) - order.indexOf(y.group) || at(x.id) - at(y.id) || x.id.localeCompare(y.id));
      if (!rows.length) {
        return textReply(`No functions listed${a.provider ? ` for provider '${a.provider}'` : ""}${group ? ` in group '${group}'` : ""}.`, { total: 0, shown: 0, functions: [] });
      }
      const lines = [`${rows.length} function(s), by group:`];
      for (const g of order) {
        const inGroup = rows.filter((r) => r.group === g);
        if (inGroup.length) lines.push(`${g}:`, ...inGroup.map(line(90)));
      }
      return textReply(lines.join("\n"), { total: rows.length, shown: rows.length, functions: rows });
    }
  );

  server.registerTool(
    "describe_analysis_function",
    {
      title: "Describe an analysis function",
      description:
        "Return what a function needs and gives: its inputs with the fields inside them, its output, its limits " +
        "and an example call. Read this before invoke_analysis_function to know what to pass.",
      inputSchema: { id: z.string().describe("Namespaced id, e.g. 'hydrolang:analyze.stats.MK'.") },
    },
    async ({ id }): Promise<ToolReply> => {
      try {
        const d = await registry.describe(id);
        return textReply(renderDescriptor(d), { descriptor: d as unknown as Record<string, unknown> });
      } catch (e) {
        return errorReply((e as Error).message);
      }
    }
  );

  server.registerTool(
    "invoke_analysis_function",
    {
      title: "Invoke an analysis function",
      // Its result as a card where the client draws views.
      _meta: DATA_CARD_META,
      description:
        "Call a namespaced function by id. Pass its inputs as an object keyed by input name: " +
        "{ params: {...}, args: {...}, data: ... }. A ws:// handle may stand for an input, a field or element " +
        "of one, or an element of a field's list, and the stored data is read in its place. A result too large to return " +
        "comes back as a handle + summary. The reply's text says what was computed; its structured content " +
        "carries the value or handle, and where they apply the seed, the count of values and missing ones, and the units. " +
        "Example: id='hydrolang:analyze.stats.MK', inputs={ params:{alpha:0.05}, data:[...] }.",
      // Arguments the tool doesn't have are kept, to be read below: until 2026-10-15 the schema
      // dropped them, and `data` sent beside `id` was refused as "'data' is required".
      inputSchema: z
        .object({
          id: z.string().optional().describe("The function's id, as list_analysis_functions gives it."),
          inputs: z.preprocess(inputsObject, z.record(z.any()).default({})).describe("Object keyed by input name (see describe_analysis_function)."),
          session: z.string().optional().describe("Where a stored result goes; by default the session of its input handles."),
        })
        .passthrough(),
    },
    async (given): Promise<ToolReply> => {
      const sent = given as Record<string, unknown>;
      const found = [given.id, ...ID_NAMES.map((k) => sent[k])].find((v): v is string => typeof v === "string" && v.trim() !== "");
      // An id by the server's earlier name is read, and logged, as today's.
      const id = found === undefined ? undefined : canonicalId(found);
      if (!id) return errorReply("invoke_analysis_function needs id: the function's id, as list_analysis_functions gives it, e.g. 'hydrolang:analyze.stats.MK'.");
      let descriptor;
      try {
        descriptor = await registry.describe(id);
      } catch (e) {
        return errorReply((e as Error).message);
      }
      if (!descriptor.invokable) {
        return errorReply(`${id} is not invokable — ${descriptor.note ?? "non-conforming"}.`);
      }
      const names = descriptor.inputs.map((i) => i.name);
      // An input sent beside id rather than inside inputs is read as one; anything else beside
      // id is refused with what it most likely meant.
      const beside = Object.keys(sent).filter((k) => !["id", "inputs", "session", ...ID_NAMES].includes(k));
      const a = { id, session: given.session, inputs: { ...given.inputs } as Record<string, unknown> };
      const unknown: string[] = [];
      for (const k of beside) {
        if (names.includes(k) && a.inputs[k] === undefined) a.inputs[k] = sent[k];
        else if (names.includes(k)) unknown.push(`'${k}' was sent both beside id and inside inputs: send it once, inside inputs.`);
        else unknown.push(besideId(k, names, descriptor));
      }
      if (unknown.length) return errorReply(unknown.join(" "));
      // An input the function does not have would be dropped without a word: {lag: 1, data}
      // ran with no lag. It is refused, with the inputs there are.
      const stray = Object.keys(a.inputs).filter((k) => !names.includes(k));
      if (stray.length) {
        return errorReply(`${a.id} has no input ${stray.map((k) => `'${k}'`).join(" or ")}. Its inputs are ${names.join(", ")}: a field such as 'lag' goes inside one of them, as describe_analysis_function shows.`);
      }
      // Inputs sent as JSON text, and fields sent in another case or input, read as meant.
      const text = textInputs(descriptor, a.inputs);
      if (text.problems.length) return errorReply(`${a.id}: ${text.problems.join("; ")}. describe_analysis_function gives every input.`);
      const placed = placeFields(descriptor, text.inputs);
      a.inputs = placed.inputs;
      const fieldNotes = placed.notes;

      // Read the stored data behind every handle the call names: an input itself, a field or
      // element of one (the two series of a comparison, a model's rainfall), or an element of
      // a field's list (the predictors of a regression).
      // The function is handed each artifact's descriptor with it, so it knows the units, the
      // time step and what the values measure.
      const normalized: Record<string, unknown> = { ...a.inputs };
      const invocation: InvokeContext = { handles: {} };
      const inputHandles: string[] = [];
      /** How a stored table was read as a series, said in the reply. */
      const readNotes: string[] = [];
      const read = async (v: unknown, path: string): Promise<unknown> => {
        if (!isHandle(v)) return v;
        const d = (invocation.handles[path] = await ctx.store.getDescriptor(v));
        inputHandles.push(v);
        const payload = await ctx.get(v);
        // A table is a series in another layout: its time column and its one column of numbers
        // are read as [time, value] pairs, as a timeseries is stored.
        if (d.kind === "timeseries") return payload;
        const series = seriesOfTable(payload);
        if (!series) return payload;
        if ("problem" in series) throw new Error(`${v} (${path}): ${series.problem}`);
        readNotes.push(`${v} is a table and was read as a series: ${series.time ? `its columns ${series.time} and ${series.value}` : `its column ${series.value}`}.`);
        return series.data;
      };
      try {
        for (const [name, v] of Object.entries(normalized)) {
          if (isHandle(v)) normalized[name] = await read(v, name);
          else if (Array.isArray(v)) {
            if (v.some(isHandle)) normalized[name] = await Promise.all(v.map((x, i) => read(x, `${name}.${i}`)));
          } else if (v && typeof v === "object") {
            const fields = { ...(v as Record<string, unknown>) };
            for (const [field, x] of Object.entries(fields)) {
              // A list of stored series in a field: the predictors of a regression.
              if (Array.isArray(x) && x.some(isHandle)) fields[field] = await Promise.all(x.map((e, i) => read(e, `${name}.${field}.${i}`)));
              else fields[field] = await read(x, `${name}.${field}`);
            }
            normalized[name] = fields;
          }
        }
      } catch (e) {
        const why = (e as Error).message.trim();
        return errorReply(`A stored input could not be read: ${/[.!?]$/.test(why) ? why : `${why}.`}`);
      }

      // A missing `data`, or text where a number goes, is refused by name before the call: left
      // to the function it gave a null, an empty list or a message about something else.
      const problems = inputProblems(descriptor, normalized);
      // A stored series where the function takes plain numbers would be misread as pairs.
      for (const path of storedWhereNotTaken(descriptor, Object.keys(invocation.handles))) {
        problems.push(`${path} is a stored series, and the function takes plain values there: send the numbers`);
      }
      if (problems.length) {
        return errorReply(`${a.id}: ${problems.join("; ")}. describe_analysis_function gives every input.`);
      }

      const sid = await ctx.session(a.session, Object.values(invocation.handles).map((d) => d.handle));
      const t0 = Date.now();
      // What the call asked for, with the handles as written and not the data behind them.
      const logged = { id: a.id, params: loggable(a.inputs.params), args: loggable(a.inputs.args) };
      // A failed call names the required fields it left out, as the likely reason.
      const missing = missingFields(descriptor, normalized);
      const failed = async (message: string): Promise<ToolReply> => {
        await ctx.log(sid, { tool: "invoke_analysis_function", params: logged, inputHandles, durationMs: Date.now() - t0, status: "error" });
        const unsaid = missing.filter((m) => !message.includes(m.slice(m.indexOf(".") + 1)));
        const left = unsaid.length ? ` Not sent, and required: ${unsaid.join(", ")}.` : "";
        const said = /[.!?]$/.test(message.trim()) ? message.trim() : `${message.trim()}.`;
        return errorReply(`invoke ${a.id} failed: ${said}${left}${fieldNotes.length ? ` ${fieldNotes.join(" ")}` : ""}`);
      };
      let result;
      try {
        result = await registry.invoke(a.id, normalized, invocation);
      } catch (e) {
        // A JavaScript error from inside the function (reading a field of undefined) is a crash
        // on input it did not expect, not a message written for the caller.
        const crash = e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError;
        return failed(
          crash
            ? `the function stopped on an input it could not use (${(e as Error).message}). Check the inputs against describe_analysis_function.`
            : (e as Error).message
        );
      }
      // The run goes on as a job: recorded, and followed with check_job, which stores its result.
      if (result.job) {
        const view = await ctx.jobs.create(ctx, {
          session: sid,
          fn: a.id,
          ...result.job,
          call: { logged, inputHandles, kind: asArtifactKind(descriptor.output.kind) },
          began: t0,
        });
        await ctx.log(sid, { tool: "invoke_analysis_function", params: logged, inputHandles, outputHandles: [], result: { job: view.job }, durationMs: Date.now() - t0, status: "ok" });
        const follow = followWords(view.job, drawsViews(server));
        const said = [...readNotes, result.note, follow].filter(Boolean).join(" ");
        const text = [...fieldNotes, `${a.id}: ${said}`].join("\n");
        return textReply(text, { job: view, note: said, ...result.structured, ...(fieldNotes.length ? { notes: fieldNotes } : {}) });
      }
      // A result that is not the output the function gives for good inputs (a null for a
      // number, an {error}) is a failure, not a value.
      const wrong = resultProblem(descriptor, result.value, result.meta?.kind === "timeseries");
      if (wrong) return failed(`${wrong}. An input is likely missing, of the wrong kind or out of range.`);

      // A function that knows what its result is says so (`meta`): a cleaned series keeps the
      // units and time axis of the one it came from. Otherwise the descriptor's declared kind
      // is used, with "table" for scalars, records and anything else.
      const res = await storeResult(ctx, { session: sid, fn: a.id, kind: asArtifactKind(descriptor.output.kind), result, inputHandles, logged, began: t0 });
      const reply = replyForPut(res, [...fieldNotes, ...readNotes, result.note ? `${a.id}: ${result.note}` : `Invoked ${a.id}.`].join("\n"));
      Object.assign(reply.structuredContent, result.structured);
      // Claude Code shows the structured content, not the text. What the function said of its
      // result (a travel time, the units of a convolution, how a table was read) was only in the
      // text until 2026-10-15 (found by the client tests); what was moved or not read is there too.
      const said = [...readNotes, result.note].filter(Boolean).join(" ");
      if (said && (reply.structuredContent as Record<string, unknown>).note === undefined) (reply.structuredContent as Record<string, unknown>).note = said;
      if (fieldNotes.length) {
        const own = (result.structured as { notes?: unknown } | undefined)?.notes;
        (reply.structuredContent as Record<string, unknown>).notes = [...fieldNotes, ...(Array.isArray(own) ? own : own ? [own] : [])];
      }
      return reply;
    }
  );
}
