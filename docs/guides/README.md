[HydroMCP](../../README.md) › Guides

# Guides

## Using HydroMCP

| Guide | Covers |
|---|---|
| [Connecting a client](connecting-clients.md) | Setup and tool timeouts for Claude Code, Claude Desktop, Codex, Cursor and the OpenAI Agents SDK |
| [Configuration](configuration.md) | Memory, PyTorch, GPU and server settings, API keys and ports |
| [Removing old sessions and blobs](removing-old-sessions.md) | Deleting idle sessions and their blobs (stored result files) with the `gc` script, by hand or at a set interval |
| [Troubleshooting](troubleshooting.md) | Common errors and their fixes |

## Developing HydroMCP

Start with the [development guide](development.md): setting up, running tests and a development
server, and choosing what to add. Each kind of addition then has a page of its own:

| Page | Covers |
|---|---|
| [Analysis functions](development/analysis-functions.md) | Adding and removing a `hydromcp:` analysis function, including one whose work runs in the geo service as a job |
| [Geo ops](development/geo-ops.md) | Adding and removing an op of our own or one of GDAL's algorithms |
| [Data sources](development/data-sources.md) | Adding and removing a data source, with its live checks |
| [Tools](development/tools.md) | Adding and removing an MCP tool |
| [Changing what comes with HydroMCP](development/built-in.md) | Updating recorded results and counts, and replacing a faulty HydroLang function |

The components have READMEs of their own, for working on their code:

| Component | README |
|---|---|
| MCP server | [`packages/mcp-server`](../../packages/mcp-server/README.md): layout, commands, running on the host |
| Workspace store | [`packages/workspace-store`](../../packages/workspace-store/README.md): how results and their history are stored |
| Geo service | [`containers/geo-transform`](../../containers/geo-transform/README.md): its interface, source layout, remote stores and tests |
