#!/usr/bin/env node
// HydroMCP MCP server (Milestone 3). Stdio transport. Registers the surfaceable
// session/provenance tools plus the retrieve → clean → annual-extrema → frequency →
// chart vertical slice, all writing through the workspace-store handle contract.

import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ServerContext } from "./context.ts";
import { loadEnvFile } from "./lib/load-env.ts";
import { installDefaultUserAgent } from "./lib/fetch-ua.ts";
import { trustSystemCAs } from "./lib/tls-ca.ts";
import { registerSessionTools } from "./tools/session-tools.ts";
import { registerDatasourceTools } from "./tools/datasource.ts";
import { registerGeocode } from "./tools/geocode.ts";
import { registerRetrieve } from "./tools/retrieve.ts";
import { registerChart } from "./tools/chart.ts";
import { registerRunCode } from "./tools/run-code.ts";
import { registerGeoTransformTools } from "./tools/geo.ts";
import { ProviderRegistry } from "./gateway/registry.ts";
import { HydrolangProvider } from "./gateway/hydrolang-provider.ts";
import { HydromcpProvider } from "./gateway/hydromcp-provider.ts";
import { registerGatewayTools } from "./tools/gateway.ts";
import { registerJobTools } from "./tools/jobs.ts";
import { registerMapTools } from "./tools/map.ts";
import { registerDataCards } from "./cards/register.ts";
import { traceFile, traceTransport } from "./lib/trace.ts";
import { ADDED_TOOLS, FILE_OF } from "./tools/added.ts";
import { REMOVED_TOOLS } from "./tools/removed.ts";

/** What a host gives the model beside the tools (MCP's server instructions): how the tools fit
 *  together, so a user need not name them. */
export const INSTRUCTIONS =
  "This server solves hydroinformatics problems as a pipeline: get data (find_datasource, describe_datasource, retrieve_data), " +
  "transform it (run_geo_op), analyze it (invoke_analysis_function), and show the results (make_map for rasters and vectors, " +
  "make_chart for series and tables).\n\n" +
  "Every family works the same way: find or list, then describe, then run. Always describe a source, op or function before its " +
  "first call, because its parameters, units and pitfalls are given there. Each result is stored as a handle (ws://…), so pass " +
  "handles from one tool to the next instead of copying data. Record the question, site, period and quantity with set_scope as " +
  "soon as they are known, and read them back with get_scope at the start of each turn.\n\n" +
  "Large retrievals, model training and slow geo ops may return a job id instead of a result. To continue in the same turn, " +
  "call check_job with that job and wait: 50, and call it again until the job has ended; its reply then gives the result's handle.\n\n" +
  "Choose the simplest method that answers the question. Past floods, droughts or trends at a gauge need no model: analyze the " +
  "observed record (annualExtrema or frequency analysis or MK). An event or design " +
  "storm on a small basin calls for the equations in hydrolang:analyze.hydro (unit hydrograph, curve number, routing). A gauged " +
  "basin with years of record can be learned with hydromcp:nn.train and then run with hydromcp:nn.predict. An ungauged US basin " +
  "calls for hydromcp:model.noaaLstm. Snow, soil moisture or evapotranspiration call for hydromcp:model.noahmp, whose runoff " +
  "is for one column of land and is not streamflow at a gauge. Score any model against observations from a period it was not " +
  "trained on, with hydrolang:analyze.stats.efficiencies.\n\n" +
  "Report only what the tools returned. Do not fill gaps or invent values, pass on the warnings that replies give, and name the " +
  "source of every number.";

export async function createServer(ctx: ServerContext): Promise<McpServer> {
  const server = new McpServer(
    { name: "hydromcp", title: "HydroMCP", version: "0.1.0" },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS }
  );
  // Each tool as it is registered, so that one taken out in tools/removed.ts can be removed.
  const registered = new Map<string, RegisteredTool>();
  const registerTool = server.registerTool.bind(server) as unknown as (name: string, config: unknown, cb: unknown) => RegisteredTool;
  (server as unknown as { registerTool: unknown }).registerTool = (name: string, config: unknown, cb: unknown): RegisteredTool => {
    const tool = registerTool(name, config, cb);
    registered.set(name, tool);
    return tool;
  };

  registerSessionTools(server, ctx);
  registerDatasourceTools(server, ctx);
  registerGeocode(server, ctx);
  registerRetrieve(server, ctx);
  registerChart(server, ctx);
  // Stored rasters and vectors on a map, which a client may show as a view.
  registerMapTools(server, ctx);
  registerDataCards(server, ctx);
  registerRunCode(server, ctx);
  // Geo/vector/raster/table transforms — dispatched to the (invisible) transform container.
  registerGeoTransformTools(server, ctx);

  // Tier 2 gateway: the long tail of HydroLang Analyze behind three meta-tools.
  const registry = new ProviderRegistry();
  registry.register(new HydrolangProvider());
  registry.register(new HydromcpProvider());
  registerGatewayTools(server, ctx, registry);
  // Calls that run past their call, followed with check_job, which a client may show as a view.
  registerJobTools(server, ctx);

  // The tools added as files in tools/added/, after the ones above.
  for (const tool of ADDED_TOOLS) {
    tool.register(server, ctx, { registry });
    if (!registered.has(tool.name)) throw new Error(`${FILE_OF.get(tool.name)}: register did not register a tool named '${tool.name}'.`);
  }
  // The tools taken out in tools/removed.ts.
  for (const name of Object.keys(REMOVED_TOOLS)) {
    const tool = registered.get(name);
    if (!tool) throw new Error(`tools/removed.ts: '${name}' is not a tool of this server.`);
    tool.remove();
  }
  return server;
}

async function main(): Promise<void> {
  // stdout is the JSON-RPC channel on stdio transport. HydroLang's data module
  // is full of debug console.log calls ([Retrieve Debug], [Proxy Debug], …) that
  // would otherwise corrupt the protocol stream ("Unexpected token … is not valid
  // JSON" on the client). Route all console.* to stderr before anything can log.
  for (const m of ["log", "info", "debug", "warn"] as const) {
    console[m] = (...args: unknown[]) => process.stderr.write(args.map(String).join(" ") + "\n");
  }

  // Load local secrets (HYDRO_KEY_* API keys, DATABASE_URL) from a .env file if present,
  // without overriding real env vars. Path: $HYDRO_ENV_FILE or the .env at the repository root.
  const envFile = process.env.HYDRO_ENV_FILE ?? fileURLToPath(new URL("../../../.env", import.meta.url));
  const loaded = loadEnvFile(envFile);
  if (loaded) process.stderr.write(`[hydromcp] loaded ${loaded} var(s) from ${envFile}\n`);

  // Add a default User-Agent to outbound fetches (met.no and other APIs ask for one).
  installDefaultUserAgent();
  trustSystemCAs();

  const ctx = new ServerContext();
  await ctx.init();
  // Runs that end are stored as they end, whether or not anyone asks after them.
  ctx.jobs.watch(ctx);
  const server = await createServer(ctx);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // What the client asks, to a file, when HYDRO_TRACE_MCP is set.
  const trace = traceFile(ctx.blobRoot);
  if (trace) traceTransport(transport, trace);
  // Log to stderr only — stdout is the JSON-RPC channel.
  process.stderr.write("[hydromcp] MCP server ready on stdio\n");

  // A client ends a stdio session by closing stdin, and nothing can arrive after that. The
  // process then exits, freeing its memory and its Postgres connection: before 2026-12-03 it
  // stayed alive, held open by the job watcher's connection, and 100 such processes filled the
  // container's memory and Postgres's 100 connections. A retrieval this process runs itself
  // (StoredJobs.createHere) ends with it, so it gets up to OWN_JOBS_WAIT_MS to end and be stored
  // first. SIGINT and SIGTERM exit without that wait.
  let closing = false;
  const shutdown = async (waitForJobs = false) => {
    if (closing) return;
    closing = true;
    if (waitForJobs) await ctx.jobs.settle(OWN_JOBS_WAIT_MS);
    setTimeout(() => process.exit(0), CLOSE_WAIT_MS).unref(); // exit even if close() hangs
    await ctx.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.stdin.on("end", () => void shutdown(true));
  process.stdin.on("close", () => void shutdown(true));
}

/** How long a process whose client has gone waits for the retrievals it runs itself (the user's
 *  choice on 2026-12-03). */
const OWN_JOBS_WAIT_MS = 10 * 60_000;
/** How long ctx.close() may take before the process exits regardless. */
const CLOSE_WAIT_MS = 5_000;

// Run only when invoked directly (not when imported by the smoke test).
import { fileURLToPath } from "node:url";
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    process.stderr.write(`[hydromcp] fatal: ${e?.stack ?? e}\n`);
    process.exit(1);
  });
}
