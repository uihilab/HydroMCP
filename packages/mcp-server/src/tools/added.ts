// The MCP tools added as files in added/: each file exports one AddedTool, which registers the
// tool and gives calls to check it with, so adding a tool is adding its file (and a row in the
// README's tool table). They are registered after the tools that come with HydroMCP, in the order
// of their file names (server.ts). A file whose name starts with "_" is left out (a template).
//
// Every tool's definition is sent to the model at the start of every conversation, so a tool is
// added only for work that is not a data source, a geo op or an analysis function.

import { readdirSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerContext } from "../context.ts";
import type { ProviderRegistry } from "../gateway/registry.ts";

/** What a tool may need beside the server and the context. */
export interface ToolDeps {
  /** The analysis functions, as the gateway tools list and call them. */
  registry: ProviderRegistry;
}

/** A call to check a tool with, through an MCP client (test/added-tools.test.ts). */
export interface ToolCase {
  arguments: Record<string, unknown>;
  /** Text the reply must contain. */
  text?: string;
  /** Fields the reply's structured content must have, with these values. */
  structured?: Record<string, unknown>;
  /** The call must be refused (an error reply). */
  error?: boolean;
}

export interface AddedTool {
  /** The tool's name, as register gives it to server.registerTool. */
  name: string;
  register(server: McpServer, ctx: ServerContext, deps: ToolDeps): void;
  cases?: ToolCase[];
}

const DIR = new URL("./added/", import.meta.url);

const isTool = (v: unknown): v is AddedTool =>
  !!v && typeof v === "object" && typeof (v as AddedTool).name === "string" && typeof (v as AddedTool).register === "function";

/** The file each added tool came from, by name, for the tests to name it. */
export const FILE_OF = new Map<string, string>();

async function load(): Promise<AddedTool[]> {
  const tools: AddedTool[] = [];
  for (const f of readdirSync(DIR).filter((n) => n.endsWith(".ts") && !n.startsWith("_")).sort()) {
    const mod = await import(new URL(f, DIR).href);
    const found = Object.values(mod).filter(isTool);
    if (found.length !== 1) throw new Error(`tools/added/${f} must export exactly one tool (found ${found.length}).`);
    tools.push(found[0]);
    FILE_OF.set(found[0].name, `src/tools/added/${f}`);
  }
  const dup = tools.map((t) => t.name).find((n, i, all) => all.indexOf(n) !== i);
  if (dup) throw new Error(`two files in tools/added/ add the tool '${dup}'.`);
  return tools;
}

export const ADDED_TOOLS: AddedTool[] = await load();
