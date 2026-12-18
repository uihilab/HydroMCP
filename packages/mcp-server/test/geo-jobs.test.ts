// run_geo_op's ops that may run as jobs: started in the geo service's background,
// waited for, handed back as a job when they outlast the wait, followed and finished by
// check_job. Offline: a stand-in answers for the service, lists two such ops, keeps their jobs
// until a test moves them on, and writes an op's output to the blob folder as the service does.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer as httpServer, type Server } from "node:http";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { resetOpsCache } from "../src/geo/ops-registry.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;
let service: Server;
let session: string;
const before0 = process.env.GEO_CONTAINER_URL;

const OPS = [
  { id: "raster.fillSinks", summary: "Fill the sinks of a DEM.", returns: "raster handle", params: [], consumes: { kind: "raster", description: "a DEM" }, background: true },
  { id: "gdal.vector.grid.invdist", summary: "Points to a grid.", returns: "raster handle", params: [{ name: "zfield", type: "string" }], consumes: { kind: "vector", description: "points" }, background: true, source: "gdal" },
];

interface Held { state: string; progress?: unknown; done: () => unknown; cancelled: boolean; sent: any }
const held = new Map<string, Held>();
/** The latest job the stand-in holds. */
const latest = (): Held => [...held.values()].at(-1)!;
let holding = true;

/** The op's reply when done: a raster written to _geo_out, as the service writes one. */
async function output(): Promise<unknown> {
  await mkdir(join(blobRoot, "_geo_out"), { recursive: true });
  const ref = `_geo_out/out-${Date.now()}.bin`;
  await writeFile(join(blobRoot, ref), Buffer.from("II*\0stand-in raster"));
  return { descriptor: { kind: "raster", crs: "EPSG:4326", bbox: [0, 0, 1, 1], shape: [2, 2], bands: 1 }, summary: { min: 1, max: 2 }, outputRef: ref, encoding: "binary" };
}

before(async () => {
  service = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      res.setHeader("content-type", "application/json");
      const reply = (status: number, body: unknown) => {
        res.statusCode = status;
        res.end(JSON.stringify(body));
      };
      if (req.url === "/ops") return reply(200, { ops: OPS });
      const at = /^\/job\/([^/]+)(\/result|\/cancel)?$/.exec(req.url ?? "");
      if (at) {
        const job = held.get(at[1]);
        if (!job) return reply(404, { error: { message: "no job" } });
        if (at[2] === "/result") {
          if (job.state === "running") return reply(409, { error: { message: "not ended" } });
          const out: any = await job.done();
          return reply(out.error ? 400 : 200, out);
        }
        if (at[2] === "/cancel") job.cancelled = true;
        return reply(200, { job: at[1], op: job.sent.op, state: job.state, seconds: 1, ...(job.state === "running" ? { progress: job.progress ?? null } : {}) });
      }
      const sent = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!sent.background) return reply(200, await output());
      const id = `job${held.size + 1}-${Date.now()}`;
      held.set(id, { state: holding ? "running" : "done", done: output, cancelled: false, sent });
      reply(202, { job: id });
    });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  process.env.GEO_CONTAINER_URL = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
  resetOpsCache();
  blobRoot = await mkdtemp(join(tmpdir(), "geo-jobs-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "geo-jobs-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
  session = await ctx.store.createSession();
});

after(async () => {
  await client.close();
  await ctx.close();
  await new Promise((resolve) => service.close(resolve));
  await rm(blobRoot, { recursive: true, force: true });
  resetOpsCache();
  if (before0 === undefined) delete process.env.GEO_CONTAINER_URL;
  else process.env.GEO_CONTAINER_URL = before0;
});

const call = (name: string, args: Record<string, unknown>): Promise<any> => client.callTool({ name, arguments: args }) as Promise<any>;
const text = (r: any): string => r.content[0].text;
async function stored(kind: "raster" | "vector"): Promise<string> {
  const payload = kind === "raster" ? Buffer.from("II*\0a DEM") : { type: "FeatureCollection", features: [{ type: "Feature", properties: { v: 1 }, geometry: { type: "Point", coordinates: [0, 0] } }] };
  const put = await ctx.store.put(session, payload, { kind, ...(kind === "raster" ? { dtype: "image/tiff", crs: "EPSG:4326" } : { crs: "EPSG:4326" }), forceHandle: true });
  return put.kind === "handle" ? put.descriptor.handle : "";
}
const inputFiles = async (): Promise<string[]> => readdir(join(blobRoot, "_geo_in")).catch(() => []);

test("an op that may run long, not done within the wait, is handed back as a job; check_job gives its time, then stores its output once", async () => {
  holding = true;
  const dem = await stored("raster");
  const r = await call("run_geo_op", { id: "raster.fillSinks", handle: dem, wait: 0 });
  assert.ok(!r.isError, text(r));
  const job = r.structuredContent.job;
  assert.match(text(r), /raster\.fillSinks goes on past this call, as a job.*check_job with job 'job-/);
  // HydroLang's algorithm runs whole: no count of its steps.
  assert.deepEqual([job.state, job.total, job.function], ["running", 0, "raster.fillSinks"]);
  assert.equal(latest().sent.background, true);
  assert.equal((await inputFiles()).length, 1, "the input is kept for the op while it waits and runs");
  const running = await call("check_job", { job: job.job });
  assert.match(text(running), /Running, \d+ s so far\. It does not count its steps, so no time left can be given\./);

  latest().state = "done";
  const [a, b] = await Promise.all([call("check_job", { job: job.job }), call("check_job", { job: job.job })]);
  const done = [a, b].map((x) => x.structuredContent.jobs[0]).find((v) => v.result)!;
  assert.equal(done.state, "done");
  assert.match(done.result.handle, /^ws:\/\/[0-9a-z]{7}$/);
  assert.match(done.result.text, /^raster\.fillSinks → new raster artifact\. Stored as ws:\/\/[0-9a-z]{7}\.$/);
  const d = await ctx.store.getDescriptor(done.result.handle);
  assert.deepEqual([d.kind, d.method, d.derived_from], ["raster", "raster.fillSinks", [dem]]);
  const lineage = await ctx.store.lineage(session);
  assert.equal(lineage.filter((i) => i.output_handles?.includes(done.result.handle)).length, 1, "stored and logged once");
  assert.deepEqual(await inputFiles(), [], "the input is cleared when the job ends");
  assert.deepEqual(await readdir(join(blobRoot, "_geo_out")), [], "and the output file, once taken");
});

test("a GDAL op as a job counts its per cent, with the time left at its rate; a cancel ends it with nothing", async () => {
  holding = true;
  const points = await stored("vector");
  const job = (await call("run_geo_op", { id: "gdal.vector.grid.invdist", handle: points, params: { zfield: "v" }, wait: 0 })).structuredContent.job;
  assert.deepEqual([job.total, job.unit], [100, "%"]);
  const run = latest();
  run.progress = { done: 40, total: 100, unit: "%", seconds: 8 };
  const v = (await call("check_job", { job: job.job })).structuredContent.jobs[0];
  assert.deepEqual([v.done, v.secondsLeft], [40, 12]);
  await call("check_job", { job: job.job, cancel: true });
  assert.equal(run.cancelled, true);
  run.state = "cancelled";
  run.done = () => ({ descriptor: null, summary: null, error: { message: "gdal.vector.grid.invdist was stopped by the user before it finished, and gave nothing.", op: "gdal.vector.grid.invdist", kind: "refusal" } });
  const stopped = (await call("check_job", { job: job.job })).structuredContent.jobs[0];
  assert.equal(stopped.state, "cancelled");
  assert.match(stopped.error, /stopped by the user before it finished, and gave nothing/);
  assert.deepEqual(await inputFiles(), [], "its input cleared too");
});

test("an op done within the wait replies as it always has, its input cleared", async () => {
  holding = false;
  const dem = await stored("raster");
  const r = await call("run_geo_op", { id: "raster.fillSinks", handle: dem });
  assert.ok(!r.isError, text(r));
  assert.equal(r.structuredContent.job, undefined);
  assert.match(text(r), /^raster\.fillSinks → new raster artifact\./);
  assert.deepEqual(await inputFiles(), []);
});
