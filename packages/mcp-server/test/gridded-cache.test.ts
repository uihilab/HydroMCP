// The gridded download cache (gridded/cache.ts), against a local HTTP server. No network.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let server: Server;
let base: string;
let hits = 0;
let root: string;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "gridded-cache-"));
  process.env.HYDRO_BLOB_ROOT = root;
  server = createServer((req, res) => {
    hits++;
    const body = Buffer.from(req.url === "/quota" ? "You have tried to download the file more than twice" : "0123456789");
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
    if (m) {
      const end = m[2] ? Number(m[2]) : body.length - 1;
      res.writeHead(206).end(body.subarray(Number(m[1]), end + 1));
    } else res.writeHead(200).end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  server.close();
  await rm(root, { recursive: true, force: true });
});

test("downloads once, then serves the cached copy; byte ranges are cached separately", async () => {
  const { fetchCached, cachedFile } = await import("../src/gridded/cache.ts");
  hits = 0;
  const a = await fetchCached(`${base}/f`);
  const b = await fetchCached(`${base}/f`);
  assert.equal(a.bytes.toString(), "0123456789");
  assert.equal(b.hit, true);
  const r = await fetchCached(`${base}/f`, { range: [2, 4] });
  assert.equal(r.bytes.toString(), "234");
  assert.equal(hits, 2, "one request for the file, one for the range");
  assert.ok(await cachedFile(`${base}/f`, { range: [2, 4] }));
  assert.equal(await cachedFile(`${base}/f`, { range: [5, 6] }), null);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(await cachedFile(`${base}/f`, { ttlMs: 10 }), null, "an expired copy is not served");
  assert.ok(await cachedFile(`${base}/f`, { ttlMs: 60_000 }), "a fresh one is");
});

test("a body validate() rejects is an error and is not cached", async () => {
  const { fetchCached, cachedFile } = await import("../src/gridded/cache.ts");
  const validate = (b: Buffer) => (b.toString().startsWith("You have tried") ? "PRISM download limit reached" : null);
  await assert.rejects(fetchCached(`${base}/quota`, { validate }), /download limit/);
  assert.equal(await cachedFile(`${base}/quota`), null);
});
