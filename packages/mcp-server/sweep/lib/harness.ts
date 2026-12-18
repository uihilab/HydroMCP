// In-process harness: the real MCP server over an in-memory transport, with the catalog
// seeded from code (as `npm run seed-catalog` does), so every case goes through the same
// retrieve_data path a client uses. Classifies each outcome from the tool reply plus
// the recorded upstream requests.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext } from "../../src/context.ts";
import { createServer } from "../../src/server.ts";
import { buildCatalogRows } from "../../src/catalog/build.ts";
import { loadEnvFile } from "../../src/lib/load-env.ts";
import { installDefaultUserAgent } from "../../src/lib/fetch-ua.ts";
import { trustSystemCAs } from "../../src/lib/tls-ca.ts";
import { queuedMs, recording, redact, type RequestRecord } from "./net.ts";
import type { Case } from "./cases.ts";

export interface Harness {
  ctx: ServerContext;
  client: Client;
  close(): Promise<void>;
}

/** Connect a client to a fresh in-process server, on the catalog seeded from code.
 *  `connectionString` names a database of the caller's own (own-test-db.ts), which is given
 *  the schema and seeded here. Without it the harness uses DATABASE_URL, and seeds it unless
 *  the test setup already has (scripts/setup-test-db.ts, once per run), since a seed from
 *  every test file at once can make a search in another file find the catalog half-replaced. */
export async function startHarness(opts: { connectionString?: string } = {}): Promise<Harness> {
  // The sweep is one session making thousands of deliberate calls, some failing on purpose:
  // the per-session call budget and repeat-failure stop (lib/guard.ts) are for clients.
  process.env.HYDRO_MAX_CALLS_PER_10MIN ??= "1000000";
  process.env.HYDRO_MAX_REPEAT_FAILURES ??= "1000000";
  const blobRoot = await mkdtemp(join(tmpdir(), "sweep-blob-"));
  const ctx = new ServerContext({ blobRoot, connectionString: opts.connectionString });
  await ctx.init();
  if (opts.connectionString || !process.env.HYDRO_TEST_CATALOG_SEEDED) {
    await ctx.catalog.applySchema();
    await ctx.catalog.seed(await buildCatalogRows());
  }
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "sweep", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
  return {
    ctx,
    client,
    async close() {
      await client.close();
      await ctx.close();
      await rm(blobRoot, { recursive: true, force: true });
    },
  };
}

/** Process setup the real server does in main(): .env keys and the User-Agent. */
export function loadServerEnv(): void {
  loadEnvFile(process.env.HYDRO_ENV_FILE ?? fileURLToPath(new URL("../../../../.env", import.meta.url)));
  installDefaultUserAgent();
  trustSystemCAs();
}

export type Status = "PASS" | "PASS-EMPTY" | "FAIL" | "SKIPPED";

export interface Outcome {
  status: Status;
  /** Why it failed or was skipped; empty on a pass. */
  category: string;
  message: string;
  durationS: number;
  summary: string;
  requests: RequestRecord[];
}

/** Categories that say nothing about our code: the case is skipped, not failed. */
const SKIP_CATEGORIES = new Set(["upstream-5xx", "rate-limited", "network", "timeout", "no-key"]);

export async function runCase(h: Harness, c: Case, timeoutMs: number): Promise<Outcome> {
  const t0 = Date.now();
  // The case's own time, not counting time queued for a host slot: with a host paced for
  // its rate limit (USGS: one request per 3.6 s), a case late in the queue would otherwise
  // time out before sending anything.
  const live: RequestRecord[] = [];
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    const check = () => {
      const left = timeoutMs - (Date.now() - t0 - queuedMs(live));
      if (left <= 0) resolve("timeout");
      else timer = setTimeout(check, left);
    };
    timer = setTimeout(check, timeoutMs);
  });
  // The call must start inside recording() so its requests are attributed to this case.
  const rec = await recording(
    () =>
      Promise.race([
        h.client.callTool(
          { name: "retrieve_data", arguments: { source: c.source, datatype: c.datatype, params: c.params } },
          undefined,
          // Our own timer above decides; the client's only guards against a hang.
          { timeout: 60 * 60_000 }
        ),
        timeout,
      ]),
    live
  );
  clearTimeout(timer);
  const durationS = (Date.now() - t0) / 1000;
  // Calls to our own transform container (gridded decoding) aren't upstream requests.
  const requests = rec.requests.filter((r) => !isContainerCall(r.url)).map((r) => ({ ...r, url: redact(r.url) }));

  const done = (status: Status, category: string, message: string, summary = ""): Outcome => ({
    status: SKIP_CATEGORIES.has(category) ? "SKIPPED" : status,
    category,
    message: redact(message).slice(0, 600),
    durationS,
    summary,
    requests,
  });

  // Whatever else happened, a key sent in the clear is a failure.
  const leaked = requests.filter((r) => r.carriesKey && r.url.startsWith("http:"));
  if (leaked.length) return done("FAIL", "key-over-http", `API key sent over plain http to ${leaked.map((r) => new URL(r.url).host).join(", ")}`);
  if (rec.value === "timeout") return done("FAIL", "timeout", `no reply within ${timeoutMs / 1000}s`);
  if (rec.error) return done("FAIL", "other", `tool call threw: ${(rec.error as Error).message}`);

  const res = rec.value as { isError?: boolean; content?: { text?: string }[]; structuredContent?: Record<string, any> };
  const text = res.content?.map((x) => x.text ?? "").join("\n") ?? "";

  if (res.isError) {
    const category = classifyError(text, requests);
    if (c.expect === "reject" && !SKIP_CATEGORIES.has(category)) return done("PASS", "", `refused as expected: ${text}`);
    if (category === "empty") return ignoredCheck(c, requests) ?? done("PASS-EMPTY", "", text);
    return done("FAIL", category, text);
  }
  if (c.expect === "reject") return done("FAIL", "accepted-invalid", "the request should have been refused but returned data");
  const { empty, summary } = await describeResult(h, res.structuredContent ?? {});
  return ignoredCheck(c, requests, summary) ?? done(empty ? "PASS-EMPTY" : "PASS", "", "", summary);

  // A pass only counts if every param actually reached the upstream request: an adapter
  // that drops a param it was given returns data for a different question.
  function ignoredCheck(c: Case, requests: RequestRecord[], summary = ""): Outcome | null {
    const dropped = paramsNotSent(c, requests);
    return dropped.length
      ? done("FAIL", "param-ignored", `accepted but never sent upstream: ${dropped.join(", ")}`, summary)
      : null;
  }
}

/** Requests to the geo-transform container (GEO_CONTAINER_URL, default localhost:8808). */
function isContainerCall(url: string): boolean {
  try {
    return new URL(url).host === new URL(process.env.GEO_CONTAINER_URL ?? "http://localhost:8808").host;
  } catch {
    return false;
  }
}

function paramsNotSent(c: Case, requests: RequestRecord[]): string[] {
  // No upstream request at all: the answer came from a cache (gridded files), so there is
  // nothing to check the params against.
  if (requests.length === 0) return [];
  // Part of the answer came from the gridded cache: the file's params may be applied locally
  // (a point, a window) or sit in a URL fetched earlier, so the live requests can't show them.
  if (requests.some((r) => r.method === "CACHE")) return [];
  const decode = (s: string) => {
    try {
      return decodeURIComponent(s.replace(/\+/g, " "));
    } catch {
      return s;
    }
  };
  const sent = requests.map((r) => `${decode(r.url)} ${r.body ?? ""}`).join(" ").toLowerCase();
  return Object.entries(c.params)
    .filter(([k]) => !c.noEcho.includes(k))
    .filter(([k, v]) => (Array.isArray(v) ? v : [v]).some((x) => !sent.includes((c.sentAs[k]?.[String(x)] ?? String(x)).toLowerCase())))
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(",") : v}`);
}

/**
 * Run a case, retrying once when the vendor answered 5xx or the network failed. A 5xx
 * that repeats is not assumed to be an outage: a malformed request (NOAA's doubled `?`)
 * also earns a 500, so a persistent one fails as `http-5xx` instead of being skipped.
 */
export async function runCaseWithRetry(h: Harness, c: Case, timeoutMs: number, retryDelayMs = 5000): Promise<Outcome> {
  const first = await runCase(h, c, timeoutMs);
  if (first.category !== "upstream-5xx" && first.category !== "network") return first;
  await new Promise((r) => setTimeout(r, retryDelayMs));
  const second = await runCase(h, c, timeoutMs);
  const durationS = first.durationS + second.durationS;
  if (second.category === "upstream-5xx") {
    return { ...second, status: "FAIL", category: "http-5xx", message: `5xx on retry too: ${second.message}`, durationS };
  }
  return { ...second, durationS, requests: [...first.requests, ...second.requests] };
}

function classifyError(text: string, recorded: RequestRecord[]): string {
  // Classified from the vendor's real answers; cache hits (method CACHE) aren't requests.
  const requests = recorded.filter((r) => r.method !== "CACHE");
  if (/Request rejected by catalog/.test(text)) return "catalog-rejected";
  if (/not executable in v1|not actually wired/.test(text)) return "not-executable";
  if (/requires an API key, which is not configured/.test(text)) return "no-key";
  if (/requires an API key but its header\/param name is unknown/.test(text)) return "key-not-injectable";
  if (/is an API key — do not pass/.test(text)) return "catalog-rejected";
  if (/timeout|timed out|aborted/i.test(text) && !requests.some((r) => r.status)) return "timeout";

  const last = requests.at(-1);
  if (!last) return "adapter-rejected"; // our code refused before any request went out
  if (last.status === undefined) return /abort|timeout/i.test(last.error ?? "") ? "timeout" : "network";
  if (last.status === 429) return "rate-limited";
  if (last.status === 401 || last.status === 403) return "auth";
  if (last.status >= 500) return "upstream-5xx";
  if (last.status >= 400) return "http-4xx";
  // Upstream answered 2xx/3xx but the tool still errored.
  if (/no data|no rows|empty series|returned no data|no features/i.test(text)) return "empty";
  if (/instead of data|service exception|fault/i.test(text)) return "upstream-error-body";
  if (/parse|unexpected token|not valid json|invalid json/i.test(text)) return "parse-error";
  return "other";
}

/** Size up a stored result by reading the artifact back: is anything actually there? */
async function describeResult(h: Harness, sc: Record<string, any>): Promise<{ empty: boolean; summary: string }> {
  if (sc.kind === "inline") return sizeOf("inline", sc.value);
  const d = sc.descriptor;
  if (!d?.handle) return { empty: true, summary: "no handle in reply" };
  if (d.kind === "raster" || d.dtype?.startsWith("image/") || d.dtype === "application/x-netcdf") {
    const bytes = d.summary?.bytes ?? d.preview?.bytes ?? 0;
    return { empty: bytes === 0, summary: JSON.stringify({ kind: d.kind, dtype: d.dtype, bytes }) };
  }
  let payload: unknown;
  try {
    payload = await h.ctx.get(d.handle);
  } catch (e) {
    return { empty: false, summary: JSON.stringify({ kind: d.kind, dtype: d.dtype, readError: (e as Error).message.slice(0, 80) }) };
  }
  return sizeOf(d.kind, payload, d.units);
}

/** Keys vendors put their records under. */
const RECORD_KEYS = ["features", "items", "results", "records", "data", "layers", "timeSeries", "timeseries", "observations", "stations"];

/** Record arrays at the top level of an object, or one level down (NWIS's value.timeSeries). */
function containerArrays(o: object): [string, unknown[]][] {
  const direct = RECORD_KEYS.filter((k) => Array.isArray((o as any)[k])).map((k) => [k, (o as any)[k]] as [string, unknown[]]);
  if (direct.length) return direct;
  for (const v of Object.values(o)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const nested = RECORD_KEYS.filter((k) => Array.isArray((v as any)[k])).map((k) => [k, (v as any)[k]] as [string, unknown[]]);
      if (nested.length) return nested;
    }
  }
  return [];
}

function sizeOf(kind: string, payload: unknown, units?: string): { empty: boolean; summary: string } {
  let n: number;
  let unit: string;
  if (Buffer.isBuffer(payload)) {
    n = payload.length;
    unit = "bytes";
  } else if (Array.isArray(payload)) {
    n = payload.length;
    unit = kind === "timeseries" ? "points" : "rows";
  } else if (payload && typeof payload === "object" && containerArrays(payload).length) {
    // Envelopes ({meta, items: []}, {value: {timeSeries: []}}) are empty when their
    // record arrays are, however many other keys they carry.
    const found = containerArrays(payload);
    n = found.reduce((sum, [, a]) => sum + a.length, 0);
    unit = found.map(([k]) => k).join("+");
  } else if (typeof payload === "string") {
    n = payload.trim().length;
    unit = "chars";
  } else if (payload && typeof payload === "object") {
    n = Object.keys(payload).length;
    unit = "keys";
  } else {
    n = 0;
    unit = "values";
  }
  return { empty: n === 0, summary: JSON.stringify({ kind, [unit]: n, ...(units ? { units } : {}) }) };
}
