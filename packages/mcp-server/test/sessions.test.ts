// Where a call's results go (src/context.ts): to the session of its input handles, else the
// process's current one, unless the call names one. Handles carry no session (ws://k3f9x2q).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "mcp-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "sessions-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

const call = (name: string, args: Record<string, unknown>): Promise<any> => client.callTool({ name, arguments: args }) as Promise<any>;
const resample = (data: unknown, extra: Record<string, unknown> = {}) =>
  call("invoke_analysis_function", { id: "hydromcp:series.resample", inputs: { params: { step: "P2D", how: "sum" }, data }, ...extra });
const days = (n: number): [string, number][] => Array.from({ length: n }, (_, i) => [new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10), i]);

async function storedIn(session: string): Promise<string> {
  const put = await ctx.store.put(session, days(40), { kind: "timeseries", units: "mm", standard_name: "precipitation", temporal: { start: "2024-01-01", end: "2024-02-09", step: "P1D" }, forceHandle: true });
  assert.equal(put.kind, "handle");
  return put.kind === "handle" ? put.descriptor.handle : "";
}

test("a result made from a stored artifact goes to that artifact's session, not the process's", async () => {
  // A chat's series, from a session that is not the process's current one: another chat's in
  // the same Claude Desktop process, or this chat's before the server restarted.
  const theirs = await ctx.store.createSession();
  assert.notEqual(theirs, await ctx.session());
  const handle = await storedIn(theirs);
  assert.match(handle, /^ws:\/\/[0-9a-hjkmnp-tv-z]{7}$/);
  const r = await resample(handle);
  assert.ok(!r.isError, r.content?.[0]?.text);
  const made = r.structuredContent.descriptor.handle;
  assert.equal(await ctx.store.sessionOf(made), theirs);
  // And it was logged there.
  const log = await call("get_lineage", { session: theirs });
  assert.ok(log.structuredContent.invocations.some((i: any) => i.output_handles.includes(made)));
});

test("a result made from nothing stored goes to the process's session; a session named goes first", async () => {
  // Long enough to be stored, not given inline.
  const r = await resample(days(2000));
  assert.ok(!r.isError, r.content?.[0]?.text);
  assert.equal(await ctx.store.sessionOf(r.structuredContent.descriptor.handle), await ctx.session());

  const named = await ctx.store.createSession();
  const handle = await storedIn(await ctx.session());
  const r2 = await resample(handle, { session: named });
  assert.ok(!r2.isError, r2.content?.[0]?.text);
  assert.equal(await ctx.store.sessionOf(r2.structuredContent.descriptor.handle), named);
});

test("a mistyped handle is refused in words, and is not taken for another artifact", async () => {
  const handle = await storedIn(await ctx.session());
  const last = handle.slice(-1);
  const typo = handle.slice(0, -1) + (last === "a" ? "b" : "a");
  const r = await call("describe_handle", { handle: typo });
  assert.ok(r.isError);
  assert.match(r.content[0].text, /Its last character does not fit the rest, so one was mistyped; copy the handle as a tool returned it\./);
  const old = await call("describe_handle", { handle: "ws://0f3c2a1e-0000-4000-8000-000000000000/artifact-0001" });
  assert.ok(old.isError);
  assert.match(old.content[0].text, /Malformed handle/);
});

test("a result given inline is recorded in the log, where get_lineage shows it", async () => {
  const session = await ctx.store.createSession();
  const r = await call("invoke_analysis_function", { id: "hydrolang:analyze.stats.mean", inputs: { data: [2, 4, 9] }, session });
  assert.ok(!r.isError, r.content?.[0]?.text);
  const [row] = await ctx.store.lineage(session);
  assert.equal(row.result, 5);
  const log = await call("get_lineage", { session });
  assert.match(log.content[0].text, /invoke_analysis_function \[ok\] = 5/);
});
