// HYDRO_TRACE_MCP: what a client asks of the server, to a file, with no arguments
// or results: the client that connected and whether it draws views, each method, each reply's size.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { describeIn, traceFile, traceTransport } from "../src/lib/trace.ts";

test("the trace file: off unless set, the blob folder's _trace/mcp.log for 1, else the path given", () => {
  assert.equal(traceFile("/data/blobs", {}), null);
  assert.equal(traceFile("/data/blobs", { HYDRO_TRACE_MCP: "0" }), null);
  assert.equal(traceFile("/data/blobs", { HYDRO_TRACE_MCP: "1" }), join("/data/blobs", "_trace", "mcp.log"));
  assert.equal(traceFile("/data/blobs", { HYDRO_TRACE_MCP: "/tmp/t.log" }), "/tmp/t.log");
});

test("a message in a few words: the client and whether it draws views, a tool's name, a page's uri", () => {
  const init = { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", clientInfo: { name: "claude-ai", version: "0.1.0" }, capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } } } } as const;
  assert.equal(describeIn(init as never), "initialize from claude-ai 0.1.0 (protocol 2025-11-25; views: text/html;profile=mcp-app)");
  assert.match(describeIn({ ...init, params: { ...init.params, capabilities: {} } } as never)!, /views: not declared/);
  assert.equal(describeIn({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "check_job", arguments: { job: "job-1" } } } as never), "tools/call check_job #4");
  assert.equal(describeIn({ jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "ui://hydromcp/job.html" } } as never), "resources/read ui://hydromcp/job.html #5");
  assert.equal(describeIn({ jsonrpc: "2.0", id: 5, result: {} } as never), null);
});

test("a traced transport writes what comes in and the size of each reply, and passes everything on", async () => {
  const dir = await mkdtemp(join(tmpdir(), "trace-"));
  try {
    const file = join(dir, "mcp.log");
    const got: unknown[] = [];
    const sent: unknown[] = [];
    const transport = {
      start: async () => {},
      close: async () => {},
      send: async (m: unknown) => void sent.push(m),
      onmessage: (m: unknown) => void got.push(m),
    } as unknown as Transport;
    traceTransport(transport, file);
    const call = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "make_map", arguments: { layers: ["ws://abcdefg"] } } };
    transport.onmessage!(call as never);
    await transport.send({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "x".repeat(100) }] } } as never);
    assert.deepEqual(got, [call], "the server still gets the message");
    assert.equal(sent.length, 1, "the client still gets the reply");
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    assert.match(lines[0], /pid=\d+ started$/);
    assert.match(lines[1], /→ tools\/call make_map #7$/);
    assert.match(lines[2], /← #7 1\d\d chars$/);
    assert.doesNotMatch(lines.join("\n"), /abcdefg/, "no arguments");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
