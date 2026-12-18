// The host file bridge (src/files/bridge.ts): upload → handle → download round-trip,
// and the invariant that it is NOT exposed as an MCP tool (the model can't call it).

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
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "mcp-files-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
});

after(async () => {
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

test("importFile → handle → exportFile round-trips the bytes", async () => {
  const bytes = Buffer.from("col_a,col_b\n1,2\n3,4\n", "utf8");
  const d = await ctx.files.importFile({ bytes, kind: "table", filename: "sample.csv", dtype: "text/csv" });

  assert.match(d.handle, /^ws:\/\/[0-9a-hjkmnp-tv-z]{7}$/);
  assert.equal(d.kind, "table");

  const out = await ctx.files.exportFile(d.handle);
  assert.equal(out.byteSize, bytes.byteLength);
  assert.ok(out.bytes.equals(bytes), "downloaded bytes must be byte-identical");
  assert.equal(out.suggestedFilename, "sample.csv"); // recorded filename wins
});

test("exportFile derives a filename from kind when none was recorded", async () => {
  const d = await ctx.files.importFile({ bytes: Buffer.from([0, 1, 2, 3]), kind: "raster" });
  const out = await ctx.files.exportFile(d.handle);
  assert.match(out.suggestedFilename, /\.tif$/);
});

test("listFiles shows imported artifacts for the session", async () => {
  const session = await ctx.store.createSession();
  await ctx.files.importFile({ bytes: Buffer.from("a"), kind: "artifact", session });
  await ctx.files.importFile({ bytes: Buffer.from("bb"), kind: "artifact", session });
  const files = await ctx.files.listFiles(session);
  assert.equal(files.length, 2);
});

test("the file bridge is NOT registered as an MCP tool", async () => {
  const server = await createServer(ctx);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([client.connect(clientT), server.connect(serverT)]);
  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name.toLowerCase());
    for (const n of names) {
      assert.ok(!n.includes("import") && !n.includes("upload") && !n.includes("download"),
        `file-bridge-like tool leaked to the model: ${n}`);
    }
  } finally {
    await client.close();
  }
});
