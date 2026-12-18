[HydroMCP](../../README.md) › MCP server

# @hydromcp/mcp-server

The HydroMCP server: a stdio MCP server with tools for retrieving, analyzing, mapping and charting
hydrologic data. Analysis is reached through three of them: `list_analysis_functions`,
`describe_analysis_function` and `invoke_analysis_function`. Every tool reads and writes through
[`@hydromcp/workspace-store`](../workspace-store/), so large results are handles, not text in
the model's context.

To use the server, follow the [root README](../../README.md): it runs this server in Docker.
This page is for working on the server.

The [development guide](../../docs/guides/development.md) covers where the code is, setting up,
running the tests and a development server, and how to add and remove functions, geo ops, data
sources and tools.

## Layout

```
src/server.ts      entry point: registers the tools, connects over stdio
src/context.ts     the store, the catalog and the current session
src/tools/         one file per tool or tool group; added/, one file per tool added (_template.ts to
                   copy); removed.ts, the tools taken out
src/sources/       source definitions, one file each in defs/ with their live checks (_template.ts to
                   copy), the ones taken out (removed.ts), and the request engine
src/catalog/       catalog build, search, validation
src/retrievers/    native adapters, API keys, normalizers
src/gridded/       gridded retrieval (decode through the geo service)
src/geo/           dispatch to the geo-transform service
src/gateway/       the gateway: providers, the HydroLang index and its descriptions, search
src/hydromcp/      the analysis functions that are this server's own (hydromcp: on the gateway): the
                   built-in ones in functions.ts and the files it imports, and one file each in functions/
                   (_template.ts to copy)
src/hydrolang-fixes/  our replacements for HydroLang functions that were wrong
src/sandbox/       run_hydrolang_code: the runner and the process each snippet runs in
src/verify/        output checks
src/files/         the file bridge, for a future frontend
src/lib/           shared code: frequency fits, bucket model, units, periods, failures
test/              offline tests; test/reference/ holds the known-answer tests
sweep/             live datasource sweep, the specs of the sources that came with HydroMCP
                   (specs/), and its committed baselines
geo-specs/         geo spec suite
scripts/           seed, gc, smoke, audit, token count
```

## Running on the host

Needs:

- Node 24. TypeScript runs directly, with no build step.
- PostgreSQL. `DATABASE_URL` defaults to
  `postgres://postgres:postgres@localhost:5432/hydromcp`. The database Docker Compose runs is
  published on port 5433. To use it, set
  `DATABASE_URL=postgres://postgres:postgres@localhost:5433/hydromcp` in `.env` at the
  repository root for the server, and in the shell for `npm test` and the sweep, which pick
  their test database before `.env` is loaded.
- For geo tools and gridded retrieval, the `hydromcp` container running
  (`docker compose up -d` from the repo root). The server reaches its geo service at
  `GEO_CONTAINER_URL` (default `http://localhost:8808`) and must share its blob folder:
  `HYDRO_BLOB_ROOT` defaults to `packages/mcp-server/_blobs`, which compose mounts.

Settings and API keys go in `.env` at the repository root. [`.env.example`](../../.env.example) lists every
variable with its default and where to get each key. A key is never a tool param.

## Commands

Run from this folder, or from the repo root with `-w @hydromcp/mcp-server`.

| Command | Does | Needs |
|---|---|---|
| `npm start` | Runs the stdio server | Postgres |
| `npm run seed-catalog` | Rebuilds the datasource catalog in Postgres | Postgres |
| `npm test` | Offline tests, against the `hydromcp_test` database, which it creates and seeds | Postgres |
| `npm run typecheck` | `tsc --noEmit` | |
| `npm run smoke` | Drives the server as a real MCP client: retrieve, clean, annual maxima, frequency fit, chart, model, gateway, sandbox, lineage | Postgres, network |
| `npm run sweep` | Live sweep of every datasource case against the real vendors. Options are in the header of `sweep/sweep.ts` | Postgres, network, keys for gated sources |
| `npm run test:geo-specs` | Geo spec suite | Postgres, the container |
| `npm run test:noahmp` | `hydromcp:model.noahmp` against the model in the container | Postgres, the container |
| `npm run test:nn` | `hydromcp:nn.train` and `nn.predict` against PyTorch in the container | Postgres, the container built with PyTorch |
| `npm run test:noaa-lstm` | `hydromcp:model.noaaLstm` against NOAA's model in the container, held to what NOAA's own code gave | Postgres, the container built with PyTorch |
| `npm run chart-gallery` | Renders every chart kind and a set of awkward inputs to `chart-gallery/out/`, to be checked by eye: open `index.html`. `GALLERY_ONLY=bars,awkward` runs some groups or case ids | Postgres |
| `npm run gc` | Reports idle sessions and orphan blobs. `-- --idle-days 60 --apply` deletes | Postgres |
| `npm run audit-hydrolang` | Prints which HydroLang Analyze functions the gateway can call | |
| `npm run gateway-rubric` | Scores the gateway's function descriptions against the code they describe. `-- --upstream` scores HydroLang's JSDoc alone, `-- --all` lists every function, `-- stats.quantile` prints one | |
| `npm run geo-rubric` | Scores the geo ops' descriptions on the items of the description rubric a script can score. `-- --json <file>` also writes every fact | Postgres, the container |
| `node scripts/geo-smoke.ts` | Geo tools end to end through the running service | Postgres, the container |
| `node scripts/tool-tokens.ts` | Measures the context cost of the tool definitions. Exact token counts need `ANTHROPIC_API_KEY` | Postgres |

## Connecting a client

Against the container, with the MCP Inspector:

```
npx @modelcontextprotocol/inspector docker exec -i hydromcp node packages/mcp-server/src/server.ts
```

Against a server run on the host, in a client's MCP config. Use the absolute path to your
checkout:

```json
{
  "mcpServers": {
    "hydromcp-dev": {
      "command": "node",
      "args": ["<repo>/packages/mcp-server/src/server.ts"]
    }
  }
}
```

The server reads `DATABASE_URL` and the keys from `.env` at the repository root.
