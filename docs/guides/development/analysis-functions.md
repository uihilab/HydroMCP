[HydroMCP](../../../README.md) › [Guides](../README.md) › [Development](../development.md) › Analysis functions

# Analysis functions

An analysis function is one file in
[`packages/mcp-server/src/hydromcp/functions/`](../../../packages/mcp-server/src/hydromcp/functions/).
It is listed by `list_analysis_functions` under its group, found by its keywords, described by
`describe_analysis_function` and called through `invoke_analysis_function` as
`hydromcp:<name>`. No other file changes.

For each handle in the inputs of a call, the stored data is loaded first and passed to the
function. Its return value is the result of the call: a small result is returned in the reply,
a large one is stored and returned as a handle, and in both cases the call is recorded in the
session's history.

The setup, the test commands and the development server are described in the
[development guide](../development.md).

## Contents

- [Adding a function](#adding-a-function)
- [The fields](#the-fields)
- [Returning a result](#returning-a-result)
- [A function whose work runs in the geo service](#a-function-whose-work-runs-in-the-geo-service)
- [Removing a function](#removing-a-function)
- [The built-in functions](#the-built-in-functions)

## Adding a function

1. **Copy the template.** Copy
   [`functions/_template.ts`](../../../packages/mcp-server/src/hydromcp/functions/_template.ts) to
   a file named for your function, such as `functions/anomaly.ts`, and change everything in it.
   The template computes the anomaly of a series, each value minus its mean, with a comment on
   each field. It also shows how a result keeps the units, time step and quantity of a stored
   input.
2. **Fill in the fields**, described [below](#the-fields). The type, `OwnFunction`, is in
   [`src/hydromcp/types.ts`](../../../packages/mcp-server/src/hydromcp/types.ts), with a
   comment on each field.
3. **Run the tests.** `npm test` and `npm run typecheck`. The function's group, searches and
   cases are checked in `packages/mcp-server/test/added-functions.test.ts`. A function that
   needs more tests than its cases can have a test file of its own in `packages/mcp-server/test/`,
   with an in-memory client set up as in
   [`test/series.test.ts`](../../../packages/mcp-server/test/series.test.ts).
4. **Check it from a client**, as described in
   [Checking an addition from a client](../development.md#checking-an-addition-from-a-client).
   No rebuild is needed unless the function is `remote`.

## The fields

| Field | Purpose |
|---|---|
| `name` | The id after `hydromcp:`: a short word for the kind of function, a dot and its name, such as `series.cumulative` or `frequency.analysis`. The word is not the `group`. |
| `topic` | A broad heading kept in the function's description: `Statistics & Frequency` or `Fluxes, Process Methods & Modeling`. |
| `summary` | One sentence on what the function computes, in the words a user would search for. It is matched against search terms and shown in the results of `list_analysis_functions`. |
| `inputs` | The inputs, under three names only: `params` for settings, `args` for function arguments and `data` for the series. See [Inputs](#inputs). |
| `output` | `kind`, the type of the result, and `description`, a sentence on what it contains. Both are shown by `describe_analysis_function`. See [Returning a result](#returning-a-result). |
| `limits` | Inputs that are refused or handled poorly, such as series below a minimum length, shown by `describe_analysis_function`. |
| `example` | The inputs of a working call, shown by `describe_analysis_function`. |
| `group` | The heading the function is listed under: one of the groups at the top of [`src/gateway/keywords.ts`](../../../packages/mcp-server/src/gateway/keywords.ts), such as `Trends and time series`. Choose the one a user would look under. When two fit, choose the group of the functions it is used with. |
| `keywords` | At least three phrases a user would search for the function by. A single word is a keyword only when it names the method or its result. The comment at the top of `keywords.ts` explains how they are matched. |
| `searches` | Searches a user would make for the function. Each one must list it among the first five results. |
| `cases` | Calls with known results, worked out by hand or with another program: `{ inputs, returns }`, with numbers compared within `tolerance` (default `1e-9`). Each is run through `invoke_analysis_function`. |
| `remote` | `true` when the work runs in the geo service. See [A function whose work runs in the geo service](#a-function-whose-work-runs-in-the-geo-service). |
| `run` | The calculation. It receives the inputs and returns the result. On invalid input, throw an `Error` whose message names the input and the expected form. |

### Inputs

Set `role: "data"` on an input that can be a handle. For an object input, list each field the
function uses in `fields`, with its default value and units. `run` must read each field as
`params.<name>` (or `args.<name>`): `npm test` checks that the fields `run` reads are the ones
listed, and a field read through another name is not seen.

Input values are used in the units they arrive in, and unit conversion is left to the caller.
When a function expects particular units, state them in the input's `description`, and for an
object input in the `units` of each field in `fields`. An input itself has no `units` field.

`readSeries` in [`src/hydrolang-fixes/numerics.ts`](../../../packages/mcp-server/src/hydrolang-fixes/numerics.ts)
reads a series given as plain values, as `[times, values]`, as `[time, value]` pairs or as
`{ time, value }` records. A stored timeseries arrives as pairs, and a missing value arrives as
`null`.

## Returning a result

`run` returns `{ value }`, or `outcome(value, { meta, note, structured })`
([`src/gateway/outcome.ts`](../../../packages/mcp-server/src/gateway/outcome.ts)) for more:

- `meta` stores the result with the units and time axis of its input, as the template does with
  `deriveMeta(context.handles.data, …)`. Without it, a series is stored as a table with no
  units, which the next function cannot carry forward. Keep the input's units only when the
  result is in them: the running total of a flow in ft³/s, for example, is not in ft³/s.
- `note` adds a sentence to the reply.
- `structured` adds fields to the reply's structured content.

`output.kind` must allow what is returned. A series that may be stored, as any series longer
than the inline limit is, needs `[time, value][] | stored series`. A result stored where `kind`
does not allow it is refused.

## A function whose work runs in the geo service

A function runs inside the server, and the call waits for it. Work that takes long, or needs a
program or Python package that only the image has, runs in the geo service instead, and can go
on as a job that `check_job` follows. Such a function is two files:

1. **The work, in the geo service.** A file `model.<name>.mjs` in
   [`containers/geo-transform/src/ops/added/`](../../../containers/geo-transform/src/ops/added/),
   with `id: "model.<name>"` and `internal: true`. It is not listed, so it has no group,
   keywords or searches. It takes its series in `params`. Its `cases` are optional and need no
   `input`. A new program or Python package also needs the
   [`Dockerfile`](../../../Dockerfile).
2. **Running as a job.** With `background: true` the op can go on past the call, and its `run`
   is given `hooks`:
   - `hooks.started()` when the work begins. Without it, `check_job` shows the job as waiting for
     its turn the whole time.
   - `hooks.progress({ done, total, unit })` as it goes, which `check_job` reports.
   - `hooks.cancelled`, a promise that settles when the job is stopped. The op then stops.
3. **The function, in the server.** Its file in `src/hydromcp/functions/` sets `remote: true`.
   Its `run` starts the op with `runOrJob`
   ([`src/jobs/start.ts`](../../../packages/mcp-server/src/jobs/start.ts)), which waits for
   the op and returns the result, or hands back a job if the op outlasts the wait. The file
   registers how the finished work becomes the result with `registerFinisher`
   ([`src/jobs/finishers.ts`](../../../packages/mcp-server/src/jobs/finishers.ts)), so that
   `check_job` can finish a job. `runTrain` and the `registerFinisher` call in
   [`src/hydromcp/nn.ts`](../../../packages/mcp-server/src/hydromcp/nn.ts) show both.
4. **Test it.** Rebuild the image with `docker compose up -d --build`. The function's cases run
   in `npm test` only with `HYDRO_TEST_REMOTE=1`, with the rebuilt service running.

The built-in models (`model.noahmp`, `nn.train`, `nn.predict`, `model.noaaLstm`) work this
way, though their ops are in `containers/geo-transform/src/model/` rather than in `ops/added/`.

## Removing a function

To remove an added function, delete its file. `describe_analysis_function` and
`invoke_analysis_function` then answer `Unknown function`. Results it stored stay, as described
in [What every addition has in common](../development.md#what-every-addition-has-in-common).

The built-in functions cannot be removed.

## The built-in functions

The built-in `hydromcp:` functions are defined in
[`src/hydromcp/functions.ts`](../../../packages/mcp-server/src/hydromcp/functions.ts) and the
files it imports (`noahmp.ts`, `nn.ts`, `noaa-lstm.ts` and `series.ts`). Their keywords are in
`src/gateway/keywords.ts` and their searches in `test/analysis-queries.ts`, and the results of
some are recorded in `src/gateway/recorded-examples.json`. A change to one of them is checked
against those files, as described in
[Changing what comes with HydroMCP](built-in.md#updating-recorded-results).

---

**Development guide:** [Overview](../development.md) · **Analysis functions** · [Geo ops](geo-ops.md) · [Data sources](data-sources.md) · [Tools](tools.md) · [Changing what comes with HydroMCP](built-in.md)
