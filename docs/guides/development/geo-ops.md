[HydroMCP](../../../README.md) › [Guides](../README.md) › [Development](../development.md) › Geo ops

# Geo ops

Geo ops run in the geo service in
[`containers/geo-transform`](../../../containers/geo-transform/), a Node.js service with GDAL
for rasters and vectors, turf for vector geometry and arquero for tables. They are of two
kinds:

- **Ops of our own**, whose code is in the service, with ids of the form `raster.<name>`,
  `vector.<name>` or `table.<name>`.
- **GDAL's own algorithms**, which GDAL runs with GDAL's arguments, under ids of the form
  `gdal.<group>.<name>`.

Either kind is added with one file in
[`containers/geo-transform/src/ops/added/`](../../../containers/geo-transform/src/ops/added/)
and removed with one line in
[`containers/geo-transform/src/ops/removed.mjs`](../../../containers/geo-transform/src/ops/removed.mjs).
An added op is listed by `list_geo_ops` under its group, found by its keywords, described by
`describe_geo_op` and run by `run_geo_op`.

The rest of this page gives paths under `containers/geo-transform/` unless they start with
`packages/`. The setup, the test commands and the development server are described in the
[development guide](../development.md).

## Contents

- [Before you start](#before-you-start)
- [Adding an op of our own](#adding-an-op-of-our-own)
- [Adding one of GDAL's algorithms](#adding-one-of-gdals-algorithms)
- [Testing and checking an op](#testing-and-checking-an-op)
- [Removing an op](#removing-an-op)

## Before you start

Check that the op is new: with the containers running, search for it with `list_geo_ops`.
Without them, search `src/ops/meta.mjs` for ours, and `src/gdal/listing.mjs` and
`src/gdal/catalog.json` for GDAL's.

The server's tests read the op descriptions without the service's packages (GDAL, turf,
arquero) installed. So a file in `src/ops/added/` must not import anything at its top:

- `run` imports what it needs inside itself, with `await import(...)`.
- `group` is written as a string, such as `"Tables"`, not taken from `G` in `meta.mjs`.

## Adding an op of our own

1. Copy [`src/ops/added/_template.mjs`](../../../containers/geo-transform/src/ops/added/_template.mjs)
   to a file named for the op, such as `table.tail.mjs`, and change everything in it. The
   template returns the last rows of a table, with a comment on each field.
2. Fill in the fields:

   | Field | Purpose |
   |---|---|
   | `id` | `<kind>.<name>`, where the kind is the type of the op's input: `raster`, `vector` or `table`. |
   | `summary` | One line, matched against search terms by `list_geo_ops` and shown in its results. |
   | `consumes`, `produces`, `returns` | What the op takes and gives, shown by `describe_geo_op`. |
   | `params` | Each parameter, with its `type`, `required`, `default`, `units`, `example` and `description`. When GDAL has an argument for the same setting, use GDAL's name, such as `output-crs` or `distance`. |
   | `example` | A call that runs, shown by `describe_geo_op`. |
   | `handleB`, `handleBKind` | For a two-input op only: what the second input must be, and its kind. `run_geo_op` refuses `handleB` for an op without them. |
   | `group` | The heading the op is listed under: one of the groups in `G` in [`src/ops/meta.mjs`](../../../containers/geo-transform/src/ops/meta.mjs), such as `Tables` or `Vector layers`. |
   | `keywords` | Phrases a user would search for the op by. The comment above the groups in `meta.mjs` explains how they are matched. |
   | `searches` | Searches a user would make for the op. Each one must list it among the first five results. |
   | `cases` | Calls with known results. See [Cases](#cases). |
   | `run` | The op: an async function given `{ params, inputs }`. See [What `run` gets and returns](#what-run-gets-and-returns). |

   All the fields an op's description can have are described on `OpDescriptor` in
   [`packages/mcp-server/src/geo/ops-registry.ts`](../../../packages/mcp-server/src/geo/ops-registry.ts).
3. Test it and check it from a client, as described in
   [Testing and checking an op](#testing-and-checking-an-op).

### Cases

A case gives `params` and `input`, and `other` for a two-input op. Each input is JSON records for
a table, GeoJSON for a layer, or `{ file: "<name>" }` for a file in `test/data`. It then gives
`returns`, the output read back, or `summary`, fields the output's summary must have. Numbers
are compared within `tolerance`.

### What `run` gets and returns

`run` receives the input file as a `Buffer` in `inputs.data`, and the second input of a two-input
op in `inputs.other`. It returns `{ bytes, encoding, descriptor, summary }`:

- `bytes` is the output file.
- `descriptor` gives its kind and properties, such as a table's columns or a raster's grid.
- `summary` is a short description of the output, such as its row and column counts, and is
  stored as the result's preview. A `note` in the summary is added to the text of the reply,
  for something the caller should act on, such as an empty result.

Helpers build this object: `tableResult` in `src/ops/table.mjs` for a table, and
`jsonResult(geojson, crs, note)` in `src/ops/vector.mjs` for a vector layer. For a raster, copy
the descriptor fields from the ops in `src/ops/raster.mjs`. A raster op refuses a GRIB, NetCDF
or Zarr file without code of its own: the service wraps it as it does the other raster ops.

On bad params, throw an `Error` that says what was wrong and what to give. The server puts the
op's id before the message.

A vector layer may carry a projected CRS in its `crs` member. `src/ops/crs.mjs` reads it
(`geojsonCrs`, `parseCrs`) and transforms coordinates (`transformer`). A two-input vector op
brings the second layer into the first's CRS with `otherIn` from `src/ops/vector.mjs`, as
`vector.spatial-join` does.

## Adding one of GDAL's algorithms

1. Copy
   [`src/ops/added/_template-gdal.mjs`](../../../containers/geo-transform/src/ops/added/_template-gdal.mjs)
   to a file named for the op, such as `gdal.vector.sort.mjs`, and change everything in it.
2. Fill in the fields. The file has no code. `gdal` names the algorithm as GDAL's catalog,
   [`src/gdal/catalog.json`](../../../containers/geo-transform/src/gdal/catalog.json), does,
   and its parameters are GDAL's own, which `describe_geo_op` shows. The file gives:
   - `summary`: what it does to what, a use in hydrology, and the op of ours a caller might
     want instead, ending with a full stop. `test/gdal-ops.test.mjs` checks its length.
   - `group`, `keywords`, `example`, `pitfalls` and `searches`.
   - `units` for its output, if it has any.
   - `background: true` for an algorithm that may run longer than a call waits.
   - At least one of `cases`: an algorithm can pass every other check and still fail to run,
     and a case is what runs it in the tests. A raster algorithm whose case needs a file that
     `test/data` does not have needs that file added there.
3. Test it and check it from a client, as described in
   [Testing and checking an op](#testing-and-checking-an-op).

The algorithm must be one that GDAL has and that is not offered yet. Otherwise the service
stops at start with a message naming the file. It must also read a dataset and give one back,
which `test/gdal-catalog.test.mjs` checks. An algorithm hidden as `later` in
`src/gdal/listing.mjs` waits on something not built yet, and may not run.

## Testing and checking an op

1. `npm run test:geo` runs the service's tests in Docker. `test/added-ops.test.mjs` runs each
   added op's cases and checks its group and keywords, and both templates.
2. `npm test` checks that each of its searches lists it among the first five
   (`packages/mcp-server/test/added-geo-ops.test.ts`). Adding or removing ops can move existing
   searches a little, since the search weighs a word by how many ops have it. The search tests
   fail only when a search's op leaves the first five, and report a smaller move.
3. Rebuild the image with `docker compose up -d --build`, reconnect the client, and find,
   describe and run the op.

## Removing an op

An added op is removed by deleting its file. A built-in op, of either kind, is removed by a line
in `src/ops/removed.mjs` with its id and why:

```js
export const REMOVED = {
  "table.unpivot": "not used in our work",
  "gdal.raster.footprint": "not used in our work",
};
```

An op of ours then becomes internal: `list_geo_ops` leaves it out, and `describe_geo_op` and
`run_geo_op` answer that it is not a geo op, though the service's own code can still call it.
One of GDAL's is hidden, with `removed` as its reason in `src/gdal/listing.mjs`.

The search tests and the geo spec suite leave a removed op out, but a test that calls it through
the tools fails. Some fail with a `TypeError` on the missing reply that does not name the op, so
search the tests for its id and delete or change those tests.

---

**Development guide:** [Overview](../development.md) · [Analysis functions](analysis-functions.md) · **Geo ops** · [Data sources](data-sources.md) · [Tools](tools.md) · [Changing what comes with HydroMCP](built-in.md)
