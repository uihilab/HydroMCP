// The HTTP contract the host's geo/remote.ts depends on: /health, /ops, and
// POST /op exchanging blob refs under HYDRO_BLOB_ROOT. Runs the real server.mjs
// as a child process against a throwaway blob root.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { opIds } from "../src/ops/index.mjs";

const SERVER = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const PORT = 18_000 + Math.floor(Math.random() * 1_000);
const BASE = `http://127.0.0.1:${PORT}`;

let blobRoot;
let child;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "geo-blobs-"));
  child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(PORT), HYDRO_BLOB_ROOT: blobRoot },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`server exited early (${code})`)));
    child.stdout.on("data", (d) => { if (String(d).includes("listening")) resolve(); });
  });
});

after(async () => {
  child?.kill();
  await rm(blobRoot, { recursive: true, force: true });
});

const post = async (body) => {
  const res = await fetch(`${BASE}/op`, { method: "POST", headers: { "content-type": "application/json" }, body });
  return { status: res.status, body: await res.json() };
};

test("GET /health lists every registered op", async () => {
  const body = await (await fetch(`${BASE}/health`)).json();
  assert.equal(body.status, "ok");
  assert.match(body.gdal, /^\d+\.\d+/);
  assert.deepEqual(body.ops, opIds());
});

test("GET /ops documents every op (list_geo_ops reads this)", async () => {
  const { ops } = await (await fetch(`${BASE}/ops?all=1`)).json();
  assert.equal(ops.length, opIds().length);
  const undocumented = ops.filter((o) => o.summary === "(undocumented)").map((o) => o.id);
  assert.deepEqual(undocumented, []);
});

test("GET /ops gives every listed op a group, keywords and a place in the list, and a two-input op its second input's kind", async () => {
  const { ops } = await (await fetch(`${BASE}/ops`)).json();
  assert.deepEqual(ops.filter((o) => !o.group || !o.keywords?.length || !Number.isInteger(o.rank)).map((o) => o.id), []);
  assert.equal(new Set(ops.map((o) => o.rank)).size, ops.length, "no two ops share a place");
  assert.deepEqual(ops.filter((o) => o.handleB && !["raster", "vector", "table"].includes(o.handleBKind)).map((o) => o.id), []);
  assert.deepEqual(ops.filter((o) => !o.handleB && o.handleBKind).map((o) => o.id), []);
});

test("GET /ops leaves internal (retrieval-only) ops out of list_geo_ops", async () => {
  const { ops } = await (await fetch(`${BASE}/ops`)).json();
  const ids = ops.map((o) => o.id);
  assert.ok(!ids.includes("raster.remoteZarrPoint"));
  assert.ok(ids.includes("raster.extractGrid"));
});

test("POST /op reads the input ref and writes the output under _geo_out", async () => {
  await mkdir(join(blobRoot, "_geo_in"), { recursive: true });
  await writeFile(join(blobRoot, "_geo_in", "rows"), JSON.stringify([{ q: 1 }, { q: 5 }, { q: 9 }]));

  const { status, body } = await post(JSON.stringify({
    op: "table.filter",
    params: { column: "q", op: ">", value: 2 },
    inputRefs: { data: "_geo_in/rows" },
  }));
  assert.equal(status, 200);
  assert.equal(body.encoding, "json");
  assert.match(body.outputRef, /^_geo_out\/[0-9a-f-]+\.bin$/);
  assert.deepEqual(JSON.parse(await readFile(join(blobRoot, body.outputRef), "utf8")), [{ q: 5 }, { q: 9 }]);
});

test("POST /op answers 400 with the op name when the op throws", async () => {
  await writeFile(join(blobRoot, "table.json"), "[]");
  const { status, body } = await post(JSON.stringify({ op: "table.select", params: {}, inputRefs: { data: "table.json" } }));
  assert.equal(status, 400);
  assert.equal(body.error.op, "table.select");
  assert.match(body.error.message, /columns/);
});

test("POST /op rejects an unknown op", async () => {
  const { status, body } = await post(JSON.stringify({ op: "raster.teleport" }));
  assert.equal(status, 400);
  assert.match(body.error.message, /unknown op/);
});

test("POST /op refuses refs that escape the blob root", async () => {
  const { status, body } = await post(JSON.stringify({ op: "table.head", inputRefs: { data: "../../etc/passwd" } }));
  assert.equal(status, 400);
  assert.match(body.error.message, /escapes the blob root/);
});

test("POST /op rejects a body that isn't JSON", async () => {
  const { status, body } = await post("{not json");
  assert.equal(status, 400);
  assert.match(body.error.message, /invalid JSON/);
});

test("unknown routes are 404", async () => {
  assert.equal((await fetch(`${BASE}/nope`)).status, 404);
});
