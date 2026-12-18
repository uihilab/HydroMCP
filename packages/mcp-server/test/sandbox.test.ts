// Milestone 5 exit criterion: a five-step pipeline runs in one run_hydrolang_code call.
// Plus the enforced limits (network allowlist, timeout) and verifier routing.
// Offline where possible (in-memory MCP client + Postgres); the allowlist test needs
// no real network (it asserts the block).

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
  blobRoot = await mkdtemp(join(tmpdir(), "sbx-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "sbx-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

const struct = (r: any) => r.structuredContent ?? {};

test("EXIT CRITERION: five-step pipeline in one call", async () => {
  const session = await ctx.store.createSession();
  ctx.setCurrent(session);
  const series = Array.from({ length: 30 }, (_, i) => 400 + i * 8 + (i % 3) * 20);
  const put = await ctx.store.put(session, series, {
    kind: "timeseries",
    units: "ft3/s",
    standard_name: "discharge",
    temporal: { start: "1990-01-01", end: "2019-01-01", step: "P1Y" },
    forceHandle: true,
  });
  const handle = put.kind === "handle" ? put.descriptor.handle : "";

  const source = `
    const stats = hydro.analyze.stats;                       // (1) HydroLang in scope
    const filled = stats.forwardFill({ data: inputs.flow }).data.map(v => v==null?NaN:v); // (2) clean
    const finite = filled.filter(Number.isFinite);           // (3) filter
    const mean = stats.mean({ data: finite });               // (4a) moments
    const sd = stats.stddev({ data: finite });
    const beta = sd*Math.sqrt(6)/Math.PI, mu = mean - 0.5772156649*beta;
    const q100 = mu - beta*Math.log(-Math.log(1 - 1/100));   // (5) Gumbel 100-yr quantile
    return { n: finite.length, q100: +q100.toFixed(2) };
  `;
  const r = await client.callTool({
    name: "run_hydrolang_code",
    arguments: { source, inputHandles: { flow: handle }, expectUnits: "ft3/s", session },
  });
  const s = struct(r);
  assert.equal(s.verified, true);
  const val = s.kind === "inline" ? s.value : await ctx.store.get(s.descriptor.handle);
  assert.equal(val.n, 30);
  assert.ok(val.q100 > 0);
});

test("input handles are materialized on `inputs`", async () => {
  const session = await ctx.store.createSession();
  ctx.setCurrent(session);
  const put = await ctx.store.put(session, [1, 2, 3, 4], { kind: "table", forceHandle: true });
  const handle = put.kind === "handle" ? put.descriptor.handle : "";
  const r = await client.callTool({
    name: "run_hydrolang_code",
    arguments: { source: "return inputs.x.reduce((a,b)=>a+b,0);", inputHandles: { x: handle }, session },
  });
  const s = struct(r);
  const val = s.kind === "inline" ? s.value : await ctx.store.get(s.descriptor.handle);
  assert.equal(val, 10);
});

test("verifier routing: negative discharge fails the check (structured, not thrown)", async () => {
  const r: any = await client.callTool({
    name: "run_hydrolang_code",
    arguments: { source: "return [10, -5, 20];", expectUnits: "ft3/s" },
  });
  assert.notEqual(r.isError, true); // returns as a structured observation
  const s = struct(r);
  assert.equal(s.verified, false);
  assert.ok(s.verifier.checks.some((c: any) => c.name === "non-negative-discharge" && !c.ok));
});

test("network allowlist blocks off-list hosts", async () => {
  const r: any = await client.callTool({
    name: "run_hydrolang_code",
    arguments: { source: "return await fetch('https://example.com');", timeoutMs: 8000 },
  });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /not in allowlist/);
});

test("the snippet's process has none of the server's keys or its database address", async () => {
  // Until 2026-10-29 it had the server's whole environment. Names only come back.
  const set = { HYDRO_KEY_SBXTEST: "sandbox-test-key-0123456789", DATABASE_URL: process.env.DATABASE_URL };
  process.env.HYDRO_KEY_SBXTEST = set.HYDRO_KEY_SBXTEST;
  process.env.DATABASE_URL ??= "postgres://sandbox-test@localhost:5432/none";
  try {
    const r: any = await client.callTool({
      name: "run_hydrolang_code",
      arguments: { source: "const { env } = (await import('node:process')).default; return Object.keys(env);" },
    });
    assert.notEqual(r.isError, true);
    const names: string[] = struct(r).value;
    assert.ok(names.length > 0, "the process still has what Node needs");
    assert.deepEqual(names.filter((k) => /^HYDRO_|^DATABASE_URL$|^PG/i.test(k)), []);
  } finally {
    delete process.env.HYDRO_KEY_SBXTEST;
    if (set.DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  }
});

test("the snippet reads no file but the code, reaches no host but the allowlist's, and starts no process", async () => {
  // Until 2026-10-29 it read every session's blobs and reached the database.
  const run = async (source: string) => {
    const r: any = await client.callTool({ name: "run_hydrolang_code", arguments: { source, timeoutMs: 20000 } });
    return r.isError ? r.content[0].text : String(struct(r).value);
  };
  const db = new URL(process.env.DATABASE_URL ?? "postgres://x@localhost:5432/x");
  const tryIt = (body: string) => `try { ${body} } catch (e) { return 'refused: ' + e.message; }`;
  assert.match(await run(tryIt(`return (await import('node:fs')).readdirSync(${JSON.stringify(blobRoot)}).length;`)), /refused: .*--allow-fs-read/);
  assert.match(await run(tryIt(`(await import('node:fs')).writeFileSync(${JSON.stringify(join(blobRoot, "x"))}, 'x'); return 'wrote';`)), /refused: .*--allow-fs-write/);
  assert.match(await run(tryIt(`(await import('node:net')).connect(${Number(db.port) || 5432}, ${JSON.stringify(db.hostname)}); return 'connecting';`)), /refused: .*not in allowlist/);
  assert.match(await run(`const pg = (await import('pg')).default; ${tryIt(`await new pg.Client({ connectionString: ${JSON.stringify(db.href)} }).connect(); return 'connected';`)}`), /refused: .*not in allowlist/);
  assert.match(await run(tryIt("(await import('node:https')).get('https://example.com'); return 'requested';")), /refused: .*not in allowlist/);
  assert.match(await run(tryIt("(await import('node:child_process')).execSync('echo hi'); return 'ran';")), /refused: .*--allow-child-process/);
  // The guard can't be put back.
  assert.match(await run(tryIt("Object.defineProperty((await import('node:net')).default.Socket.prototype, 'connect', { value: () => 1 }); return 'replaced';")), /refused: Cannot redefine/);
});

test("wall-clock timeout terminates a runaway snippet", async () => {
  const r: any = await client.callTool({
    name: "run_hydrolang_code",
    arguments: { source: "while(true){}", timeoutMs: 800 },
  });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /timed out/);
});

test("a snippet that runs out of memory fails alone: the server answers the next call", async () => {
  // One allocation past the cap (Object.keys of 9 M bytes, as a model did on a raster's
  // handle) took the whole MCP server down when the sandbox was a worker thread.
  const r: any = await client.callTool({
    name: "run_hydrolang_code",
    arguments: { source: "return Object.keys(new Uint8Array(9000000)).length;", memoryMb: 64, timeoutMs: 30000 },
  });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /ran out of memory \(its limit is 64 MB/);
  const next: any = await client.callTool({ name: "run_hydrolang_code", arguments: { source: "return 1 + 1;" } });
  assert.notEqual(next.isError, true);
  assert.equal(struct(next).value, 2);
});

test("a raster's bytes arrive as bytes", async () => {
  const session = await ctx.store.createSession();
  ctx.setCurrent(session);
  const put = await ctx.store.put(session, Buffer.from([73, 73, 42, 0, 1, 2]), { kind: "raster", dtype: "image/tiff", forceHandle: true });
  const handle = put.kind === "handle" ? put.descriptor.handle : "";
  const r: any = await client.callTool({
    name: "run_hydrolang_code",
    arguments: { source: "const b = inputs.dem; return { bytes: b.length, first: b[0], typed: ArrayBuffer.isView(b) };", inputHandles: { dem: handle }, session },
  });
  assert.deepEqual(struct(r).value, { bytes: 6, first: 73, typed: true });
});

test("outputKind vector stores the GeoJSON returned as a layer, by handle; anything else is refused", async () => {
  const source = "return { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { site: 'A' }, geometry: { type: 'Point', coordinates: [-91.5, 41.6] } }] };";
  const r: any = await client.callTool({ name: "run_hydrolang_code", arguments: { source, outputKind: "vector" } });
  const d = struct(r).descriptor;
  assert.equal(d.kind, "vector");
  assert.equal(d.dtype, "application/geo+json");
  assert.deepEqual(d.preview.properties, ["site"]);
  const bad: any = await client.callTool({ name: "run_hydrolang_code", arguments: { source: "return [1, 2];", outputKind: "vector" } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /outputKind 'vector' needs the snippet to return GeoJSON/);
});

test("undefined return is an actionable error", async () => {
  const r: any = await client.callTool({
    name: "run_hydrolang_code",
    arguments: { source: "const x = 1;" },
  });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /return/);
});

test("the handles given as inputs are read as inputHandles; an argument it does not have is refused, naming the one meant", async () => {
  const session = await ctx.store.createSession();
  const put = await ctx.store.put(session, Array.from({ length: 300 }, (_, i) => i), { kind: "table", forceHandle: true });
  const handle = put.kind === "handle" ? put.descriptor.handle : "";
  // invoke_analysis_function names its handles inputs, and so might a caller here.
  const r: any = await client.callTool({ name: "run_hydrolang_code", arguments: { source: "return inputs.x.length;", inputs: { x: handle } } });
  assert.notEqual(r.isError, true, r.content?.[0]?.text);
  assert.equal(struct(r).value, 300);
  // The result goes to the input's session, as every tool's does.
  const log = await ctx.store.lineage(session);
  assert.equal(log.at(-1)?.tool, "run_hydrolang_code");
  const bad: any = await client.callTool({ name: "run_hydrolang_code", arguments: { source: "return 1;", timeout: 5000 } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /run_hydrolang_code has no argument "timeout"\. Did you mean "timeoutMs"\?/);
});

test("the log keeps the code run and a result given inline, so either can be had again", async () => {
  const session = await ctx.store.createSession();
  const source = "return { mean: 2.5, n: 4 };";
  const r: any = await client.callTool({ name: "run_hydrolang_code", arguments: { source, session } });
  assert.notEqual(r.isError, true, r.content?.[0]?.text);
  const [row] = await ctx.store.lineage(session);
  assert.equal((row.params as any).source, source);
  assert.deepEqual(row.result, { mean: 2.5, n: 4 });
  const lineage: any = await client.callTool({ name: "get_lineage", arguments: { session } });
  // Postgres keeps an object's keys in an order of its own (jsonb).
  assert.match(lineage.content[0].text, /run_hydrolang_code \[ok\] = \{"n":4,"mean":2\.5\}/);
});
