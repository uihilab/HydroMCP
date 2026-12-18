// geocode: place → [W,S,E,N] bbox + centroid. Offline — global fetch is stubbed
// with a canned Nominatim response, so no network is touched.

import { test, before, after, afterEach } from "node:test";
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
let client: Client;
const realFetch = globalThis.fetch;

// Nominatim boundingbox order is [south, north, west, east] (strings).
const CANNED = [
  {
    lat: "30.13",
    lon: "-93.21",
    display_name: "Lake Charles, Calcasieu Parish, Louisiana, United States",
    boundingbox: ["30.10", "30.30", "-93.40", "-93.10"],
    addresstype: "city",
  },
];

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "mcp-geocode-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([client.connect(clientT), server.connect(serverT)]);
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

test("geocodes a place to a [W,S,E,N] bbox and centroid", async () => {
  let calledUrl = "";
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    calledUrl = String(input);
    return new Response(JSON.stringify(CANNED), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const res = await client.callTool({ name: "geocode", arguments: { place: "Lake Charles, LA" } });
  const hits = (res.structuredContent as { hits: { bbox: number[]; centroid: { lat: number; lon: number } }[] }).hits;

  assert.ok(calledUrl.includes("nominatim.openstreetmap.org"));
  assert.equal(hits.length, 1);
  // [W,S,E,N] = [west, south, east, north] from Nominatim's [south, north, west, east].
  assert.deepEqual(hits[0].bbox, [-93.4, 30.1, -93.1, 30.3]);
  assert.deepEqual(hits[0].centroid, { lat: 30.13, lon: -93.21 });
});

test("returns an empty result (not an error) when nothing matches", async () => {
  globalThis.fetch = (async () =>
    new Response("[]", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

  const res = await client.callTool({ name: "geocode", arguments: { place: "asdfqwerzxcv" } });
  const sc = res.structuredContent as { hits: unknown[] };
  assert.equal(sc.hits.length, 0);
  assert.ok(!res.isError);
});

test("surfaces a transport failure as a tool error", async () => {
  globalThis.fetch = (async () =>
    new Response("nope", { status: 503, statusText: "Service Unavailable" })) as typeof fetch;

  const res = await client.callTool({ name: "geocode", arguments: { place: "anywhere" } });
  assert.ok(res.isError);
});
