[HydroMCP](../../../README.md) › [Guides](../README.md) › [Development](../development.md) › Data sources

# Data sources

A data source is a definition of a provider's web API, one file in
[`packages/mcp-server/src/sources/defs/`](../../../packages/mcp-server/src/sources/defs/). It
is found by `find_datasource`, described by `describe_datasource` and fetched by
`retrieve_data`. Its live checks are kept in the same file and run by `npm test` and the live
sweep. The only other files that may change are `.env.example`, for a source that needs a key,
and `sweep/baseline.json`, if you record its live check.

All definitions are read by one retrieval engine,
[`src/sources/engine.ts`](../../../packages/mcp-server/src/sources/engine.ts), which also makes
the requests. Paths on this page are under `packages/mcp-server/`. The setup, the test commands
and the development server are described in the [development guide](../development.md).

## Contents

- [Adding a source](#adding-a-source)
- [The main fields](#the-main-fields)
- [How a reply is stored](#how-a-reply-is-stored)
- [Live checks](#live-checks)
- [Removing a source](#removing-a-source)
- [The built-in sources](#the-built-in-sources)

## Adding a source

1. **Copy the template.** Copy
   [`src/sources/defs/_template.ts`](../../../packages/mcp-server/src/sources/defs/_template.ts)
   to a file named for the source, such as `defs/eccc.ts`, and change everything in it. The
   template is Environment and Climate Change Canada's hydrometric data, from its keyless OGC
   API, with a comment on each part.
2. **Fill in the fields**, described [below](#the-main-fields). The types, with a comment on
   each field, are in [`src/sources/types.ts`](../../../packages/mcp-server/src/sources/types.ts).
   Base the URLs and parameter names on the provider's documentation, and link that
   documentation in `doc_url`. For an OGC API service, its `/openapi` document and each
   collection's `/queryables` list the parameters it accepts.
3. **Add a key, if the source needs one.** Set `auth` in the definition, with the way the key is
   sent and the hosts it may be sent to. The key is read from the environment variable
   `HYDRO_KEY_<SOURCE>`, the source id in capitals with any other character made `_`. Add that
   variable to [`.env.example`](../../../.env.example), with a link to the page where users
   register for a key.
4. **Give its live checks** in the `sweep` field, and run them, as described in
   [Live checks](#live-checks).
5. **Check it from a client.** Load the catalog from the working copy with
   `npm run seed-catalog -w @hydromcp/mcp-server` and use a development server, as described in
   [Running a development server](../development.md#running-a-development-server).

## The main fields

- `variables` and `regions` hold the terms searched by `find_datasource`. List the source's main
  variables first, because a match earlier in the list ranks the source higher. List only the
  regions the source covers: a broad one such as `Europe` on a national source ranks it for
  every country in that region, above sources that cover the country asked for. A state or
  province given in a search counts as its country only when it is listed in `PARENTS` in
  [`src/catalog/match.ts`](../../../packages/mcp-server/src/catalog/match.ts).
- Each entry in `datatypes` is one kind of request. Its `url` is a template, and each `{name}`
  slot is filled from the parameter of that name. The other parameters go in the query string,
  or in a header or the request body when the parameter's `in` field says so.
- `params` describes each parameter with fields such as `required`, `example`, `allowed` and
  `note`. An `encode` function converts the user's value to the form the API expects, as a
  `pad2` function turns `1` into `01`.
- `period` is the span of the record. `retrieve_data` refuses a request for dates outside it
  before sending it, and `period.maxSpan` (an ISO-8601 duration, such as `P31D`) is the most
  one request may cover. These checks find the request's dates by the parameters' names, which
  `ROLES` in [`src/lib/period.ts`](../../../packages/mcp-server/src/lib/period.ts) lists. A
  parameter with another name says what it is with `time: "start"`, `"end"` or `"instant"`.
- `response` describes how to read the reply when the format alone is ambiguous. Its fields are
  described on `ResponseDef` in `types.ts`.
- `native` points to a hand-written retriever, for formats that need custom reading, such as
  byte ranges of a GRIB file or a Zarr store.
- `sweep` holds the source's live checks.

## How a reply is stored

`retrieve_data` stores a reply as a timeseries, which the analysis functions take, when it can be
read as one series of dated values. That is, for example, an array of records with a date or
time column and one value column: named `value`, ending in `val`, naming a discharge or flow,
or else the only numeric column. A number given as text, such as `"1.166"`, does not count as
numeric.

A GeoJSON reply is stored as a vector layer, and other JSON as a table, even when it holds one
station's daily values. When an API returns a series in another shape, or numbers as text, use
`response.parse` to turn the reply into such records, as the template does. The rules are in
[`src/retrievers/normalize.ts`](../../../packages/mcp-server/src/retrievers/normalize.ts). A
series stored this way has no units recorded with it.

## Live checks

The `sweep` field of the definition holds:

- `find`: searches that `find_datasource` must rank the source in the first five for, such as
  `{ variable: "discharge", region: "Canada" }`.
- `datatypes`: for each datatype, a `baseline` request that must return data, which
  `describe_datasource` also shows as the datatype's example call, and `reject`, requests that
  must be refused, such as one for an invalid date. Each is added to the baseline request.
  `timeoutMs` gives a slow datatype longer.
- `hosts`: fewer requests at once, or a longer gap between them, for a provider whose terms ask
  for it.

The checks are built into a spec for the live sweep, with each datatype's parameters taken from
the definition (`sweep/specs/from-definitions.ts`), so the two cannot drift apart.

**Offline, in `npm test`:**

- `test/added-sources.test.ts` fails when the `sweep` field names a datatype or parameter the
  definition does not have, and says which.
- `test/datasource-catalog.test.ts` checks that `describe_datasource` gives the definition's
  parameters and that `find_datasource` ranks the source for each search.

**Live, with real requests:**

```bash
SWEEP_SOURCES=eccc npm run sweep
```

The baseline request and the requests it must refuse must pass. The sweep also tries each
parameter's example and allowed values added to the baseline request, and reports a failure
among those without failing. A value that only some stations have, such as a tidal datum,
fails at a baseline station that lacks it, and that is reported too.

The sweep stops with a message, and runs nothing, when `SWEEP_SOURCES` names a source it has no
checks for: a misspelt id, or a source that was removed.

**Recording a pass.** `describe_datasource` marks the example call as not yet checked live until
a passing sweep is recorded:

```bash
SWEEP_UPDATE=1 SWEEP_SOURCES=eccc npm run sweep
```

This writes `sweep/baseline.json`, leaving the other sources' results as they are. The mark is
read when the catalog is built, so load the catalog again, or restart the container, before it
shows.

## Removing a source

An added source is removed by deleting its file. A built-in source is removed by a line in
[`src/sources/removed.ts`](../../../packages/mcp-server/src/sources/removed.ts), with its id and
why, such as `fmi: "not used in our work"`. Do not delete a built-in source's file: its checks in
`sweep/specs/` still name it.

After that, the source leaves the catalog: `find_datasource` no longer finds it, and
`describe_datasource` and `retrieve_data` answer that it is not cataloged. The sweep, the catalog
test and the discovery tests leave it out. A test written for that source by name fails, and the
failure names it. Load the catalog again for a development server to see the change.

## The built-in sources

The built-in sources have their checks in
[`sweep/specs/`](../../../packages/mcp-server/sweep/specs/) rather than in their definitions,
in files grouped by region or by topic, and are held to their recorded results. A change to
one of them is recorded as described in
[Changing what comes with HydroMCP](built-in.md#updating-recorded-results).

---

**Development guide:** [Overview](../development.md) · [Analysis functions](analysis-functions.md) · [Geo ops](geo-ops.md) · **Data sources** · [Tools](tools.md) · [Changing what comes with HydroMCP](built-in.md)
