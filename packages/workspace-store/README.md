[HydroMCP](../../README.md) › Workspace store

# @hydromcp/workspace-store

Stores artifacts and the provenance log for HydroMCP. A large result is written to disk and
returned as a handle with a summary. A small one is returned inline. Metadata and the log of
tool calls are in PostgreSQL.

## Requirements

- Node 24. TypeScript runs directly, with no build step.
- PostgreSQL. `DATABASE_URL` defaults to
  `postgres://postgres:postgres@localhost:5432/hydromcp`.

## Commands

| Command | Does |
|---|---|
| `npm run migrate` | Applies `src/schema.sql`. Safe to repeat |
| `npm test` | Unit and integration tests, against the `hydromcp_test` database, which it creates |
| `npm run typecheck` | `tsc --noEmit` |

## Usage

```ts
import { WorkspaceStore } from "@hydromcp/workspace-store";

const store = new WorkspaceStore({ blobRoot: "./_blobs" });
await store.init();                                   // applies the schema

const session = await store.createSession();

// A timeseries must say what it measures, its units and its time axis.
const series = [["2020-01-01", 12.1], ["2020-01-02", 12.3] /* ... */];
const res = await store.put(session, series, {
  kind: "timeseries",
  standard_name: "discharge",
  units: "m3/s",
  temporal: { start: "2020-01-01", end: "2020-12-31", step: "P1D" },
});

// Small payloads come back inline, large ones as a handle.
if (res.kind === "handle") {
  const descriptor = await store.getDescriptor(res.descriptor.handle);
  const payload = await store.get(res.descriptor.handle);
}

await store.logInvocation(session, { tool: "retrieve_data", status: "ok" });
const lineage = await store.lineage(session);
await store.close();
```

Inline and preview limits are set by `HYDRO_INLINE_MAX_BYTES` (2048),
`HYDRO_INLINE_MAX_ELEMENTS` (200), `HYDRO_PREVIEW_MAX_ELEMENTS` (2) and
`HYDRO_PREVIEW_MAX_BYTES` (1024).

## See also

- [The MCP server](../mcp-server/README.md), which reads and writes every result through this package
- [Removing old sessions and blobs](../../docs/guides/removing-old-sessions.md)
- [The development guide](../../docs/guides/development.md), for setting up and running the tests
