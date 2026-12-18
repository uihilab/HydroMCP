// PRISM's 2 s between requests (retrievers/gridded/prism.ts) is kept for downloads and not spent
// on grids already in the cache. Until 2026-11-24 a cached grid waited its 2 s too, and a
// 31-month series read from the cache took 62 s. Offline: fetch is stood in for.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let root: string;
let download: typeof import("../src/retrievers/gridded/prism.ts").download;
const fetched: string[] = [];
const realFetch = globalThis.fetch;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "prism-cache-"));
  process.env.HYDRO_BLOB_ROOT = root;
  // A zip as far as download() looks: the bytes PK first.
  globalThis.fetch = (async (url: unknown) => {
    fetched.push(String(url));
    return new Response(Buffer.from("PK\u0003\u0004 a grid"), { status: 200 });
  }) as typeof fetch;
  ({ download } = await import("../src/retrievers/gridded/prism.ts"));
});

after(async () => {
  globalThis.fetch = realFetch;
  delete process.env.HYDRO_BLOB_ROOT;
  await rm(root, { recursive: true, force: true });
});

const grid = (month: string) => download("us", "4km", "tmean", month, undefined);

test("a grid in the cache is read at once, with no request and no wait", async () => {
  const first = await grid("198307");
  assert.equal(first.zip.hit, false);
  assert.equal(fetched.length, 1);
  const began = Date.now();
  // The 31 grids of one timeseries-data call, each in the cache.
  for (let i = 0; i < 31; i++) assert.equal((await grid("198307")).zip.hit, true);
  const took = Date.now() - began;
  assert.equal(fetched.length, 1, "no request for a cached grid");
  // Well under the 62 s that a wait for each would take, with room for a loaded machine.
  assert.ok(took < 15_000, `31 cached grids took ${took} ms; with a 2 s wait for each they took 62 s`);
});

test("a grid that is downloaded still waits 2 s after the request before it", async () => {
  await grid("198308");
  const began = Date.now();
  const next = await grid("198309");
  const took = Date.now() - began;
  assert.equal(next.zip.hit, false);
  assert.equal(fetched.length, 3);
  assert.ok(took >= 1_900, `the second download began ${took} ms after the first ended`);
});
