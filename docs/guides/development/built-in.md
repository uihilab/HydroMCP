[HydroMCP](../../../README.md) › [Guides](../README.md) › [Development](../development.md) › Changing what comes with HydroMCP

# Changing what comes with HydroMCP

An addition made as described in the other pages needs no change to the files on this page.
This page is for changes to what comes with HydroMCP: its built-in analysis functions, data
sources and searches, its HydroLang functions, and the counts written in the documentation.
Paths on this page are under `packages/mcp-server/`.

## Contents

- [Updating recorded results](#updating-recorded-results)
- [Counts in the documentation](#counts-in-the-documentation)
- [Replacing a faulty HydroLang function](#replacing-a-faulty-hydrolang-function)

## Updating recorded results

Some tests compare results with ones recorded in the repository. A change to a built-in entry
makes them fail until the recording is updated. Run `npm test` first and read each failure.
Update a recording only for a change you meant to make, and check the change it makes to the
recorded file in its diff before committing it.

| After changing | Update |
|---|---|
| A HydroLang function's listing, so that it is now listed | Its example, recorded in `src/gateway/recorded-examples.json`, with `RECORD_EXAMPLES=1 npm test`. The counts of HydroLang functions in `test/gateway.test.ts`. |
| The searches in `test/analysis-queries.ts` | Their results, recorded in `sweep/baseline-analysis-search.json`, with `ANALYSIS_SEARCH_UPDATE=1 npm test`. A search is checked against this file only once it is recorded. |
| The searches in `test/geo-queries.ts` | Their results, recorded in `sweep/baseline-geo-search.json` and `sweep/baseline-geo-search-words.json`, with `GEO_SEARCH_UPDATE=1 npm test`. |
| A built-in source, whose checks are in `sweep/specs/` | Its live results, recorded in `sweep/baseline.json`, with `SWEEP_UPDATE=1 SWEEP_SOURCES=<source> npm run sweep`, which leaves the other sources' results as they are. |
| The catalog's search results checked by `test/datasource-catalog.test.ts` | With `CATALOG_UPDATE=1 npm test`. |

In PowerShell, set the variable before the command, and remove it afterwards:

```powershell
$env:RECORD_EXAMPLES = "1"; npm test
Remove-Item Env:RECORD_EXAMPLES
```

## Counts in the documentation

The numbers of tools, data sources, geo ops and analysis functions are written in the
[README](../../../README.md): its opening paragraph, sections 1.1, 1.2 and 3.1, section 4, and
[`docs/list-describe-execute.svg`](../../list-describe-execute.svg). They are brought up to date
for a release, not with each addition. The live lists are `list_analysis_functions`,
`list_geo_ops`, `find_datasource` and `tools/list` in a client, and `GET /ops` on the geo service.

## Replacing a faulty HydroLang function

`packages/hydrolang-core` is a pinned copy of HydroLang. It stays identical to the upstream
version so that later updates from HydroLang apply cleanly. When one of its functions fails or
computes a wrong result, write a replacement in
[`src/hydrolang-fixes/`](../../../packages/mcp-server/src/hydrolang-fixes/). Calls through the
gateway then reach the replacement in place of HydroLang's method. Code run through
`run_hydrolang_code` calls HydroLang directly, so the original is still used there.

A replacement is used only for a function that the gateway can already call. Whether it can is
decided from the signature of HydroLang's own method, which must take one
`{ params, args, data }` argument. A function that fails this check is shown by
`describe_analysis_function` as `not invokable`, with the reason, and is refused before any
replacement is looked up. Making such a function callable also requires a change to that check,
in [`src/gateway/hydrolang-index.ts`](../../../packages/mcp-server/src/gateway/hydrolang-index.ts).

1. Add a method with the same name to `STATS_FIXES` in `stats.ts` for a function in
   `analyze.stats`, or to `HYDRO_FIXES` in `hydro.ts` for a function in `analyze.hydro`. The
   method takes the same `{ params, args, data }` argument as the original. Begin it with a
   comment that explains the fault in the original. `readSeries` in `numerics.ts` reads a
   series in every form the other replacements accept, and the same file has shared numerical
   routines such as `ols` and `convolve`.
2. If the replacement changes the accepted inputs or the result, update the function's
   description and limits in
   [`src/gateway/hydrolang-notes.ts`](../../../packages/mcp-server/src/gateway/hydrolang-notes.ts).
   If the function has no entry there yet, add one, starting from the entry of a similar
   function. The fields are described on the `FnNotes` interface, and the comment at the top
   of the file explains how `upstream` records the fault.
3. Add a test to
   [`test/reference/gateway-fixes.test.ts`](../../../packages/mcp-server/test/reference/gateway-fixes.test.ts),
   where the other replacements are tested, that calls the function through
   `invoke_analysis_function` and checks the result against a known answer.
4. If the function was not listed before and now is, give it a group and keywords in
   `src/gateway/keywords.ts`, and update the recordings in
   [Updating recorded results](#updating-recorded-results).
5. Check it from a client: `describe_analysis_function` says that it is computed by this
   server's own code.

---

**Development guide:** [Overview](../development.md) · [Analysis functions](analysis-functions.md) · [Geo ops](geo-ops.md) · [Data sources](data-sources.md) · [Tools](tools.md) · **Changing what comes with HydroMCP**
