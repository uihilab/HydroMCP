[HydroMCP](../../../README.md) › [Guides](../README.md) › [Development](../development.md) › Tools

# Tools

New tools are reserved for work that differs in kind from the existing tools. The definition of
every tool is loaded into the model's context at the start of each conversation, so each added
tool has a cost in every session. Check first whether the work fits an
[analysis function](analysis-functions.md), a [geo op](geo-ops.md) or a
[data source](data-sources.md).

A tool is one file in
[`packages/mcp-server/src/tools/added/`](../../../packages/mcp-server/src/tools/added/), plus a
row in the [README's tool table](../../../README.md#3-tools). Each file exports one `AddedTool`,
defined in [`src/tools/added.ts`](../../../packages/mcp-server/src/tools/added.ts), and its
tool is registered after the built-in ones. Paths on this page are under
`packages/mcp-server/`. The setup, the test commands and the development server are described
in the [development guide](../development.md).

## Adding a tool

1. **Copy the template.** Copy
   [`src/tools/added/_template.ts`](../../../packages/mcp-server/src/tools/added/_template.ts)
   to a file named for the tool, such as `list-quantities.ts`, and change everything in it. The
   template lists the quantities the server knows, with their units.
2. **Register the tool.** `name` is the tool's name. `register(server, ctx, deps)` calls
   `server.registerTool` with that name, a title, a description, an input schema written with
   `zod`, and the function that answers a call. It is given:
   - `ctx`: the session, the store of results and the catalog
     ([`src/context.ts`](../../../packages/mcp-server/src/context.ts)). The catalog's queries,
     such as `ctx.catalog.overview()`, are in `src/catalog/catalog.ts`.
   - `deps.registry`: the analysis functions. `await deps.registry.list()` gives all of them,
     including those left out of `list_analysis_functions` (`delisted`), which
     `src/tools/gateway.ts` filters out.
3. **Reply.** Reply with `textReply(text, structured)` from `src/lib/tool-io.ts`, which puts the
   result both in the text and in `structuredContent`: some clients show the text and others the
   structured content. Refuse a call with `errorReply(message)`, saying what to give instead.
4. **Give cases.** `cases` are calls to check the tool with: `arguments`, and then the `text` the
   reply must contain, the `structured` fields it must have, or `error: true` for a call that
   must be refused.
5. **Measure its size.** Keep the definition small, and measure its size beside every other
   tool's with `node packages/mcp-server/scripts/tool-tokens.ts`. The script starts the server,
   so it needs `DATABASE_URL` in the shell. With `ANTHROPIC_API_KEY` set, it also gives the
   exact token count.
6. **Add it to the README.** Add the tool to the [README's tool table](../../../README.md#3-tools),
   in the group it belongs to, or in a row of its own when none fits.
7. **Test it.** `npm test` checks that the tool is offered with a description, runs its cases,
   and checks that the README names it (`test/added-tools.test.ts`). Then check it from a
   client, as described in
   [Checking an addition from a client](../development.md#checking-an-addition-from-a-client).

## Removing a tool

An added tool is removed by deleting its file. A built-in tool is removed by a line in
[`src/tools/removed.ts`](../../../packages/mcp-server/src/tools/removed.ts), with its name and
why, such as `geocode: "not used in our work"`. The tool is then left out of `tools/list`, and a
call to it is refused as an unknown tool.

Then:

- Take its row out of the README's tool table.
- The server's instructions (`INSTRUCTIONS` in `src/server.ts`), other tools' descriptions and
  scripts such as `scripts/smoke-client.ts` may still name it. Change them if that matters.
- Every test that calls the tool fails, including tests written for something else that use it
  on the way. Some fail with a `TypeError` on the missing reply that does not name the tool, so
  search the tests for its name and delete or change those tests.

---

**Development guide:** [Overview](../development.md) · [Analysis functions](analysis-functions.md) · [Geo ops](geo-ops.md) · [Data sources](data-sources.md) · **Tools** · [Changing what comes with HydroMCP](built-in.md)
