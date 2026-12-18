// Sandbox worker. Runs a user JS snippet in a child process with
// HydroLang pre-imported and input handles materialized as variables. Enforced here:
// a network allowlist (global fetch is wrapped). Enforced by the runner: wall-clock
// timeout (kill) and memory cap (--max-old-space-size). Fresh process per call ⇒ no
// persistent state. The snippet must `return` its result. The call arrives as the first
// message on the IPC channel; logs and the result go back on it.
//
// Threat model (v1, honest): this isolates OUR agent's generated code — the goal is
// preventing runaway resource use, accidental damage, and off-allowlist network, not
// defending against adversarial code. The process gets almost none of the server's
// environment (runner.ts PASSED_ENV): no API keys, no database address. Blocking `import('node:fs')`/`process` outright
// needs Node's permission model or isolated-vm (which cannot host HydroLang's jsdom
// runtime); that hardening is deferred.

import net from "node:net";
import { hydroStats, hydroHydro } from "../runtime.ts";

interface WorkerInput {
  source: string;
  inputs: Record<string, unknown>;
  allowlist: string[];
  /** HYDRO_KEY_USGS, when set: sent as X-Api-Key to the Water Data API, never put where the
   *  snippet can read it. */
  usgsKey?: string;
}

const port = { postMessage: (m: unknown) => process.send!(m) };

process.once("message", (call: WorkerInput) => {
  run(call).catch((e) => port.postMessage({ ok: false, error: e?.message ?? String(e) }));
});

async function run({ source, inputs, allowlist, usgsKey }: WorkerInput): Promise<void> {
  guardSockets(allowlist);
  allowOnly(allowlist, usgsKey);
  const [stats, models] = await Promise.all([hydroStats(), hydroHydro()]);
  // Expose HydroLang under its real path shape so snippets read naturally.
  const hydro = { analyze: { stats, hydro: models } };
  const safeConsole = { log: (...a: unknown[]) => port.postMessage({ log: a.map(String).join(" ") }) };

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (...a: unknown[]) => Promise<unknown>;
  const fn = new AsyncFunction("hydro", "inputs", "console", source);
  const value = await fn(hydro, inputs, safeConsole);
  port.postMessage({ ok: true, value });
}

/** The allowlist below fetch: every TCP and TLS connection (fetch, node:http, pg, a raw socket)
 *  goes through net.Socket's connect, which is replaced here, for good, by one that refuses any
 *  host off the list and any local socket or pipe. Without it a snippet reached any host, the
 *  database among them. */
function guardSockets(allowlist: string[]): void {
  const connect = net.Socket.prototype.connect;
  const target = (args: any[]): string | null => {
    // net.connect hands connect its arguments already normalized, as one array.
    const a = Array.isArray(args[0]) ? args[0] : args;
    const first = a[0];
    // A path makes it a local socket or pipe, as net reads it: when truthy.
    if (first && typeof first === "object") return first.path ? null : String(first.host ?? "localhost");
    if (typeof first === "number" || /^\d+$/.test(String(first))) return typeof a[1] === "string" ? a[1] : "localhost";
    return null; // a path: a local socket or pipe
  };
  Object.defineProperty(net.Socket.prototype, "connect", {
    value: function (this: net.Socket, ...args: any[]) {
      const host = target(args)?.toLowerCase().replace(/\.$/, "");
      if (!host || !allowlist.some((h) => host === h || host.endsWith(`.${h}`))) {
        throw new Error(`Sandbox: network host '${host ?? "a local socket"}' not in allowlist [${allowlist.join(", ")}]`);
      }
      return connect.apply(this, args as any);
    },
    writable: false,
    configurable: false,
  });
}

/** Network allowlist: wrap global fetch so only allowlisted hosts are reachable. The USGS key,
 *  when given, is added to HTTPS requests to the Water Data API only, as retrieve_data adds it
 *  (retrievers/usgs.ts), unless the snippet set the header itself. */
function allowOnly(allowlist: string[], usgsKey?: string): void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const urlStr = typeof input === "string" ? input : input?.url ?? String(input);
    let url: URL;
    try {
      url = new URL(urlStr);
    } catch {
      throw new Error(`Sandbox: invalid fetch URL '${urlStr}'`);
    }
    const host = url.host;
    const allowed = allowlist.some((h) => host === h || host.endsWith(`.${h}`));
    if (!allowed) {
      throw new Error(`Sandbox: network host '${host}' not in allowlist [${allowlist.join(", ")}]`);
    }
    if (usgsKey && url.protocol === "https:" && url.hostname === "api.waterdata.usgs.gov") {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (!headers.has("X-Api-Key")) headers.set("X-Api-Key", usgsKey);
      init = { ...init, headers };
    }
    return realFetch(input, init);
  }) as typeof fetch;
}
