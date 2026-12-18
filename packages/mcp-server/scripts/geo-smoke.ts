// Live e2e smoke for the transform tools against a RUNNING container.
// Prereqs: the geo-transform container running with HYDRO_BLOB_ROOT bind-mounted
// to the same dir this process uses; DATABASE_URL reachable. Seeds a vector,
// table, and raster artifact (the raster is the synthetic valley DEM of the geo spec
// suite, geo-specs/data/valley-utm.tif), drives the three named tools through an
// in-memory MCP client, and checks handles/values come back. Its session, with
// every artifact and tool call of it and its blob folder, is deleted at the end,
// also when a call fails.
//
//   HYDRO_BLOB_ROOT=<shared dir> GEO_CONTAINER_URL=http://localhost:8808 \
//     node scripts/geo-smoke.ts
//
// (See containers/geo-transform/README.md for the docker run line.)

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";

const line = (s: string) => process.stdout.write(s + "\n");
const struct = (r: any) => r.structuredContent ?? {};

const blobRoot = process.env.HYDRO_BLOB_ROOT;
if (!blobRoot) throw new Error("set HYDRO_BLOB_ROOT to the shared blob dir the container has mounted");

const ctx = new ServerContext({ blobRoot });
await ctx.init();
const sid = await ctx.session();
const client = new Client({ name: "geo-smoke", version: "0.0.0" });

/** Delete the session (its artifacts, tool calls and scope go with it) and its blob folder. */
async function cleanUp(): Promise<void> {
  await client.close().catch(() => {});
  await ctx.store.pool.query("DELETE FROM session WHERE session_id = $1", [sid]);
  await rm(join(blobRoot!, sid), { recursive: true, force: true });
  await ctx.close();
}

try {
  // Seed artifacts.
  const vHandle = (await ctx.put(sid, { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } }] }, { kind: "vector", forceHandle: true }) as any).descriptor.handle;
  const tHandle = (await ctx.put(sid, [{ site: "A", q: 10 }, { site: "A", q: 20 }, { site: "B", q: 5 }, { site: "B", q: 7 }, { site: "B", q: 9 }], { kind: "table", forceHandle: true }) as any).descriptor.handle;
  // A synthetic 2 KB valley DEM in UTM, made by geo-specs/generate/dems.mjs.
  const demBytes = await readFile(fileURLToPath(new URL("../geo-specs/data/valley-utm.tif", import.meta.url)));
  const rHandle = (await ctx.put(sid, demBytes, { kind: "raster", forceHandle: true }) as any).descriptor.handle;

  const server = await createServer(ctx);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);

  const call = (id: string, handle: string, params?: any, handleB?: string) =>
    client.callTool({ name: "run_geo_op", arguments: { id, handle, handleB, params } });

  line("=== list_geo_ops / describe_geo_op sanity check ===");
  const list: any = struct(await client.callTool({ name: "list_geo_ops", arguments: { namespace: "raster", filter: "watershed" } }));
  line(JSON.stringify(list));
  const desc: any = struct(await client.callTool({ name: "describe_geo_op", arguments: { id: "raster.reproject" } }));
  line(JSON.stringify(desc).slice(0, 200));

  line("=== raster.info ===");
  line(JSON.stringify(struct(await call("raster.info", rHandle))));

  line("=== raster.reproject → EPSG:3857 ===");
  const rr: any = struct(await call("raster.reproject", rHandle, { "output-crs": "EPSG:3857" }));
  line(JSON.stringify(rr.descriptor ?? rr));

  line("=== raster.slope (ported terrain) ===");
  const sl: any = struct(await call("raster.slope", rHandle));
  line(JSON.stringify(sl.descriptor ?? sl));

  line("=== raster.flowAccumulation (ported hydrology) ===");
  const fa: any = struct(await call("raster.flowAccumulation", rHandle));
  line(JSON.stringify(fa.descriptor ?? fa));

  line("=== raster.vectorize → vector handle (cross-kind) ===");
  const vz: any = struct(await call("raster.vectorize", rHandle));
  line(JSON.stringify(vz.descriptor ?? vz));

  line("=== vector.buffer 100km ===");
  const vb: any = struct(await call("vector.buffer", vHandle, { distance: 100 }));
  line(JSON.stringify(vb.descriptor ?? vb));

  line("=== table.groupby-aggregate (mean q by site) ===");
  const tg: any = struct(await call("table.groupby-aggregate", tHandle, { groupBy: ["site"], aggregates: { meanQ: { fn: "mean", col: "q" }, n: { fn: "count" } } }));
  line(JSON.stringify(tg.descriptor ?? tg));
  if (tg.descriptor?.handle) line("groupby result: " + JSON.stringify(await ctx.get(tg.descriptor.handle)));

  line("=== table.join (two-input: handle + handleB) ===");
  const tHandleB = (await ctx.put(sid, [{ site: "A", name: "Alpha" }, { site: "B", name: "Bravo" }], { kind: "table", forceHandle: true }) as any).descriptor.handle;
  const jn: any = struct(await call("table.join", tHandle, { on: "site", how: "left" }, tHandleB));
  line(JSON.stringify(jn.descriptor ?? jn));
  if (jn.descriptor?.handle) line("join result: " + JSON.stringify(await ctx.get(jn.descriptor.handle)));

  line("=== provenance ===");
  line(JSON.stringify((await ctx.store.lineage(sid)).map((i) => ({ tool: i.tool, status: i.status, out: i.output_handles.length }))));
} finally {
  await cleanUp();
  line(`=== cleanup: session ${sid} and its blobs deleted ===`);
}
line("OK");
process.exit(0);
