// find_datasource / describe_datasource — the discovery half of retrieval. The agent
// resolves a data need to a source, then a source to its legal datatypes, then a
// (source, datatype) to a fillable param template — before calling retrieve_data.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerContext } from "../context.ts";
import type { DatatypeInfo, VocabInfo } from "../catalog/catalog.ts";
import { labelOf, namesOf, type StandardName } from "../lib/standard-names.ts";
import { tagMatch, textMatch, textMatchStrict } from "../catalog/match.ts";
import { textReply, errorReply, type ToolReply } from "../lib/tool-io.ts";
import { keyEnvVar as datatypeKeyEnvVar, keyOptional } from "../retrievers/registry.ts";
import { isDatatypeExecutable } from "../retrievers/registry.ts";
import { formatPeriod, parseWanted } from "../lib/period.ts";
import { callText } from "../lib/failure.ts";
import { describeNotOffered, notOfferedIn } from "../catalog/not-offered.ts";

/**
 * Fixed-order capability tags, one bracket per fact, same vocabulary at every
 * call site: source line (find_datasource), source header (describe_datasource),
 * and per-datatype line (describe_datasource's list view). Previously these three
 * places each rolled their own — source lines showed [executable]/[key], datatype
 * lines mixed [bbox·network] with a raw "(GET json P1D)" dump of method/format/
 * resolution. Order: [status][key?][spatial·granularity?][temporal_res?].
 * http_method/response_format are deliberately excluded here — that's "how to
 * call it" mechanics, not "what is it" discovery info, and already has its own
 * `endpoint:` line in the single-datatype params view.
 */
/** Reply-size standard: the longest a description, note, example and quirk
 *  may run in a describe/find reply, and how many allowed values are listed. The full text
 *  stays in structuredContent. Checked across the catalog by test/catalog.test.ts. */
const DESC_MAX = 90;
const NOTE_MAX = 100;
const EXAMPLE_MAX = 60;
const QUIRKS_MAX = 200;
const ALLOWED_MAX = 10;
const CALL_MAX = 400;

/** `text` cut to `max` characters. */
function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** An allowed-values list: the ones matching `variable` when it's given and any do, else the
 *  first ALLOWED_MAX, with a count of the rest. */
function allowedList(values: string[], variable?: string): string {
  const matching = variable ? values.filter((v) => textMatch(variable, v)) : [];
  const shown = (matching.length ? matching : values).slice(0, ALLOWED_MAX);
  const rest = values.length - shown.length;
  const label = matching.length ? `allowed (matching '${variable}')` : "allowed";
  return `${label}: ${shown.join("|")}${rest > 0 ? ` (+${rest} more${matching.length ? "" : "; narrow with variable=…"})` : ""}`;
}

/** A selector's vocabulary: variable=code (units) for the active entries (the ones matching
 *  `variable` when given), at most ALLOWED_MAX, plus counts of the rest and of the entries
 *  not yet proven live. */
function variablesList(entries: VocabInfo[], variable?: string): string {
  const active = entries.filter((e) => e.status === "active");
  const unverified = entries.length - active.length;
  const matching = variable ? active.filter((e) => tagMatch(variable, namesOf(e.variable as StandardName))) : active;
  const shown = matching.slice(0, ALLOWED_MAX).map((e) => `${labelOf(e.variable as StandardName)}=${e.code}${e.units ? ` (${e.units})` : ""}`);
  const rest = matching.length - shown.length;
  const label = variable ? `variables matching '${variable}'` : "variables";
  const tail = [rest > 0 ? `+${rest} more${variable ? "" : "; narrow with variable=…"}` : "", unverified ? `${unverified} not yet verified` : ""].filter(Boolean).join("; ");
  return `${label}: ${shown.join(", ") || "none active"}${tail ? ` (${tail})` : ""}`;
}

/** A complete retrieve_data call from a datatype's example request, to copy with the
 *  values changed. `status` says whether it passed the last live sweep. */
function exampleCall(source: string, datatype: string, example: string, status: string | null): string {
  // Cut JSON would be a broken call: a longer example isn't shown (none is, test/describe-size).
  if (example.length > CALL_MAX) return "";
  const proof = status === "verified" ? "worked in the last live check" : "not yet checked live";
  return (
    `\nExample call (${proof}; change the values, keep the keys):\n` +
    `  ${callText(source, datatype, example)}`
  );
}

/** The first sentence of `text`, at most `max` characters. */
function short(text: string, max: number): string {
  // A sentence ends at ". " or "; " before a capital, so "(e.g. 2t)" doesn't end one, and
  // not after an abbreviation: "e.g. USGS-05454500" once cut a note to "…, e.g.".
  const first = text.split(/(?<!\b(?:e\.g|i\.e|etc|vs|approx|cf|incl|no|ca)\.)(?<=[.;])\s+(?=[A-Z])/)[0].trim();
  return first.length <= max ? first : `${first.slice(0, max - 1).trimEnd()}…`;
}

function statusTags(opts: { status: "executable" | "discovery-only" | "not wired"; key?: boolean; facet?: string; temporalRes?: string | null }): string {
  const tags: string[] = [opts.status];
  if (opts.key) tags.push("key");
  if (opts.facet) tags.push(opts.facet);
  if (opts.temporalRes) tags.push(opts.temporalRes);
  return tags.map((t) => `[${t}]`).join("");
}

/**
 * Producer/consumer chain hints for a datatype, resolved against its sibling datatypes:
 * what upstream datatype yields each entity it consumes, and what downstream datatype
 * consumes each entity it produces. Only in-catalog datatypes are named — entities with no
 * catalogued producer (e.g. `bbox`) are surfaced as a bare requirement for the client to fill.
 */
function chainLines(d: DatatypeInfo, all: DatatypeInfo[]): string[] {
  const lines: string[] = [];
  for (const need of d.consumes ?? []) {
    const from = all.filter((x) => x.datatype !== d.datatype && (x.produces ?? []).includes(need)).map((x) => x.datatype);
    lines.push(`consumes ${need}${from.length ? ` ← ${from.join(", ")}` : ""}`);
  }
  for (const out of d.produces ?? []) {
    const to = all.filter((x) => x.datatype !== d.datatype && (x.consumes ?? []).includes(out)).map((x) => x.datatype);
    if (to.length) lines.push(`produces ${out} → ${to.join(", ")}`);
  }
  return lines;
}

export function registerDatasourceTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "find_datasource",
    {
      title: "Find a datasource",
      description:
        "Search the cataloged data sources for a need. `variable` is matched on whole words against each " +
        "source's variables (with hydrology synonyms: 'streamflow'→discharge, 'rainfall'→precipitation), then " +
        "fuzzily (typos, source names) if nothing matches. `region` filters to sources covering the place (a " +
        "place inside it, a larger region containing it, or global): 'Iowa' keeps US sources; an unrecognized place is " +
        "flagged and only ranks. `resolution` (ISO-8601, e.g. 'P1D', 'PT1H') ranks sources offering it first, then finer " +
        "or unrecorded ones, and leaves out coarser ones. `period` (dates) leaves out sources whose record misses them " +
        "and ranks those covering them first. `shape` keeps station, grid or geometry data only. Each hit lists up to 3 datatypes: the ones " +
        "answering the query (↳), else the source's main ones (·). Then describe_datasource(source, datatype) for params.",
      inputSchema: {
        variable: z
          .string()
          .max(200)
          .describe(
            "One physical quantity or topic, in a few words: 'discharge', 'dew point', 'rainfall', 'turbidity', " +
              "'watershed boundary'. Not a question or a sentence; leave out words like 'data' or 'measurements'. " +
              "'*' with a region gives an overview of everything that covers it."
          ),
        region: z
          .string()
          .max(120)
          .optional()
          .describe(
            "A country, a US or Australian state, a continent or region ('Europe', 'Nordic'), or 'global'. For a " +
              "city, river or basin, pass the state or country it's in (geocode gives a place's full name)."
          ),
        resolution: z.string().max(40).optional().describe("Temporal resolution, ISO-8601, e.g. 'P1D', 'PT1H', 'PT15M'."),
        period: z
          .string()
          .max(80)
          .optional()
          .describe(
            "Dates the data must reach: a year ('1995'), a date, or 'start/end' ('1950-01-01/1960-12-31'). Use 'now' and " +
              "offsets for moving dates: 'now/+P7D' next 7 days (forecasts), '-P30D/now' last 30 days; '..' leaves a side open."
          ),
        shape: z
          .enum(["station", "grid", "geometry"])
          .optional()
          .describe(
            "Only this kind of data. station: observations at gauges, stations or sampling sites; grid: gridded or modeled " +
              "fields (reanalysis, forecasts, radar, satellite, model output, also taken at a point); geometry: boundaries, " +
              "stream networks, other features. Leave it out unless the kind matters."
          ),
        limit: z.number().int().min(1).max(20).optional().describe("Most sources to return (default 5)."),
      },
    },
    async (a): Promise<ToolReply> => {
      // No variable ("what data do you have for Iowa?"): what covers the place, grouped by the
      // kind of data, instead of a search that can only fail.
      if (/^\s*(\*|all|any|anything|everything|data|all data|any data)\s*$/i.test(a.variable)) {
        const covering = await ctx.catalog.overview(a.region);
        // `shape` narrows the overview as it narrows a search.
        const all = a.shape ? covering.filter((s) => s.shapes.includes(a.shape!)) : covering;
        if (!all.length) {
          return textReply(
            covering.length
              ? `No cataloged source of ${a.shape} data covers '${a.region}'. Leave shape out to see the ${covering.length} that cover it.`
              : `No cataloged source covers '${a.region}'. Try the state or country it's in, or a larger region.`,
            { region: a.region, sources: [] }
          );
        }
        const line = (s: (typeof all)[number]) => `  ${s.source} — ${short(s.variables.slice(0, 6).join(", ") || s.description, 110)}`;
        // A source is listed under each kind of data it has: NHDPlus's gauges are station data,
        // its flowlines a network.
        const groups = ([
          ["station", "Station and gauge data", all.filter((s) => s.shapes.includes("station"))],
          ["grid", "Grids and models", all.filter((s) => s.shapes.includes("grid"))],
          ["geometry", "Boundaries and networks", all.filter((s) => s.shapes.includes("geometry"))],
          [null, "Other (alerts, bulletins, tables)", all.filter((s) => !s.shapes.length)],
        ] as [string | null, string, (typeof all)[number][]][])
          .filter(([shape]) => !a.shape || shape === a.shape)
          .map(([, title, g]) => [title, g] as [string, (typeof all)[number][]]);
        const own = all.filter((s) => s.relation !== "global").length;
        const text =
          `What covers ${a.region ?? "anywhere"}${a.shape ? ` with ${a.shape} data` : ""}: ${all.length} source(s)${a.region ? `: ${own} regional (the place or a region containing it), the rest global` : ""}.\n` +
          groups
            .filter(([, g]) => g.length)
            .map(([title, g]) => `${title}:\n${g.slice(0, 12).map(line).join("\n")}${g.length > 12 ? `\n  (+${g.length - 12} more)` : ""}`)
            .join("\n") +
          `\nNext: find_datasource(variable, region) for a specific need, or describe_datasource(source).`;
        return textReply(text, { region: a.region, sources: all as unknown[] });
      }
      if (a.period && !parseWanted(a.period)) {
        return errorReply(
          `period '${a.period}' isn't a date or interval I can read. Use a year ('1995'), a date ('2024-06-01'), ` +
            `'start/end' ('1950/1960'), or offsets from now ('now/+P7D', '-P30D/now').`
        );
      }
      // Among equal matches, sources callable now (no key needed, optional, or configured) first.
      const usable = (source: string, requiresKey: boolean) => !requiresKey || keyOptional(source) || !!process.env[datatypeKeyEnvVar(source)];
      const rows = await ctx.catalog.find(a.variable, a.region, a.resolution, a.limit ?? 5, usable, { period: a.period, shape: a.shape });
      // A place the region filter doesn't know only ranks; say so, so the caller can retry
      // with its state or country instead of trusting results from anywhere.
      const regionRecognized = a.region ? await ctx.catalog.regionKnown(a.region) : true;
      // Things the results would otherwise leave to the caller to guess: a place the filter
      // doesn't know, an endpoint the query names that isn't offered (ECMWF MARS), and dates
      // no forecast reaches (so a projection isn't read as a forecast).
      const notes: string[] = [];
      if (!regionRecognized) {
        notes.push(
          `Note: '${a.region}' isn't a region I recognize, so the results are NOT limited to it. Retry with the ` +
            `state or country it's in (e.g. 'Iowa', 'US', 'Thailand'); geocode gives a place's full name.`
        );
      }
      const gone = notOfferedIn(`${a.variable} ${a.region ?? ""}`);
      for (const g of gone) notes.push(`Note: ${describeNotOffered(g)}`);
      const when = a.period ? parseWanted(a.period) : null;
      if (when?.start && when.start > Date.now() + 16 * 86_400_000) {
        notes.push(
          "Note: no weather forecast reaches these dates (forecasts go about 16 days ahead, seasonal forecasts about 6 months). " +
            "What's listed for them is climate projections: model scenarios, not forecasts."
        );
      }
      const regionNote = notes.length ? `${notes.join("\n")}\n` : "";
      if (rows.length === 0) {
        const tries = [
          "a broader or related term (discharge, precipitation, air temperature, gage height, groundwater, water quality, snow)",
          a.resolution ? "leaving out resolution" : "",
          a.period ? "other dates, or no period" : "",
          a.shape ? "leaving out shape" : "",
          a.region ? "a larger region, or none" : "",
          "describe_datasource on a likely source with variable=… (its selector vocabularies list what it serves)",
        ].filter(Boolean);
        return textReply(
          `${regionNote}No cataloged source matched '${a.variable}'${a.region ? ` in ${a.region}` : ""}${a.resolution ? ` at ${a.resolution}` : ""}${a.period ? ` for ${a.period}` : ""}${a.shape ? ` (${a.shape} data)` : ""}. ` +
            `Try ${tries.join("; ")}.`,
          { variable: a.variable, region: a.region, regionRecognized, notOffered: gone, candidates: [] }
        );
      }
      const text = rows
        .map((r) => {
          const head = `  ${r.source} ${statusTags({ status: r.executable ? "executable" : "discovery-only", key: r.requiresKey && !keyOptional(r.source) })} — ${short(r.description || r.variables.join(", "), 120)}`;
          const dts = (r.datatypes ?? []).map((d) => {
            // How to ask for the variable: the selector param and its code.
            const via = d.via?.length ? ` via ${d.via.map((v) => `${v.param}=${v.code}`).join(" or ")}` : "";
            const span = a.period && d.period ? ` {${d.period}}` : "";
            return `      ${d.matched ? "↳" : "·"} ${d.datatype}${d.temporal_res ? ` [${d.temporal_res}]` : ""}${span}${via} — ${short(d.description, DESC_MAX)}`;
          });
          return [head, ...dts].join("\n");
        })
        .join("\n");
      const where = `${a.region ? ` in ${a.region}` : ""}${a.resolution ? ` at ${a.resolution}` : ""}${a.period ? ` for ${a.period}` : ""}${a.shape ? ` (${a.shape} data)` : ""}`;
      return textReply(
        `${regionNote}Sources for '${a.variable}'${where}, best first (↳ datatype answers the query, · main datatype):\n${text}\n` +
          `Next: describe_datasource(source, datatype) for its params.`,
        { variable: a.variable, region: a.region, regionRecognized, notOffered: gone, resolution: a.resolution, period: a.period, shape: a.shape, candidates: rows as unknown[] }
      );
    }
  );

  server.registerTool(
    "describe_datasource",
    {
      title: "Describe a datasource",
      description:
        "Describe a source's datatypes, or, when a datatype is given, the fillable param template for that " +
        "(source, datatype): each param's required flag, type, a short note, an example, and its allowed values. " +
        "`variable` narrows it to what serves a variable: the datatypes that mention it, and the allowed values " +
        "that match it (e.g. variable='dew point'). Fill the template and pass it as `params` to retrieve_data.",
      inputSchema: {
        source: z.string().max(80).describe("Source key, e.g. 'usgs'."),
        datatype: z.string().max(80).optional().describe("Datatype, e.g. 'daily-values'. Omit to list datatypes."),
        variable: z.string().max(200).optional().describe("Only what serves this variable, e.g. 'dew point', 'discharge'."),
      },
    },
    async (a): Promise<ToolReply> => {
      const status = await ctx.catalog.sourceStatus(a.source);
      if (!status) return errorReply(await ctx.catalog.unknownSource(a.source));

      // Inform when a key is needed (and exactly which env var to set). The key value
      // itself stays server-side — never requested from, or shown to, the agent.
      const keyEnvVar = status.requires_key ? datatypeKeyEnvVar(a.source, a.datatype) : null;
      const optionalKey = status.requires_key && keyOptional(a.source);
      const sentAs = `sent as '${status.key_name ?? "?"}'; never pass it as a param, it isn't recorded in provenance`;
      const keyNotice = !status.requires_key
        ? ""
        : optionalKey
          ? `\nOptional API key: works without one at a lower rate limit; ${keyEnvVar} on the server raises it (${sentAs}).`
          : `\n⚠ Requires an API key: set ${keyEnvVar} on the server (${sentAs}).`;
      const keyInfo = { requiresKey: status.requires_key && !optionalKey, keyOptional: optionalKey, keyName: status.key_name, keyEnvVar };

      if (!a.datatype) {
        const all = await ctx.catalog.datatypes(a.source);
        // With a variable, the datatypes whose name or description answer it (all of them
        // when none does, with a note saying so).
        // A datatype answers when its name or description mention the variable, or its
        // active vocabulary serves it.
        const served = a.variable
          ? new Set((await ctx.catalog.vocabulary(a.source)).filter((v) => tagMatch(a.variable!, namesOf(v.variable as StandardName))).map((v) => v.datatype))
          : new Set<string>();
        const answering = a.variable ? all.filter((d) => served.has(d.datatype) || textMatchStrict(a.variable!, `${d.datatype} ${d.description}`)) : all;
        const dts = answering.length ? answering : all;
        const filterNote = a.variable
          ? answering.length
            ? ` (the ones mentioning '${a.variable}'; ${all.length - answering.length} more without it)`
            : ` (none mentions '${a.variable}' by name; it may be a value of a selector param: describe a datatype with variable='${a.variable}')`
          : "";
        const text =
          `Source '${a.source}' ${statusTags({ status: status.executable ? "executable" : "discovery-only" })} datatypes${filterNote}:${keyNotice}\n` +
          dts
            .map((d) => {
              const chain = chainLines(d, all);
              // Source-level [executable] doesn't mean every one of its datatypes is wired
              // into the retriever; flag that per datatype.
              const wired = status.executable && isDatatypeExecutable(a.source, d.datatype);
              const tag = statusTags({
                status: !status.executable ? "discovery-only" : wired ? "executable" : "not wired",
                facet: [...new Set([d.spatial_query, d.granularity].filter(Boolean))].join("·") || undefined,
                temporalRes: d.temporal_res,
              });
              const span = d.period_end ? ` {${formatPeriod({ start: d.period_start ?? undefined, end: d.period_end })}}` : "";
              return `  ${d.datatype} ${tag}${span} — ${short(d.description || "", DESC_MAX)}` + (chain.length ? `\n      ↳ ${chain.join("; ")}` : "");
            })
            .join("\n") +
          `\nNext: describe_datasource(source, datatype) for its params.`;
        return textReply(text, {
          source: a.source, executable: status.executable, ...keyInfo, variable: a.variable,
          datatypes: dts.map((d) => ({ ...d, executable: status.executable && isDatatypeExecutable(a.source, d.datatype) })) as unknown[],
        });
      }

      const params = await ctx.catalog.params(a.source, a.datatype);
      if (params.length === 0) {
        const dts = await ctx.catalog.datatypes(a.source);
        if (!dts.some((d) => d.datatype === a.datatype)) {
          return errorReply(ctx.catalog.unknownDatatype(a.source, a.datatype, dts.map((d) => d.datatype)));
        }
      }
      const template: Record<string, string> = {};
      // Selector vocabularies: active entries, and unverified ones (not yet proven live).
      const vocab = await ctx.catalog.vocabulary(a.source, a.datatype, ["active", "unverified"]);
      const lines = params.map((p) => {
        template[p.name] = p.example ?? "";
        const bits = [`${p.name}${p.required ? "*" : ""}`, `${p.value_type}${p.units ? ` (${p.units})` : ""}`];
        if (p.note) bits.push(short(p.note, NOTE_MAX));
        if (p.example) bits.push(`e.g. ${clip(p.example, EXAMPLE_MAX)}`);
        if (p.pattern) bits.push(`pattern /${clip(p.pattern, EXAMPLE_MAX)}/`);
        if (p.allowed?.length) bits.push(allowedList(p.allowed, a.variable));
        const own = vocab.filter((v) => v.param === p.name);
        if (own.length) bits.push(variablesList(own, a.variable));
        return `  ${bits.join(" — ")}`;
      });
      const allDts = await ctx.catalog.datatypes(a.source);
      const dt = allDts.find((d) => d.datatype === a.datatype);
      const chain = dt ? chainLines(dt, allDts) : [];
      const executable = status.executable && isDatatypeExecutable(a.source, a.datatype);
      const notWiredNotice = status.executable && !executable
        ? `\n⚠ Cataloged but not wired into the retriever yet: retrieve_data rejects (${a.source}, ${a.datatype}). The template is for reference.`
        : "";
      const tag = dt
        ? statusTags({
            status: !status.executable ? "discovery-only" : executable ? "executable" : "not wired",
            facet: [...new Set([dt.spatial_query, dt.granularity].filter(Boolean))].join("·") || undefined,
            temporalRes: dt.temporal_res,
          })
        : "";
      const header = [
        `Params for (${a.source}, ${a.datatype}) ${tag}  [* = required]:${keyNotice}${notWiredNotice}`,
        dt?.description ? `  ${short(dt.description, 180)}` : null,
        chain.length ? `  chains: ${chain.join("; ")}` : null,
        ...(dt?.one_of ?? []).map((g) => `  ${g.exclusive === false ? "at least one of" : "exactly one of"}: ${g.params.join(" | ")} (${g.name})`),
        dt?.period_end ? `  period: ${formatPeriod({ start: dt.period_start ?? undefined, end: dt.period_end, maxSpan: dt.max_span ?? undefined })}` : null,
        dt?.dry_run
          ? `  ${dt.dry_run === "queued" ? "a queued job (minutes)" : "can be a large read"}: retrieve_data(..., dry_run=true) says what it would cost first`
          : null,
        dt?.quirks ? `  note: ${short(dt.quirks, QUIRKS_MAX)}` : null,
        dt?.endpoint ? `  endpoint: ${dt.http_method ?? ""} ${clip(dt.endpoint, 160)}`.trimEnd() : null,
        dt?.doc_url ? `  docs: ${dt.doc_url}` : null,
      ]
        .filter(Boolean)
        .join("\n");
      // A whole call to copy and edit: the sweep's known-good request where there is one.
      const call = dt?.example && executable ? exampleCall(a.source, a.datatype, dt.example, dt.example_status) : "";
      return textReply(`${header}\n${lines.join("\n")}${call}`, {
        source: a.source, datatype: a.datatype, executable, ...keyInfo, variable: a.variable,
        datatypeInfo: dt as unknown, params: params as unknown[], template,
      });
    }
  );
}
