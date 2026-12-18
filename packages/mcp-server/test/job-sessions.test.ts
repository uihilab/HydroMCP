// check_job between server processes (2026-11-23). Two evaluation runs in one container are two
// server processes on one database, and the job table holds the jobs of both. A check_job list,
// its wait and the ids its refusal names cover the jobs of the sessions the process has used.
// A job named by its id is shown to either process (Claude Desktop runs two processes on the
// same jobs, and a card's own asking may reach the one that did not start the job), and is
// stopped by a process that has used the job's session.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext } from "../src/context.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import type { Completed } from "../src/jobs/finishers.ts";
import { registerJobTools } from "../src/tools/jobs.ts";

interface Process {
  ctx: ServerContext;
  client: Client;
  call: (args: Record<string, unknown>) => Promise<any>;
}

let blobRoot: string;
let a: Process;
let b: Process;
const finishers: Array<() => void> = [];

/** A server process's part in this: its context (its own session) and its check_job. */
async function startProcess(name: string): Promise<Process> {
  const ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = new McpServer({ name: "hydromcp", version: "0.0.0" }, { capabilities: { tools: {} } });
  registerJobTools(server, ctx, new Jobs());
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name, version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
  return { ctx, client, call: (args) => client.callTool({ name: "check_job", arguments: args }) as Promise<any> };
}

/** A retrieval that outlasted its wait, in `session`: a job run in `p`'s process until `finish()`. */
async function retrievalJob(p: Process, session: string, label: string): Promise<{ id: string; finish: () => Promise<void> }> {
  let done: (c: Completed) => void = () => {};
  const work = new Promise<Completed>((resolve) => (done = resolve));
  const view = await p.ctx.jobs.createHere(
    p.ctx,
    { session, fn: "retrieve_data", label, unit: "steps", total: 0, plan: null, call: { logged: {}, inputHandles: [], kind: "timeseries" }, began: Date.now() },
    work
  );
  const finish = async (): Promise<void> => {
    done({ brief: "Stored." });
    for (let i = 0; i < 100 && (await p.ctx.jobs.view(p.ctx, view.job))?.state === "running"; i++) await new Promise((r) => setTimeout(r, 20));
  };
  finishers.push(() => done({ brief: "Stored." }));
  return { id: view.job, finish };
}

const text = (r: any): string => r.content[0].text;
const listed = (r: any): string[] => (r.structuredContent?.jobs ?? []).map((j: { job: string }) => j.job);

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "job-sessions-blob-"));
  a = await startProcess("run-a");
  b = await startProcess("run-b");
});

after(async () => {
  for (const finish of finishers) finish();
  await new Promise((r) => setTimeout(r, 100));
  await a.client.close();
  await b.client.close();
  await a.ctx.close();
  await b.ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

test("a process's list holds the running jobs of its own sessions, and none of another process's", async () => {
  const mine = await retrievalJob(a, await a.ctx.session(), "run A's retrieval");
  const theirs = await retrievalJob(b, await b.ctx.session(), "run B's retrieval");

  assert.deepEqual(listed(await a.call({})), [mine.id]);
  assert.deepEqual(listed(await b.call({})), [theirs.id]);

  await mine.finish();
  await theirs.finish();
  assert.deepEqual(listed(await a.call({ status: "ended" })), [mine.id]);
  assert.deepEqual(listed(await b.call({ status: "ended" })), [theirs.id]);
});

test("a wait without a job ends when the process's own jobs have ended, another's still running", async () => {
  const theirs = await retrievalJob(b, await b.ctx.session(), "run B's long retrieval");
  const began = Date.now();
  const r = await a.call({ wait: 5 });
  assert.ok(Date.now() - began < 2000, "run A did not wait on run B's job");
  assert.match(text(r), /^No job is running\./);
  await theirs.finish();
});

test("the refusal of a job not known names the process's own running jobs alone", async () => {
  const mine = await retrievalJob(a, await a.ctx.session(), "run A's retrieval");
  const theirs = await retrievalJob(b, await b.ctx.session(), "run B's retrieval");
  const r = await a.call({ job: "job-00000000" });
  assert.ok(r.isError);
  assert.ok(text(r).includes(mine.id), text(r));
  assert.ok(!text(r).includes(theirs.id), text(r));
  await mine.finish();
  await theirs.finish();
});

test("the jobs of a session the process made later, or reached by a handle, are its own", async () => {
  // create_session: a new session, made the current one.
  const second = await a.ctx.store.createSession();
  a.ctx.setCurrent(second);
  const inSecond = await retrievalJob(a, await a.ctx.session(), "in run A's second session");
  // A session of an earlier process, carried on from one of its handles.
  const earlier = await a.ctx.store.createSession();
  const put = await a.ctx.store.put(earlier, { values: [1, 2, 3] }, { kind: "artifact", forceHandle: true });
  assert.equal(put.kind, "handle");
  const handle = put.kind === "handle" ? put.descriptor.handle : "";
  const before = await retrievalJob(b, earlier, "in the earlier session, started elsewhere");
  assert.ok(!listed(await a.call({})).includes(before.id), "not listed until the process has used the session");
  assert.equal(await a.ctx.session(undefined, [handle]), earlier);

  const now = listed(await a.call({}));
  assert.ok(now.includes(inSecond.id) && now.includes(before.id), JSON.stringify(now));
  assert.ok(!listed(await b.call({})).includes(inSecond.id));
  await inSecond.finish();
  await before.finish();
});

test("a job named by its id is shown to a process that did not start it, and that process's stop is refused", async () => {
  const theirs = await retrievalJob(b, await b.ctx.session(), "run B's retrieval");
  const seen = await a.call({ job: theirs.id });
  assert.ok(!seen.isError, text(seen));
  assert.deepEqual(listed(seen), [theirs.id]);

  const refused = await a.call({ job: theirs.id, cancel: true });
  assert.ok(refused.isError);
  assert.match(text(refused), /was started in another session/);
  assert.equal((await b.ctx.jobs.view(b.ctx, theirs.id))?.state, "running");

  const own = await b.call({ job: theirs.id, cancel: true });
  assert.ok(!own.isError, text(own));
  assert.deepEqual(listed(own), [theirs.id]);
  await theirs.finish();
});

test("a stop of a job not known is refused as any job not known is", async () => {
  const r = await a.call({ job: "job-00000000", cancel: true });
  assert.ok(r.isError);
  assert.match(text(r), /No job 'job-00000000'\./);
});
