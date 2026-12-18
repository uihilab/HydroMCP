// Sandbox runner (server side). Starts a fresh Node process per call with a memory cap
// (--max-old-space-size) and a wall-clock timeout (kill), collects console logs, and resolves
// with the returned value. No state persists between calls.
//
// A process, not a worker thread: one large allocation in a worker (Object.keys of a 9 MB
// raster's bytes) took the whole MCP server down with it, past the worker's resourceLimits,
// and every session with it (the model evaluation of 2026-10-08). A process that runs out of
// memory dies alone, and the call returns an error.

import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { envVarForSource } from "../retrievers/keys.ts";

const WORKER = fileURLToPath(new URL("./worker.ts", import.meta.url));

/** Data-API hosts the sandbox may reach (the allowlist): the USGS Water Data API,
 *  and NWIS WaterServices until it shuts down (2027-02-22). */
export const DEFAULT_ALLOWLIST = ["api.waterdata.usgs.gov", "waterservices.usgs.gov", "nwis.waterservices.usgs.gov"];

/** What the process is given of the server's environment: what Node needs to start and to reach
 *  the allowlisted hosts. Not the API keys, the database's address or anything else the server
 *  holds: until 2026-10-29 it had all of it. Matched without case, for Windows. */
const PASSED_ENV = new Set([
  "PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG", "TZ",
  "NODE_EXTRA_CA_CERTS",
]);
const sandboxEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => PASSED_ENV.has(k.toUpperCase())));

/** Node's permission model: the process may read the code it runs, HydroLang and the packages
 *  they load, and nothing else (not the blob folder, the .env, or another process's environment
 *  under /proc). It may write nothing and start no process, worker, addon or inspector. The
 *  network is guarded in the worker (worker.ts guardSockets): Node 24 has no permission for it. */
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const READABLE = [
  join(ROOT, "node_modules"),
  join(ROOT, "package.json"),
  join(ROOT, "packages", "hydrolang-core"),
  join(ROOT, "packages", "mcp-server", "src"),
  join(ROOT, "packages", "mcp-server", "package.json"),
];
const PERMISSIONS = ["--permission", ...READABLE.map((p) => `--allow-fs-read=${p}`)];

export interface SandboxOptions {
  source: string;
  inputs: Record<string, unknown>;
  timeoutMs: number;
  memoryMb: number;
  allowlist?: string[];
}

export interface SandboxResult {
  value: unknown;
  logs: string[];
}

export function runSandbox(opts: SandboxOptions): Promise<SandboxResult> {
  const allowlist = opts.allowlist ?? DEFAULT_ALLOWLIST;
  return new Promise<SandboxResult>((resolve, reject) => {
    const logs: string[] = [];
    let settled = false;
    let stderr = "";
    const child = fork(WORKER, [], {
      // The permissions and the memory cap: not the server's own flags (a test's --import, an inspector).
      execArgv: [...PERMISSIONS, `--max-old-space-size=${opts.memoryMb}`],
      env: sandboxEnv(),
      // The MCP server speaks on its stdout: the sandbox must never write there.
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      // Structured clone over the channel, so a raster's bytes arrive as bytes, as in a worker.
      serialization: "advanced",
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < 8192) stderr += d.toString("utf8");
    });

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      fn();
    };

    const timer = setTimeout(
      () => finish(() => reject(new Error(`Sandbox timed out after ${opts.timeoutMs}ms`))),
      opts.timeoutMs
    );

    child.on("message", (m: any) => {
      if (m && m.log !== undefined) {
        logs.push(m.log);
        return;
      }
      if (m && m.ok) finish(() => resolve({ value: m.value, logs }));
      else finish(() => reject(new Error(m?.error ?? "Sandbox failed")));
    });
    child.on("error", (e) => finish(() => reject(e)));
    child.on("exit", (code, signal) => {
      if (/heap out of memory|Reached heap limit/i.test(stderr)) {
        finish(() => reject(new Error(`the snippet ran out of memory (its limit is ${opts.memoryMb} MB; memoryMb raises it, up to 1024). Work on less at a time: a raster's bytes as a whole, not one entry per byte.`)));
      } else {
        finish(() => reject(new Error(`Sandbox process exited${code !== null ? ` with code ${code}` : ""}${signal ? ` (${signal})` : ""} before returning${stderr.trim() ? `: ${stderr.trim().split("\n").slice(-3).join(" ")}` : ""}`)));
      }
    });

    // The USGS key goes on the channel, not in the environment: the fetch wrapper adds it to the
    // requests it is for, as retrieve_data does, and the snippet never sees it.
    child.send({ source: opts.source, inputs: opts.inputs, allowlist, usgsKey: process.env[envVarForSource("usgs")] || undefined });
  });
}
