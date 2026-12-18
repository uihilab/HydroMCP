// What a client asks of this server, written to a file when HYDRO_TRACE_MCP is set: the client
// that connected (its name and version, and whether it said it draws views), each method it
// called with a tool's name or a resource's uri, and the size of each reply. No arguments and no
// results. For finding out what a host does with the views: Claude Desktop starts
// two copies of the server and logs the messages of one, and says nothing of why it draws no view.
//
// HYDRO_TRACE_MCP=1 writes to _trace/mcp.log in the blob folder; any other value is the file.

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

const UI = "io.modelcontextprotocol/ui";

/** The trace file the setting names, or null when tracing is off. */
export function traceFile(blobRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const set = env.HYDRO_TRACE_MCP?.trim();
  if (!set || set === "0") return null;
  return set === "1" ? join(blobRoot, "_trace", "mcp.log") : set;
}

/** One message in a few words: its method, and the tool or resource it names. */
export function describeIn(m: JSONRPCMessage): string | null {
  if (!("method" in m)) return null;
  const p = (m.params ?? {}) as Record<string, any>;
  if (m.method === "initialize") {
    const views = p.capabilities?.extensions?.[UI]?.mimeTypes ?? p.capabilities?.experimental?.[UI]?.mimeTypes;
    return `initialize from ${p.clientInfo?.name ?? "?"} ${p.clientInfo?.version ?? ""} (protocol ${p.protocolVersion ?? "?"}; views: ${Array.isArray(views) ? views.join(", ") : "not declared"})`;
  }
  const what = m.method === "tools/call" ? ` ${p.name}` : m.method === "resources/read" ? ` ${p.uri}` : "";
  return `${m.method}${what}${"id" in m ? ` #${String(m.id)}` : ""}`;
}

/** Trace a transport's messages to `file`: what comes in, and how large each reply going out is. */
export function traceTransport(transport: Transport, file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const write = (line: string) => {
    try {
      appendFileSync(file, `${new Date().toISOString()} pid=${process.pid} ${line}\n`);
    } catch {
      /* a trace that can't be written is no reason to stop serving */
    }
  };
  write("started");
  const onmessage = transport.onmessage;
  transport.onmessage = (m, extra) => {
    const said = describeIn(m);
    if (said) write(`→ ${said}`);
    onmessage?.call(transport, m, extra);
  };
  const send = transport.send.bind(transport);
  transport.send = (m, options) => {
    if ("id" in m && ("result" in m || "error" in m)) {
      write(`← #${String(m.id)} ${"error" in m ? `error: ${m.error.message}` : `${JSON.stringify(m.result).length.toLocaleString("en-US")} chars`}`);
    }
    return send(m, options);
  };
  const onclose = transport.onclose;
  transport.onclose = () => {
    write("closed");
    onclose?.call(transport);
  };
}
