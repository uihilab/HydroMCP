// HTTP reads for the remote cloud-native ops (ops/remote.mjs): whole objects or byte
// ranges from public object stores, fetched only when a selection needs them.
//
//   - Host allowlist (HYDRO_REMOTE_HOSTS): these ops take a URL as a param, so without
//     one the container would fetch anything it is handed. https only; plain http only
//     for a loopback host that is itself allowlisted (the tests' local server).
//   - Bounded concurrency (HYDRO_REMOTE_CONCURRENCY) and one retry on 5xx/network.
//   - An on-disk cache of fetched chunks on the shared blob volume, so a second read of
//     the same archive chunk is a file read; bounded by HYDRO_REMOTE_CACHE_MAX_MB with
//     oldest-first eviction. Callers pass a TTL for objects the vendor may still revise.
//   - Per-call accounting (requests, bytes, cache hits) via AsyncLocalStorage, which the
//     ops put in their summaries so the host can say what a retrieval cost.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { BLOB_ROOT } from "../blobs.mjs";

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const cacheDir = () => process.env.HYDRO_REMOTE_CACHE_DIR ?? join(BLOB_ROOT, "_gridded_cache", "remote");
const cacheMaxBytes = () => envInt("HYDRO_REMOTE_CACHE_MAX_MB", 4096) * 1024 * 1024;
const timeoutMs = () => envInt("HYDRO_REMOTE_TIMEOUT_MS", 60_000);
// Amazon's buckets, and NOAA's operational code tree, which holds the National Water Model's
// domain files (the nwm source's static fields).
const allowedHosts = () =>
  (process.env.HYDRO_REMOTE_HOSTS ?? "*.amazonaws.com,www.nco.ncep.noaa.gov").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

// ── allowlist ──────────────────────────────────────────────────────────────────────

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Throw unless `url` may be fetched: an allowlisted host over https (or loopback http). */
export function assertAllowed(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`not a valid URL: ${String(url).slice(0, 200)}`);
  }
  const host = u.hostname.toLowerCase();
  const ok = allowedHosts().some((p) => (p.startsWith("*.") ? host.endsWith(p.slice(1)) : host === p));
  if (!ok) throw new Error(`host '${host}' is not in HYDRO_REMOTE_HOSTS (${allowedHosts().join(", ")})`);
  if (u.protocol === "https:") return;
  if (u.protocol === "http:" && LOOPBACK.has(host)) return;
  throw new Error(`only https URLs are read (got ${u.protocol}//${host})`);
}

// ── accounting ─────────────────────────────────────────────────────────────────────

const stats = new AsyncLocalStorage();

/** Run `fn` with its remote reads counted; returns [result, { requests, bytes, cacheHits, files }]. */
export async function withStats(fn) {
  const s = { requests: 0, bytes: 0, cacheHits: 0, files: 0 };
  const value = await stats.run(s, fn);
  return [value, s];
}

/** Count a read done outside httpGet (GDAL /vsicurl opens). */
export function countFileOpen() {
  const s = stats.getStore();
  if (s) s.files++;
}

// ── concurrency ────────────────────────────────────────────────────────────────────

let inFlight = 0;
const waiters = [];
async function acquire() {
  while (inFlight >= envInt("HYDRO_REMOTE_CONCURRENCY", 8)) await new Promise((r) => waiters.push(r));
  inFlight++;
}
function release() {
  inFlight--;
  waiters.shift()?.();
}

// ── disk cache ─────────────────────────────────────────────────────────────────────

const keyOf = (url, range) => createHash("sha256").update(`${url}|${range ? range.join("-") : ""}`).digest("hex").slice(0, 40);

let writesSinceSweep = 0;
async function evictIfNeeded() {
  if (++writesSinceSweep < 25) return;
  writesSinceSweep = 0;
  const dir = cacheDir();
  const files = [];
  let total = 0;
  for (const name of await readdir(dir).catch(() => [])) {
    if (name.endsWith(".tmp")) continue;
    const st = await stat(join(dir, name)).catch(() => null);
    if (!st) continue;
    files.push({ name, size: st.size, mtime: st.mtimeMs });
    total += st.size;
  }
  const max = cacheMaxBytes();
  if (total <= max) return;
  files.sort((a, b) => a.mtime - b.mtime);
  for (const f of files) {
    if (total <= max * 0.8) break;
    await rm(join(dir, f.name), { force: true });
    total -= f.size;
  }
}

async function cacheRead(key, ttlMs) {
  const path = join(cacheDir(), `${key}.bin`);
  try {
    const st = await stat(path);
    if (ttlMs !== undefined && Date.now() - st.mtimeMs > ttlMs) return null;
    return new Uint8Array(await readFile(path));
  } catch {
    return null;
  }
}

async function cacheWrite(key, bytes) {
  const dir = cacheDir();
  const path = join(dir, `${key}.bin`);
  try {
    await mkdir(dir, { recursive: true });
    const tmp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, path);
    await evictIfNeeded();
  } catch {
    /* a cache that can't be written only costs a re-fetch */
  }
}

// ── fetch ──────────────────────────────────────────────────────────────────────────

/**
 * GET `url` (or the inclusive byte `range` [start, end] of it). Returns the bytes, or
 * undefined when the object doesn't exist (404 — a Zarr chunk that was never written is
 * all fill value). Throws on any other failure, naming the URL and status.
 *
 * `cache`: keep the bytes on disk and reuse them (default true); `ttlMs`: treat a cached
 * copy older than this as stale (default: never — archives are immutable).
 */
export async function httpGet(url, { range, cache = true, ttlMs } = {}) {
  assertAllowed(url);
  const s = stats.getStore();
  const key = keyOf(url, range);
  if (cache) {
    const hit = await cacheRead(key, ttlMs);
    if (hit) {
      if (s) s.cacheHits++;
      return hit;
    }
  }
  const headers = range ? { Range: `bytes=${range[0]}-${range[1]}` } : {};
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1000));
    await acquire();
    let res;
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs()) });
      if (s) s.requests++;
      if (res.status === 404) {
        await res.body?.cancel();
        return undefined;
      }
      if (res.status >= 500) {
        lastErr = new Error(`HTTP ${res.status} from ${url}`);
        await res.body?.cancel();
        continue;
      }
      if (!res.ok) {
        const text = (await res.text()).replace(/\s+/g, " ").slice(0, 160);
        throw Object.assign(new Error(`HTTP ${res.status} from ${url}: ${text}`), { fatal: true });
      }
      if (range && res.status !== 206) throw Object.assign(new Error(`server ignored the byte range for ${url}`), { fatal: true });
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (s) s.bytes += bytes.length;
      if (cache) await cacheWrite(key, bytes);
      return bytes;
    } catch (e) {
      if (e.fatal) throw e;
      lastErr = e.name === "TimeoutError" ? new Error(`timed out after ${timeoutMs()} ms reading ${url}`) : e;
    } finally {
      release();
    }
  }
  throw lastErr;
}

/** HEAD `url`: { bytes, lastModified } or null when it doesn't exist. */
export async function httpHead(url) {
  assertAllowed(url);
  await acquire();
  try {
    const res = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs()) });
    const s = stats.getStore();
    if (s) s.requests++;
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status} from HEAD ${url}`);
    const len = Number(res.headers.get("content-length"));
    return { bytes: Number.isFinite(len) ? len : null, lastModified: res.headers.get("last-modified") };
  } finally {
    release();
  }
}
