// Measure the context "load cost" of this MCP server: the tokens the tools/list
// payload (name + description + JSON input-schema per tool) adds to the model's
// context. Deterministic size metrics always print; the exact Claude token count
// is fetched from /v1/messages/count_tokens when ANTHROPIC_API_KEY is set (never
// tiktoken — that's OpenAI's tokenizer and is wrong for Claude).

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";

const MODEL = process.env.HYDRO_TOKENS_MODEL ?? "claude-opus-4-8";
const out = (...a: unknown[]) => process.stdout.write(a.join(" ") + "\n");

// Boot the server and list tools exactly as a client would receive them.
const blobRoot = await mkdtemp(join(tmpdir(), "toktok-"));
const ctx = new ServerContext({ blobRoot });
await ctx.init();
const server = await createServer(ctx);
const [c, s] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "tok", version: "0" });
await Promise.all([client.connect(c), server.connect(s)]);
const { tools } = await client.listTools();

// MCP tool → Anthropic tool shape (what actually enters the model context).
const anthropicTools = tools.map((t) => ({
  name: t.name,
  description: t.description ?? "",
  input_schema: t.inputSchema,
}));

// Deterministic size metrics (exact; no tokenizer needed).
const bytesOf = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");
const rows = anthropicTools
  .map((t) => ({ name: t.name, bytes: bytesOf(t) }))
  .sort((a, b) => b.bytes - a.bytes);
const totalBytes = bytesOf(anthropicTools);

out(`\nTools registered: ${tools.length}`);
out(`Serialized tools/list payload: ${totalBytes} bytes (${(totalBytes / 1024).toFixed(1)} KB)`);
out(`Rough token estimate: ~${Math.round(totalBytes / 3.5)} tokens (bytes/3.5 — approximate; exact below if a key is set)\n`);
out("Per-tool (bytes, largest first):");
for (const r of rows) out(`  ${String(r.bytes).padStart(5)}  ${r.name}`);

// Exact Claude count via count_tokens, if credentials are available.
const key = process.env.ANTHROPIC_API_KEY;
if (key) {
  const call = async (withTools: boolean) => {
    const res = await fetch("https://api.anthropic.com/v1/messages/count_tokens", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: "." }],
        ...(withTools ? { tools: anthropicTools } : {}),
      }),
    });
    if (!res.ok) throw new Error(`count_tokens ${res.status}: ${await res.text()}`);
    return (await res.json()).input_tokens as number;
  };
  try {
    const withTools = await call(true);
    const baseline = await call(false);
    out(`\n=== Exact count_tokens (${MODEL}) ===`);
    out(`  baseline (no tools, 1-char message): ${baseline} tokens`);
    out(`  with all ${tools.length} tools:          ${withTools} tokens`);
    out(`  ⇒ tools/list load cost:               ${withTools - baseline} tokens`);
  } catch (e) {
    out(`\ncount_tokens failed: ${(e as Error).message}`);
  }
} else {
  out(`\nSet ANTHROPIC_API_KEY to get the exact per-model token count via /v1/messages/count_tokens.`);
}

await client.close();
await ctx.close();
await rm(blobRoot, { recursive: true, force: true });
process.exit(0);
