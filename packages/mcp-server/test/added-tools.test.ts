// The MCP tools added as files in src/tools/added/ (src/tools/added.ts): each one is offered with
// a description, and each of its cases gives what it says, called through an MCP client. The
// template a new tool is copied from is registered on a server of its own and held to its cases
// too, so a copy starts out right.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { ProviderRegistry } from "../src/gateway/registry.ts";
import { ADDED_TOOLS, FILE_OF, type AddedTool } from "../src/tools/added.ts";
import { LIST_QUANTITIES } from "../src/tools/added/_template.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "added-tools-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "added-tools-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  await client?.close();
  await ctx?.close();
  await rm(blobRoot, { recursive: true, force: true });
});

/** Run a tool's cases with a client, and say what differs. */
async function checkCases(tool: AddedTool, file: string, on: Client): Promise<void> {
  for (const [i, c] of (tool.cases ?? []).entries()) {
    const r: any = await on.callTool({ name: tool.name, arguments: c.arguments });
    const text = (r.content ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n");
    const where = `${file}: case ${i + 1} (${JSON.stringify(c.arguments)})`;
    assert.equal(!!r.isError, !!c.error, `${where}: ${c.error ? "should be refused, and was answered" : "was refused"}: ${text.slice(0, 300)}`);
    if (c.text !== undefined) assert.ok(text.includes(c.text), `${where}: the reply does not contain '${c.text}': ${text.slice(0, 300)}`);
    for (const [k, v] of Object.entries(c.structured ?? {})) {
      assert.deepEqual(r.structuredContent?.[k], v, `${where}: structured ${k} is ${JSON.stringify(r.structuredContent?.[k])}, not ${JSON.stringify(v)}`);
    }
  }
}

for (const tool of ADDED_TOOLS) {
  const file = FILE_OF.get(tool.name) ?? tool.name;
  test(`${tool.name}: offered with a description, and each of its cases gives what it says`, async () => {
    const listed = (await client.listTools()).tools.find((t) => t.name === tool.name);
    assert.ok(listed, `${file}: ${tool.name} is not offered`);
    assert.ok(listed.description && listed.description.length >= 20, `${file}: give ${tool.name} a description of what it does`);
    assert.ok(tool.cases?.length, `${file}: give it cases, calls with what their reply must hold.`);
    const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
    assert.ok(readme.includes(`\`${tool.name}\``), `${file}: add \`${tool.name}\` to the README's tool table (section 3).`);
    await checkCases(tool, file, client);
  });
}

test("the template for a tool registers it, and its cases give what they say", async () => {
  const server = new McpServer({ name: "template", version: "0.0.0" }, { capabilities: { tools: {} } });
  LIST_QUANTITIES.register(server, ctx, { registry: new ProviderRegistry() });
  const [c, s] = InMemoryTransport.createLinkedPair();
  const own = new Client({ name: "template-test", version: "0.0.0" });
  await Promise.all([own.connect(c), server.connect(s)]);
  try {
    assert.deepEqual((await own.listTools()).tools.map((t) => t.name), [LIST_QUANTITIES.name]);
    await checkCases(LIST_QUANTITIES, "src/tools/added/_template.ts", own);
  } finally {
    await own.close();
  }
});
