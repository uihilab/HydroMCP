// Guards on retrieve_data for what a careless or weaker client sends:
// a configured API key pasted into an ordinary param, the same failing request retried in a
// loop, a source's allowance already spent, and params in a slightly wrong form that can be read
// without guessing.
// Until 2026-11-23 a fixed cap stood here: a session's 121st retrieval in 10 minutes was refused
// (HYDRO_MAX_CALLS_PER_10MIN), whatever the source allowed. The limit is now the source's own
// (allowanceHold, noteAllowance below).

import { retryAfterSeconds } from "./failure.ts";

/** Configured key values (HYDRO_KEY_*), by env var, long enough to test for safely. */
function configuredKeys(): [string, string][] {
  return Object.entries(process.env)
    .filter(([k, v]) => k.startsWith("HYDRO_KEY_") && typeof v === "string" && v.trim().length >= 8)
    .map(([k, v]) => [k, v!.trim()]);
}

/** The env var whose key a param value carries, if any (the value is never echoed). */
export function keyInParams(params: Record<string, unknown>): { param: string; envVar: string } | null {
  const keys = configuredKeys();
  if (!keys.length) return null;
  for (const [name, v] of Object.entries(params)) {
    const text = typeof v === "string" ? v : JSON.stringify(v);
    for (const [envVar, key] of keys) if (text.includes(key)) return { param: name, envVar };
  }
  return null;
}

// --- repeated failures (per server process; enough for one client's session) ---------------

const failures = new Map<string, { count: number; last: string }>();

/** A request's identity: session, source, datatype and params (key order ignored). */
export function requestKey(session: string | undefined, source: string, datatype: string, params: Record<string, unknown>): string {
  const sorted = Object.fromEntries(Object.keys(params).sort().map((k) => [k, params[k]]));
  return JSON.stringify([session ?? "", source, datatype, sorted]);
}

/** Refusal when this exact request has already failed 3 times, else null. */
export function repeatedFailure(key: string): string | null {
  const f = failures.get(key);
  const limit = Number(process.env.HYDRO_MAX_REPEAT_FAILURES) > 0 ? Number(process.env.HYDRO_MAX_REPEAT_FAILURES) : 3;
  if (!f || f.count < limit) return null;
  return (
    `This exact request has failed ${f.count} times (last: ${f.last.slice(0, 200)}). Don't send it again unchanged: ` +
    `change the params as the error said, pick another datatype or source (find_datasource), or tell the user it isn't available.`
  );
}

export function recordFailure(key: string, message: string): void {
  const f = failures.get(key) ?? { count: 0, last: "" };
  failures.set(key, { count: f.count + 1, last: message });
  if (failures.size > 5000) failures.delete(failures.keys().next().value!);
}

export function recordSuccess(key: string): void {
  failures.delete(key);
}

// --- a source's own allowance (per server process) ------------------------------------------
// api.data.gov gateways, the USGS Water Data API among them, state the hourly allowance and what
// is left of it on each reply (X-RateLimit-Limit, X-RateLimit-Remaining). An adapter reports each
// reply here (noteAllowance) and asks before each request (allowanceHold). Once the source says
// none are left, requests are held here for the wait it names (Retry-After), or HOLD_MS when it
// names none; the next one after that goes out and reads the allowance again. The allowance
// belongs to the key, so what other processes spend shows up in the same header. Until a reply
// has stated what is left, requests are counted here against the adapter's `fallback` per hour.

const HOUR_MS = 60 * 60_000;
const HOLD_MS = 60_000;

interface Allowance {
  limit: number | null;
  remaining: number | null;
  holdUntil: number;
  /** Send times in the last hour, kept only while the source has stated no allowance. */
  sent: number[];
}
const allowances = new Map<string, Allowance>();

function allowanceOf(source: string): Allowance {
  let a = allowances.get(source);
  if (!a) allowances.set(source, (a = { limit: null, remaining: null, holdUntil: 0, sent: [] }));
  return a;
}

/** Why a request to `source` is not sent now, else null (and the request is counted). */
export function allowanceHold(source: string, fallback: number, now = Date.now()): string | null {
  const a = allowanceOf(source);
  if (now < a.holdUntil) {
    const wait = Math.ceil((a.holdUntil - now) / 1000);
    const stated = a.limit !== null ? `the source allows this server ${a.limit} requests per hour and none are left` : `the source refused the last request as over its rate limit`;
    return `${stated}; this server holds ${source} requests for another ${wait} s, then sends the next one to read the allowance again`;
  }
  if (a.remaining === null) {
    a.sent = a.sent.filter((t) => now - t < HOUR_MS);
    if (a.sent.length >= fallback) {
      const wait = Math.ceil((a.sent[0]! + HOUR_MS - now) / 1000);
      return `the source has stated no allowance, and this server has sent ${a.sent.length} requests in the last hour, the limit it assumes (${fallback}); the next one can go out in ${wait} s`;
    }
    a.sent.push(now);
  }
  return null;
}

/** Record what a reply (of any status) says about the allowance. */
export function noteAllowance(source: string, status: number, headers: Headers, now = Date.now()): void {
  const a = allowanceOf(source);
  const num = (name: string): number | null => {
    const v = headers.get(name);
    return v !== null && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null;
  };
  const limit = num("x-ratelimit-limit");
  const remaining = num("x-ratelimit-remaining");
  if (limit !== null) a.limit = limit;
  if (remaining !== null) {
    a.remaining = remaining;
    a.sent = [];
  }
  if (status === 429 || remaining === 0) {
    const after = retryAfterSeconds(headers, now);
    a.holdUntil = now + (after !== null ? after * 1000 : HOLD_MS);
  }
}

/** Forget every source's allowance (tests). */
export function forgetAllowances(): void {
  allowances.clear();
}

// --- params in a readable wrong form -------------------------------------------------------

/**
 * Params as the catalog expects them, from forms a client often sends: the whole object
 * wrapped in another `params`, a list written as JSON text ("[1,2]"), an object param sent
 * as an object instead of JSON text. Returns what was changed, for the reply.
 */
export function normalizeParams(
  params: Record<string, unknown>,
  /** True for a value that is already right as text, e.g. CMA's "[start,end]" timeRange,
   *  which would otherwise read as a JSON list. */
  keepText: (name: string, value: string) => boolean = () => false
): { params: Record<string, unknown>; changes: string[] } {
  const changes: string[] = [];
  let p = params;
  const inner = p.params;
  if (Object.keys(p).length === 1 && inner && typeof inner === "object" && !Array.isArray(inner)) {
    p = inner as Record<string, unknown>;
    changes.push("unwrapped params nested inside params");
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) {
    if (typeof v === "string" && /^\s*\[.*\]\s*$/s.test(v) && !keepText(k, v)) {
      try {
        const arr = JSON.parse(v);
        if (Array.isArray(arr) && arr.every((x) => ["string", "number", "boolean"].includes(typeof x))) {
          out[k] = arr;
          changes.push(`read ${k} as a list`);
          continue;
        }
      } catch {
        /* not JSON: leave it as text */
      }
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = JSON.stringify(v);
      changes.push(`sent ${k} as JSON text`);
      continue;
    }
    out[k] = v;
  }
  return { params: out, changes };
}
