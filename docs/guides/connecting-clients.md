[HydroMCP](../../README.md) › [Guides](README.md) › Connecting a client

# Connecting a client

The HydroMCP server is started with the same command in every client. The command runs the
server inside the `hydromcp` container, so Docker must be running and the containers started
with `docker compose up -d --build`, as described in the
[README](../../README.md#4-getting-started).

```
docker exec -i hydromcp node packages/mcp-server/src/server.ts
```

This command is the entire client configuration. Paths, API keys and server settings are all
kept in the container.

HydroMCP is a local server, started by the client and connected over standard input and output
(stdio). Any client able to start a local server can use it. ChatGPT on the web is limited to
remote servers over HTTPS, so it is currently unsupported.

A geo op can take up to 120 seconds (`GEO_OP_TIMEOUT_MS`). Set the client's tool timeout above
120 seconds so that long calls complete.

## Contents

- [Claude Code](#claude-code)
- [Claude Desktop](#claude-desktop)
- [Codex and the ChatGPT desktop app](#codex-and-the-chatgpt-desktop-app)
- [Cursor](#cursor)
- [OpenAI Agents SDK (Python)](#openai-agents-sdk-python)

## Claude Code

```bash
claude mcp add hydromcp -- docker exec -i hydromcp node packages/mcp-server/src/server.ts
```

Run `/mcp` in Claude Code to confirm that `hydromcp` is connected.

## Claude Desktop

In Claude Desktop, open **Settings → Developer → Edit Config** to open
`claude_desktop_config.json`. Add the server as shown below, save the file and restart Claude
Desktop.

```json
{
  "mcpServers": {
    "hydromcp": {
      "command": "docker",
      "args": ["exec", "-i", "hydromcp", "node", "packages/mcp-server/src/server.ts"]
    }
  }
}
```

## Codex and the ChatGPT desktop app

```bash
codex mcp add hydromcp -- docker exec -i hydromcp node packages/mcp-server/src/server.ts
```

The server is added to `~/.codex/config.toml`. This file is shared by all Codex clients,
including the Codex IDE extension and the ChatGPT desktop app, so one entry is enough for all of
them.

The default tool timeout in Codex is 60 seconds. In the same file, raise `tool_timeout_sec` to
180 seconds, and `startup_timeout_sec` to 30 seconds to allow time for the server to start in the
container.

```toml
[mcp_servers.hydromcp]
command = "docker"
args = ["exec", "-i", "hydromcp", "node", "packages/mcp-server/src/server.ts"]
startup_timeout_sec = 30
tool_timeout_sec = 180
```

## Cursor

Add the server to `.cursor/mcp.json` in a project folder to use it in that project, or to
`~/.cursor/mcp.json` to use it in every project.

```json
{
  "mcpServers": {
    "hydromcp": {
      "type": "stdio",
      "command": "docker",
      "args": ["exec", "-i", "hydromcp", "node", "packages/mcp-server/src/server.ts"]
    }
  }
}
```

## OpenAI Agents SDK (Python)

In the Agents SDK, the server is started with `MCPServerStdio`.
`client_session_timeout_seconds` is the time limit for one tool call, so set it above 120
seconds.

```python
import asyncio
from agents import Agent, Runner
from agents.mcp import MCPServerStdio

async def main():
    async with MCPServerStdio(
        name="hydromcp",
        params={
            "command": "docker",
            "args": ["exec", "-i", "hydromcp", "node", "packages/mcp-server/src/server.ts"],
        },
        client_session_timeout_seconds=180,
    ) as server:
        agent = Agent(
            name="Hydrology assistant",
            instructions="Use the HydroMCP tools to answer hydrology questions.",
            mcp_servers=[server],
        )
        result = await Runner.run(agent, "Retrieve daily streamflow for USGS site 01646500 for 2020.")
        print(result.final_output)

asyncio.run(main())
```
