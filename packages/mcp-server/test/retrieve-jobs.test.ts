// retrieve_data's gridded reads as jobs: a read run in the server's own process,
// waited for, handed back as a job when it outlasts the wait, its result stored when it ends.
// Offline: a stand-in answers for the geo service's Zarr read (raster.remoteZarrPoint), as
// slowly as a test asks.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer as httpServer, type Server } from "node:http";
import { startHarness, type Harness } from "../sweep/lib/harness.ts";
import { StoredJobs } from "../src/jobs/stored.ts";

let h: Harness;
let service: Server;
/** How long the stand-in takes to answer a read, and the last read it was sent. */
let delayMs = 0;
let lastRead: any;
const before0 = process.env.GEO_CONTAINER_URL;

const HOUR = 3_600_000;
/** A point read's reply: an hourly value from start to end, each the hour's number. */
function pointReply(params: any) {
  const from = Date.parse(params.start);
  const n = (Date.parse(params.end) - from) / HOUR + 1;
  const times = Array.from({ length: n }, (_, i) => new Date(from + i * HOUR).toISOString().replace(".000Z", "Z"));
  return {
    descriptor: null,
    summary: {
      variables: params.variables.map((name: string) => ({ name, units: "kg/m^2", long_name: name })),
      times,
      step: "PT1H",
      points: [{ requested: params.points[0], lat: params.points[0].lat, lon: params.points[0].lon, values: Object.fromEntries(params.variables.map((v: string) => [v, times.map((_, i) => i)])) }],
      chunks: 1,
    },
  };
}

before(async () => {
  service = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const sent = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      lastRead = sent.params;
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(sent.op === "raster.remoteZarrPoint" ? pointReply(sent.params) : { error: { message: `stand-in has no ${sent.op}` } }));
      }, delayMs);
    });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  process.env.GEO_CONTAINER_URL = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
  h = await startHarness();
});

after(async () => {
  // The stand-in closes even when the harness never started: left listening, it kept this
  // file's process, and with it the whole `npm test` run, waiting forever (2026-11-11).
  try {
    await h?.close();
  } finally {
    await new Promise((resolve) => service.close(resolve));
    if (before0 === undefined) delete process.env.GEO_CONTAINER_URL;
    else process.env.GEO_CONTAINER_URL = before0;
  }
});

const call = (name: string, args: Record<string, unknown>): Promise<any> => h.client.callTool({ name, arguments: args }) as Promise<any>;
const text = (r: any): string => r.content[0].text;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const READ = { dataset: "aorc-v1.1", variables: "APCP_surface", latitude: 41.66, longitude: -91.54, startDate: "2020-01-01T00:00:00Z", endDate: "2020-01-01T05:00:00Z" };
const retrieve = (wait?: number) => call("retrieve_data", { source: "aorc", datatype: "point-data", params: READ, ...(wait !== undefined ? { wait } : {}) });

test("a gridded read not done within the wait goes on as a job in the server's process; it ends with its series stored, and cannot be stopped partway", async () => {
  delayMs = 1500;
  const r = await retrieve(0.2);
  assert.ok(!r.isError, text(r));
  const job = r.structuredContent.job;
  assert.match(text(r), /^aorc point-data goes on past this call, as a job: the read is still under way\..*check_job with job 'job-/);
  assert.deepEqual([job.state, job.total, job.function, job.label, job.stoppable], ["running", 0, "retrieve_data", "AORC point data: APCP_surface at 41.66, -91.54, 2020-01-01", false]);
  const asked = await call("check_job", { job: job.job, cancel: true });
  assert.equal(asked.structuredContent.jobs[0].state, "running", "a cancel does not stop it");
  assert.match(text(asked), /It cannot be stopped partway: it ends on its own\./);
  await sleep(1800);
  const done = await call("check_job", { job: job.job });
  const v = done.structuredContent.jobs[0];
  assert.equal(v.state, "done");
  assert.match(v.result.handle, /^ws:\/\/[0-9a-z]{7}$/);
  assert.match(v.result.text, /^Retrieved 6 point-data points from aorc .* Stored as ws:\/\//);
  const d = await h.ctx.store.getDescriptor(v.result.handle);
  assert.deepEqual([d.kind, d.units], ["timeseries", "mm"]);
});

test("a gridded read done within the wait replies as it always has", async () => {
  delayMs = 0;
  const r = await retrieve();
  assert.ok(!r.isError, text(r));
  assert.equal(r.structuredContent.job, undefined);
  assert.match(text(r), /^Retrieved 6 point-data points from aorc/);
  // A read that may run as a job has no chunk cap: the time it bounded is a job's to take.
  assert.equal(lastRead.unbounded, true);
});

test("a job run in another server process is running while that process says it has it, and lost when it has stopped saying so", async () => {
  delayMs = 1500;
  const job = (await retrieve(0)).structuredContent.job.job;
  // Another process's view of the same jobs (Claude Desktop runs two): it does not have the run,
  // and the process that does said so just now.
  const other = new StoredJobs(h.ctx.store.pool);
  assert.equal((await other.view(h.ctx, job))!.state, "running");
  // That process last said so a minute ago: it has ended.
  await h.ctx.store.pool.query("UPDATE job SET beat = now() - interval '1 minute' WHERE id = $1", [job]);
  const v = await other.view(h.ctx, job);
  assert.equal(v!.state, "lost");
  assert.match(v!.error!, /ran it in its own process, which ended before it finished \(the server was restarted\)\. Run it again\./);
  await sleep(1700);
});
