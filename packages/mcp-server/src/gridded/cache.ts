// Download cache for gridded retrieval. Gridded files are large and many are immutable
// archives (a HRRR run, a PRISM day, an AORC year), and some vendors meter downloads
// (PRISM blocks a file fetched more than twice in a Pacific calendar day). So each download — a whole file
// or one byte range — is kept on the blob volume the transform container mounts, keyed by
// URL + range, and reused. Files the vendor may still revise (a "latest" product, a
// provisional grid) pass a TTL.

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { sharedBlobRoot } from "../context.ts";

const CACHE_DIR = "_gridded_cache";

export interface CachedFile {
  /** Path relative to the shared blob root — what the container takes as an input ref. */
  ref: string;
  /** Absolute path on this host. */
  path: string;
  bytes: Buffer;
  /** True when served from the cache without a request. */
  hit: boolean;
}

export interface FetchOptions {
  /** Inclusive byte range [start, end]; end omitted = to the end of the file. */
  range?: [number, number?];
  /** Re-download when the cached copy is older than this. Default: never (immutable). */
  ttlMs?: number;
  headers?: Record<string, string>;
  /** Store the gunzipped bytes (MRMS ships .grib2.gz). */
  gunzip?: boolean;
  /** File extension for the cached copy, so formats are recognizable on disk. */
  ext?: string;
  timeoutMs?: number;
  /** Check a fresh download before it's cached: return a message to reject it (a vendor
   *  error page or quota notice served with a 2xx), null to keep it. */
  validate?: (bytes: Buffer) => string | null;
}

/** Cache cap, in MB (HYDRO_GRIDDED_CACHE_MB, default 4096). Least recently used files go first. */
const capBytes = (): number => Number(process.env.HYDRO_GRIDDED_CACHE_MB ?? 4096) * 1024 * 1024;

function locate(url: string, opts: FetchOptions): { ref: string; path: string } {
  const key = createHash("sha256").update(`${url}|${opts.range?.join("-") ?? ""}|${opts.gunzip ? "gz" : ""}`).digest("hex").slice(0, 32);
  const ref = `${CACHE_DIR}/${key}${opts.ext ?? ".bin"}`;
  return { ref, path: join(sharedBlobRoot(), ref) };
}

/** The cached copy, if there is a fresh one, without any request. Marks it used. */
let onHit: ((url: string) => void) | undefined;
/** Be told the URL of every answer served from the cache instead of fetched. The live sweep
 *  records these beside real requests, so a cached file still shows what was asked for. */
export function observeCacheHits(fn: ((url: string) => void) | undefined): void {
  onHit = fn;
}

export async function cachedFile(url: string, opts: FetchOptions = {}): Promise<CachedFile | null> {
  const { ref, path } = locate(url, opts);
  try {
    const st = await stat(path);
    if (opts.ttlMs !== undefined && Date.now() - st.mtimeMs >= opts.ttlMs) return null;
    // Access time drives eviction; modification time (the TTL) is left alone.
    await utimes(path, new Date(), st.mtime).catch(() => {});
    const bytes = await readFile(path);
    onHit?.(url);
    return { ref, path, bytes, hit: true };
  } catch {
    return null;
  }
}

/** Fetch `url` (or a byte range of it) through the cache. Throws on a non-2xx answer,
 *  or when `validate` rejects the body (which is then not cached). */
export async function fetchCached(url: string, opts: FetchOptions = {}): Promise<CachedFile> {
  const cached = await cachedFile(url, opts);
  if (cached) return cached;
  const { ref, path } = locate(url, opts);

  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.range) headers.Range = `bytes=${opts.range[0]}-${opts.range[1] ?? ""}`;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000) });
  if (res.status === 404) throw new Error(`not found (HTTP 404): ${url}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}: ${(await res.text()).replace(/\s+/g, " ").slice(0, 160)}`);
  if (opts.range && res.status !== 206) throw new Error(`server ignored the byte range for ${url} (HTTP ${res.status})`);
  let bytes = Buffer.from(await res.arrayBuffer());
  if (opts.gunzip) bytes = gunzipSync(bytes);
  const rejected = opts.validate?.(bytes);
  if (rejected) throw new Error(rejected);

  // Write then rename, so a concurrent reader never sees a partial file.
  await mkdir(join(sharedBlobRoot(), CACHE_DIR), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, bytes);
  await rename(tmp, path);
  await evict();
  return { ref, path, bytes, hit: false };
}

let lastEvict = 0;
/** Keep the cache under its cap by deleting the least recently used files (at most one
 *  scan a minute). Subfolders (e.g. CDS job records) are left alone. */
async function evict(): Promise<void> {
  if (Date.now() - lastEvict < 60_000) return;
  lastEvict = Date.now();
  const dir = join(sharedBlobRoot(), CACHE_DIR);
  const files: { path: string; size: number; used: number }[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (!e.isFile() || e.name.endsWith(".tmp")) continue;
    const st = await stat(join(dir, e.name)).catch(() => null);
    if (st) files.push({ path: join(dir, e.name), size: st.size, used: Math.max(st.atimeMs, st.mtimeMs) });
  }
  let total = files.reduce((n, f) => n + f.size, 0);
  for (const f of files.sort((a, b) => a.used - b.used)) {
    if (total <= capBytes()) break;
    await rm(f.path, { force: true });
    total -= f.size;
  }
}
