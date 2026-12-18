// MCP tools taken out of what clients are offered: a tool's name, and why. One line takes out a
// tool that comes with HydroMCP: it is registered and then removed (server.ts), so tools/list
// leaves it out and a call to it is refused as an unknown tool. A tool added as a file in added/
// is taken out by deleting its file instead.
//
// Other tools' descriptions and the server's instructions (INSTRUCTIONS in server.ts) may still
// name a tool taken out; say so there if it matters. Results a tool stored, and the records of its
// calls, stay in their sessions until gc deletes them.

export const REMOVED_TOOLS: Record<string, string> = {
  // geocode: "not used in our work",
};
