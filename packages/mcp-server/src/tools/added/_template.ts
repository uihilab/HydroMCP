// A template for an MCP tool. Copy it to a file of your own in this folder, named for the tool
// (list-quantities.ts), change everything in it, and add the tool to the README's tool table.
// Every .ts file here is loaded when the server starts and must export one AddedTool; a file
// whose name starts with "_", like this one, is left out. The tool is registered after the ones
// that come with HydroMCP, and its cases are run by npm test (test/added-tools.test.ts).
//
// A tool's definition (its description and input schema) is sent to the model at the start of
// every conversation, so keep it short, and add a tool only for work that is not a data source,
// a geo op or an analysis function. node packages/mcp-server/scripts/tool-tokens.ts measures it.

import { z } from "zod";
import { QUANTITIES } from "../../lib/standard-names.ts";
import { errorReply, textReply, type ToolReply } from "../../lib/tool-io.ts";
import type { AddedTool } from "../added.ts";

export const LIST_QUANTITIES: AddedTool = {
  name: "list_quantities",
  // server: the MCP server; ctx: the session, the store of results and the catalog
  // (src/context.ts); deps.registry: the analysis functions.
  register(server, _ctx, _deps) {
    server.registerTool(
      "list_quantities",
      {
        title: "List the quantities the server knows",
        description: "The quantities results are stored as (discharge, precipitation, …), with their units and the names they are also searched by.",
        inputSchema: {
          filter: z.string().optional().describe("Words in a quantity's name or its other names, e.g. 'flow'."),
        },
      },
      // Reply with textReply(text, structured): some clients show the text, others the structured
      // content. Refuse with errorReply(message), saying what to give instead.
      async ({ filter }): Promise<ToolReply> => {
        const words = filter?.toLowerCase().trim();
        const rows = Object.entries(QUANTITIES as Record<string, { label?: string; aliases?: string[]; canonicalUnits?: string }>)
          .map(([name, q]) => ({ name, units: q.canonicalUnits ?? null, aliases: q.aliases ?? [] }))
          .filter((q) => !words || [q.name.replace(/_/g, " "), ...q.aliases].some((n) => n.includes(words)));
        if (!rows.length) return errorReply(`No quantity matched '${filter}'. Call list_quantities without a filter to see them all.`);
        const text = rows.map((q) => `  ${q.name}${q.units ? ` (${q.units})` : ""}${q.aliases.length ? ` — also: ${q.aliases.join(", ")}` : ""}`).join("\n");
        return textReply(`${rows.length} quantit${rows.length === 1 ? "y" : "ies"}:\n${text}`, { quantities: rows });
      }
    );
  },
  // Calls with what their reply must hold: text it contains, structured fields with these
  // values, or error: true for a call that must be refused.
  cases: [
    { arguments: { filter: "streamflow" }, text: "discharge (m3/s)" },
    { arguments: { filter: "no such quantity" }, error: true },
  ],
};
