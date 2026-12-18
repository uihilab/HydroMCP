// Outbound HTTP instrumentation for the sweep. Every retriever (native adapters and
// HydroLang alike) calls the global fetch, so wrapping it here lets the sweep:
//   - record each upstream request (URL, status, time) against the case that made it,
//     via AsyncLocalStorage, so failures are classified from the real HTTP status
//     rather than from each adapter's differently worded error message;
//   - throttle per host, so concurrent cases stay inside each vendor's stated limits.

import { AsyncLocalStorage } from "node:async_hooks";
import type { HostLimit } from "./spec.ts";
import { observeCacheHits } from "../../src/gridded/cache.ts";

export interface RequestRecord {
  method: string;
  url: string;
  status?: number;
  /** Request body, when it is text (SOAP envelopes, form posts). */
  body?: string;
  /** A configured API key went out with this request (URL, header or body). */
  carriesKey?: boolean;
  /** Set when fetch itself threw (DNS, reset, abort/timeout). */
  error?: string;
  ms: number;
}

const current = new AsyncLocalStorage<RequestRecord[]>();

/** Time each case's requests spent queued for a host slot, by the case's request list. */
const queued = new WeakMap<RequestRecord[], number>();

/** How long the case recording into `requests` has waited for host slots so far (ms). */
export function queuedMs(requests: RequestRecord[]): number {
  return queued.get(requests) ?? 0;
}

/** Run `fn` with its outbound requests recorded into `requests` (returned as well), which
 *  the caller may pass in to watch the case while it runs. */
export async function recording<T>(
  fn: () => Promise<T>,
  requests: RequestRecord[] = []
): Promise<{ value?: T; error?: unknown; requests: RequestRecord[] }> {
  try {
    const value = await current.run(requests, fn);
    return { value, requests };
  } catch (error) {
    return { error, requests };
  }
}

const DEFAULT_LIMIT: Omit<HostLimit, "host"> = { concurrency: 2, minIntervalMs: 250, basis: "default politeness" };

class HostGate {
  private inFlight = 0;
  private nextStart = 0;
  private readonly waiters: (() => void)[] = [];
  private readonly limit: Omit<HostLimit, "host">;
  constructor(limit: Omit<HostLimit, "host">) {
    this.limit = limit;
  }

  async acquire(): Promise<void> {
    while (this.inFlight >= this.limit.concurrency) {
      await new Promise<void>((r) => this.waiters.push(r));
    }
    this.inFlight++;
    // Reserve a start slot at least minIntervalMs after the previous one.
    const now = Date.now();
    const start = Math.max(now, this.nextStart);
    this.nextStart = start + this.limit.minIntervalMs;
    if (start > now) await new Promise((r) => setTimeout(r, start - now));
  }

  release(): void {
    this.inFlight--;
    this.waiters.shift()?.();
  }
}

const limits = new Map<string, Omit<HostLimit, "host">>();
const gates = new Map<string, HostGate>();

/** Register vendor limits (from the specs) before any request goes out. */
export function setHostLimits(hs: HostLimit[]): void {
  for (const h of hs) limits.set(h.host, h);
}

function gateFor(host: string): HostGate {
  let g = gates.get(host);
  if (!g) {
    g = new HostGate(limits.get(host) ?? DEFAULT_LIMIT);
    gates.set(host, g);
  }
  return g;
}

/** Values that must never reach a report (API keys injected into URLs). */
const secrets: string[] = [];
export function redactValues(values: (string | undefined)[]): void {
  for (const v of values) if (v && v.length >= 6) secrets.push(v);
}
function containsSecret(...texts: string[]): boolean {
  return secrets.some((v) => texts.some((t) => t.includes(v) || t.includes(encodeURIComponent(v))));
}

export function redact(s: string): string {
  let out = s;
  for (const v of secrets) {
    out = out.split(v).join("<key>");
    out = out.split(encodeURIComponent(v)).join("<key>");
  }
  return out;
}

/** Wrap the global fetch. Call after any other fetch wrappers (User-Agent). Answers the
 *  gridded cache serves are recorded too (method CACHE), so a case whose file came from
 *  the cache still shows the URL it asked for. */
export function installSweepFetch(): void {
  observeCacheHits((url) => current.getStore()?.push({ method: "CACHE", url, status: 200, ms: 0 }));
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    let host = "";
    try {
      host = new URL(url).host;
    } catch {
      /* relative/invalid URL: let fetch raise its own error */
    }
    const gate = gateFor(host);
    const tq = Date.now();
    await gate.acquire();
    const store = current.getStore();
    if (store) queued.set(store, queuedMs(store) + (Date.now() - tq));
    // Time spent queued for the host is the sweep's politeness, not the request's: when the
    // caller's timeout ran out while it waited, send it with a fresh one instead.
    if (init?.signal?.aborted && (init.signal.reason as Error | undefined)?.name === "TimeoutError") {
      init = { ...init, signal: AbortSignal.timeout(60_000) };
    }
    const rec: RequestRecord = { method, url, ms: 0 };
    if (typeof init?.body === "string") rec.body = init.body.slice(0, 4000);
    else if (init?.body instanceof URLSearchParams) rec.body = init.body.toString();
    const headers = new Headers((init?.headers ?? (input instanceof Request ? input.headers : undefined)) as HeadersInit | undefined);
    rec.carriesKey = containsSecret(url, [...headers.values()].join(" "), rec.body ?? "");
    current.getStore()?.push(rec);
    const t0 = Date.now();
    try {
      const res = await orig(input, init);
      rec.status = res.status;
      return res;
    } catch (e) {
      rec.error = (e as Error).cause ? `${(e as Error).message}: ${String(((e as Error).cause as Error).message ?? (e as Error).cause)}` : (e as Error).message;
      throw e;
    } finally {
      rec.ms = Date.now() - t0;
      gate.release();
    }
  }) as typeof fetch;
}
