// Offline tests for the geo/vector/raster/table transform tools. The transform
// container is NOT required here: we check registration and the fail-closed path
// (container unreachable → actionable error, not a hang). Full container-backed
// behavior is exercised by scripts/geo-smoke.ts against a running image.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { resetOpsCache } from "../src/geo/ops-registry.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "mcp-geo-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([client.connect(clientT), server.connect(serverT)]);
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

test("geo transform meta-tools are registered", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ["list_geo_ops", "describe_geo_op", "run_geo_op"]) {
    assert.ok(names.includes(n), `missing tool ${n}`);
  }
});

test("fail-closed: container unreachable → actionable error, not a hang (run_geo_op)", async () => {
  // Seed a vector artifact to transform.
  const sid = await ctx.session();
  const geojson = { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } }] };
  const put = await ctx.put(sid, geojson, { kind: "vector", forceHandle: true });
  assert.equal(put.kind, "handle");
  const handle = put.kind === "handle" ? put.descriptor.handle : "";

  // Point the dispatcher at a dead port.
  const prev = process.env.GEO_CONTAINER_URL;
  process.env.GEO_CONTAINER_URL = "http://127.0.0.1:59999";
  try {
    const r: any = await client.callTool({
      name: "run_geo_op",
      arguments: { id: "vector.buffer", handle, params: { radius: 10 } },
    });
    assert.equal(r.isError, true, "should be an error reply");
    const text = r.content?.[0]?.text ?? "";
    assert.match(text, /geo runtime unavailable/i);
  } finally {
    if (prev === undefined) delete process.env.GEO_CONTAINER_URL;
    else process.env.GEO_CONTAINER_URL = prev;
  }
});

// Which op an id means (a name without its namespace, a misspelling) is decided from the op
// list, so it is tested on the list itself in geo-find.test.ts.

test("fail-closed: list_geo_ops / describe_geo_op also error (not hang) when the container is down", async () => {
  resetOpsCache(); // don't let an earlier test's (or a stray real container's) cached /ops mask this
  const prev = process.env.GEO_CONTAINER_URL;
  process.env.GEO_CONTAINER_URL = "http://127.0.0.1:59999";
  try {
    const list: any = await client.callTool({ name: "list_geo_ops", arguments: {} });
    assert.equal(list.isError, true);
    assert.match(list.content?.[0]?.text ?? "", /geo runtime unavailable/i);

    const desc: any = await client.callTool({ name: "describe_geo_op", arguments: { id: "raster.info" } });
    assert.equal(desc.isError, true);
    assert.match(desc.content?.[0]?.text ?? "", /geo runtime unavailable/i);
  } finally {
    if (prev === undefined) delete process.env.GEO_CONTAINER_URL;
    else process.env.GEO_CONTAINER_URL = prev;
  }
});
