[HydroMCP](../../README.md) › [Guides](README.md) › Development

# Development

This guide is for developers who want to extend HydroMCP or change its code. Read it in this
order:

1. [Setting up](#setting-up) and [Running tests](#running-tests), so that `npm test` passes
   before you change anything.
2. [Choosing the extension type](#choosing-the-extension-type), to decide what you are adding.
3. The page for that kind of addition, listed in
   [Extending HydroMCP](#extending-hydromcp). Each page links back here for the steps all
   additions share.

## Contents

- [Code locations](#code-locations)
- [Setting up](#setting-up)
- [Running tests](#running-tests)
- [Running a development server](#running-a-development-server)
- [Extending HydroMCP](#extending-hydromcp)
  - [Choosing the extension type](#choosing-the-extension-type)
  - [What every addition has in common](#what-every-addition-has-in-common)
  - [Checking an addition from a client](#checking-an-addition-from-a-client)
- [Terms](#terms)

## Code locations

All paths are relative to the repository root.

| Component | Defined in | Listed by |
|---|---|---|
| MCP tools | [`packages/mcp-server/src/tools/`](../../packages/mcp-server/src/tools/), registered in [`src/server.ts`](../../packages/mcp-server/src/server.ts). Added tools: `src/tools/added/`. | The [README's tool table](../../README.md#3-tools), or `node packages/mcp-server/scripts/tool-tokens.ts` |
| HydroLang analysis functions | The vendored [`packages/hydrolang-core`](../../packages/hydrolang-core/), described in [`src/gateway/hydrolang-notes.ts`](../../packages/mcp-server/src/gateway/hydrolang-notes.ts). Replacements for faulty ones: [`src/hydrolang-fixes/`](../../packages/mcp-server/src/hydrolang-fixes/). | `list_analysis_functions`, or `npm run audit-hydrolang -w @hydromcp/mcp-server` |
| HydroMCP's own analysis functions (`hydromcp:`) | Built-in: [`src/hydromcp/functions.ts`](../../packages/mcp-server/src/hydromcp/functions.ts) and the files it imports. Added: one file each in [`src/hydromcp/functions/`](../../packages/mcp-server/src/hydromcp/functions/). | `list_analysis_functions` |
| Geo ops | Built-in: [`containers/geo-transform/src/ops/`](../../containers/geo-transform/src/ops/), described in `ops/meta.mjs`; GDAL's algorithms offered in `src/gdal/listing.mjs`. Added: one file each in `src/ops/added/`. Removed: `src/ops/removed.mjs`. | `list_geo_ops`, or `curl http://localhost:8808/ops` |
| Data sources | One file each in [`packages/mcp-server/src/sources/defs/`](../../packages/mcp-server/src/sources/defs/). Removed: `src/sources/removed.ts`. | `find_datasource` |

In the second column, `src/` means `packages/mcp-server/src/` except in the geo ops row, where it
means `containers/geo-transform/src/`. The pages for each kind of addition give full paths.

## Setting up

Running the server or the tests on the host requires Node 24 or later and a PostgreSQL server.
Node runs the TypeScript source directly, with no build step. From the repository root:

```bash
npm install                                   # link the workspace packages
```

`DATABASE_URL` gives the PostgreSQL server's address and defaults to
`postgres://postgres:postgres@localhost:5432/hydromcp`. To use the database that Docker Compose
runs, which is published on port 5433, set `DATABASE_URL` in the shell. The tests and scripts
read it from the shell, before `.env` is loaded:

```bash
export DATABASE_URL=postgres://postgres:postgres@localhost:5433/hydromcp
```

```powershell
$env:DATABASE_URL = "postgres://postgres:postgres@localhost:5433/hydromcp"
```

On Windows with `core.autocrlf`, `npm install` can rewrite the line endings of
`packages/mcp-server/src/server.ts`, which then shows as changed with no change in its text.
`git checkout -- packages/mcp-server/src/server.ts` restores it.

## Running tests

Run these commands from the repository root:

```bash
npm run typecheck                             # check the TypeScript types, which Node does not
npm test                                      # offline tests, on a separate hydromcp_test database
npm run test:geo                              # geo service tests, in Docker (tags hydromcp:geo-test)
npm run sweep                                 # live check of every data source (network)
npm run smoke -w @hydromcp/mcp-server         # retrieval, catalog and analysis (network)
npm run test:geo-specs -w @hydromcp/mcp-server  # geo spec suite (needs the hydromcp container)

# geoprocessing end to end (needs the hydromcp container running)
HYDRO_BLOB_ROOT=packages/mcp-server/_blobs node packages/mcp-server/scripts/geo-smoke.ts
```

`npm test` creates a database beside the one in `DATABASE_URL`, `hydromcp_test`, and loads its
catalog once at the start of each run. Tests that change catalog rows use a database of their
own, which they drop when they end. `HYDRO_TEST_DATABASE_URL` names a different test database,
for example to run the tests of two working copies at once.

To run a single test file, run it from `packages/mcp-server`:

```bash
cd packages/mcp-server
node --import ./scripts/setup-test-db.ts --test test/series.test.ts
```

Some tests compare results with ones recorded in the repository. When a test fails because a
recorded result changed, see [Updating recorded results](development/built-in.md#updating-recorded-results).
The other commands are listed in the [server README](../../packages/mcp-server/README.md#commands).

## Running a development server

A server started on the host from the working copy runs your changes without rebuilding the
image. It uses the containers' database when `.env` at the repository root holds
`DATABASE_URL=postgres://postgres:postgres@localhost:5433/hydromcp`. It also uses the
container's geo service, at `http://localhost:8808`, and the same results folder,
`packages/mcp-server/_blobs`, so the containers must be running for anything that reaches the
geo service. To check an analysis function that is not `remote`, any PostgreSQL database the
server can create its tables in will do.

Add the server to a client under a second name, with the full path of `server.ts` in the
working copy. For Claude Code:

```bash
claude mcp add hydromcp-dev -- node /path/to/HydroMCP/packages/mcp-server/src/server.ts
```

The server reads the data source catalog in the database as it is. A new database has no
catalog, and the container loads the catalog from its own definitions each time it starts. So
after adding, changing or removing a data source, and after each container restart, load the
catalog from the working copy. The script reads `DATABASE_URL` from the shell, not from `.env`:

```bash
DATABASE_URL=postgres://postgres:postgres@localhost:5433/hydromcp npm run seed-catalog -w @hydromcp/mcp-server
```

A geo op runs in the geo service, inside the container, so a change to one needs the image
rebuilt with `docker compose up -d --build`, and the client reconnected.

[`scripts/smoke-client.ts`](../../packages/mcp-server/scripts/smoke-client.ts) shows a client
written as a script, which starts the server and calls its tools.

## Extending HydroMCP

Each kind of addition has a page of its own:

| Page | Covers |
|---|---|
| [Analysis functions](development/analysis-functions.md) | Adding and removing a `hydromcp:` analysis function, including one whose work runs in the geo service as a job |
| [Geo ops](development/geo-ops.md) | Adding and removing an op of our own or one of GDAL's algorithms |
| [Data sources](development/data-sources.md) | Adding and removing a data source, with its live checks |
| [Tools](development/tools.md) | Adding and removing an MCP tool |
| [Changing what comes with HydroMCP](development/built-in.md) | Updating recorded results and counts, and replacing a faulty HydroLang function |

### Choosing the extension type

Most new capabilities belong in one of the three families already served by HydroMCP:
analysis functions, geo ops and data sources. Each family has its own list, describe and
execute tools. A new entry becomes searchable and callable through those tools, and the size
of the tool definitions loaded by a client stays the same. A new tool, by contrast, adds its
full definition to the model's context in every conversation, so new tools are reserved for
work outside all three families.

| What you are adding | Where it goes | How clients reach it |
|---|---|---|
| A calculation on series or values, such as a statistic, an index or a model | [An analysis function](development/analysis-functions.md) | `invoke_analysis_function`, as `hydromcp:<name>` |
| An operation on a raster, a vector layer or a table | [A geo op](development/geo-ops.md) | `run_geo_op` |
| A new web API or dataset | [A data source](development/data-sources.md) | `find_datasource` and `retrieve_data` |
| Work outside all three families | [A new tool](development/tools.md) (rare) | The new tool |

Before adding an entry, search for it with `list_analysis_functions`, `list_geo_ops` or
`find_datasource` to confirm that it is new. If a short sequence of existing entries already
produces the result, use that sequence instead.

### What every addition has in common

- **One file.** Each addition is one file in a folder that is read when the server or the geo
  service starts. Copy the template in that folder (`_template.ts` or `_template.mjs`) and
  change everything in it. A file whose name starts with `_` is not loaded.
- **Tests name the file.** `npm test` (and `npm run test:geo` for geo ops) runs the searches and
  cases the file gives, and a failure names the file and what to change.
- **A broken file stops the server from starting.** A file that does not load, exports the
  wrong thing or repeats an existing name stops the whole server, or the whole geo service, at
  start. A client then shows the server as failed, with no tools. To see the message, which
  names the file, run `node packages/mcp-server/src/server.ts` in a shell (stop it with Ctrl+C
  if it starts), or for the geo service read `docker compose logs hydromcp`.
- **Only TypeScript that Node can strip.** Node runs the server's TypeScript by removing its
  types, so a file cannot use syntax that needs compiling, such as `enum`, `namespace` or
  constructor parameter properties. `npm run typecheck` reports it.
- **Removing.** An added entry is removed by deleting its file. A built-in geo op, data source
  or tool is removed by a line in a `removed` file, as each page describes. The built-in
  analysis functions cannot be removed.
- **Stored results stay.** After an entry is removed, the results it stored and the records of
  its calls stay in their sessions. They can still be read and used by handle, and are deleted
  with their sessions, as described in [Removing old sessions and blobs](removing-old-sessions.md).

### Checking an addition from a client

1. Run `npm test` and `npm run typecheck` (and `npm run test:geo` for a geo op).
2. Start a [development server](#running-a-development-server), or for a geo op rebuild the
   image, and reconnect the client.
3. From the client, find the new entry, describe it and run it.

## Terms

| Term | Meaning |
|---|---|
| Handle | The id of a stored result, such as a series or a raster, that a tool returns in place of the data and another tool takes as input. |
| Built-in | Came with HydroMCP: an entry not added as a file in an `added` or `functions` folder. |
| Added | Added as a file, as these pages describe. |
| Removed | Taken out with a line in a `removed` file, or by deleting an added file. |
| Internal | A geo op that is not listed or callable through the tools, but that the server's own code calls: the work of a remote analysis function, a remote store read, or an op of ours that was removed. |
| Delisted | Callable but left out of list and search results. For a HydroLang function, set in `hydrolang-notes.ts`. For a geo op of ours, set in `DELISTED` in `meta.mjs`, where one of GDAL's algorithms does the same work. |
| Case | A call with a known result, given in an addition's file and run by the tests. Each kind of addition has its own form, given on its page. |
| Job | Work that outlasts a call. The call returns a job id, which `check_job` follows. |

---

**Development guide:** **Overview** · [Analysis functions](development/analysis-functions.md) · [Geo ops](development/geo-ops.md) · [Data sources](development/data-sources.md) · [Tools](development/tools.md) · [Changing what comes with HydroMCP](development/built-in.md)
