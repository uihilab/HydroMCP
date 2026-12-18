// What a failed retrieval means for the caller: whether its params are wrong
// (fix the request), nothing matched (check dates, site, area), or the vendor failed (don't
// touch the params: retry later or use another source). A model left with a bare upstream
// message tends to rewrite a request that was fine, or give up on one that needed a small fix.
// Every adapter writes the vendor's HTTP status into its error ("… -> HTTP 404: …"), so the
// kind is read from the message.

export type FailureKind = "request" | "no-data" | "rate-limited" | "auth" | "denied" | "upstream" | "timeout" | "network" | "unknown";

/** The kind of failure an error message describes. */
export function classifyFailure(message: string): FailureKind {
  const status = Number(/\bHTTP (\d{3})\b/.exec(message)?.[1] ?? NaN);
  if (/more than one request may bring back|over the cap|over \d+ MB/i.test(message)) return "request";
  if (status === 429 || /rate limit|too many requests/i.test(message)) return "rate-limited";
  if (status === 401 || status === 403 || /licen[cs]e|not authori[sz]ed|invalid (api )?key|forbidden/i.test(message)) return "auth";
  if (status === 204 || /no data|0 records|no records|no rows|no features|empty (series|result)|nothing (matched|found)/i.test(message)) return "no-data";
  if (status >= 500 || /service unavailable|bad gateway|internal server error|temporarily/i.test(message)) return "upstream";
  if (status >= 400) return "request";
  if (/timed? ?out|timeout|aborted/i.test(message)) return "timeout";
  if (/fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|network|certificate/i.test(message)) return "network";
  // Our own refusals before sending (a param rule, a malformed value) and vendor errors in a
  // 2xx body are the request's to fix.
  if (/\bneed(s|ed)?\b|\btogether\b|\btakes only\b|has no param|must be|not allowed|invalid|instead of data|fault|refus|not available|available (models|values|options)|is not one of|not a valid|unknown|unsupported/i.test(message)) return "request";
  return "unknown";
}

export interface FailureContext {
  source: string;
  datatype: string;
  /** The env var that raises the source's rate limit or holds its key, when it has one. */
  keyEnvVar?: string | null;
  /** A known-good call for the datatype (describe_datasource's example). */
  exampleCall?: string | null;
  /** The datatype's span as shown to the caller ("1940-01-01 → ~5 days ago"). */
  period?: string | null;
  /** Anything found about this request (a retired code, dates partly outside the span). */
  findings?: string[];
  /** The datatype's own lookup after the failure (what the gauge records, …). */
  diagnosis?: string | null;
}

/** The wait a reply's Retry-After header states (seconds, or an HTTP date), else null. */
export function retryAfterSeconds(headers: Headers, now = Date.now()): number | null {
  const after = headers.get("retry-after")?.trim();
  if (!after) return null;
  const seconds = /^\d+$/.test(after) ? Number(after) : Math.ceil((Date.parse(after) - now) / 1000);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/**
 * What a rate-limited response says about the wait and the allowance, as a sentence for the
 * error message ("" when it says nothing). Reads Retry-After (seconds or an HTTP date) and the
 * X-RateLimit-* / RateLimit-* headers that api.data.gov and other gateways send.
 */
export function rateLimitNote(headers: Headers, now = Date.now()): string {
  const parts: string[] = [];
  const after = retryAfterSeconds(headers, now);
  if (after !== null) parts.push(`retry after ${after} s`);
  const limit = headers.get("x-ratelimit-limit") ?? headers.get("ratelimit-limit");
  const left = headers.get("x-ratelimit-remaining") ?? headers.get("ratelimit-remaining");
  const reset = headers.get("x-ratelimit-reset") ?? headers.get("ratelimit-reset");
  if (limit) parts.push(`allowance ${limit.trim()} requests per window`);
  if (left) parts.push(`${left.trim()} left`);
  if (reset && after === null) parts.push(`reset value ${reset.trim()}`);
  return parts.length ? ` The source's reply states: ${parts.join(", ")}.` : "";
}

const LABEL: Record<FailureKind, string> = {
  request: "the source rejected the request",
  "no-data": "the request was valid but nothing matched",
  "rate-limited": "rate-limited by the source",
  auth: "the source refused the API key",
  denied: "the source refused access",
  upstream: "the source's server failed",
  timeout: "the source didn't answer in time",
  network: "the source couldn't be reached",
  unknown: "retrieval failed",
};

/** A datatype's example request as a whole call to copy. */
export function callText(source: string, datatype: string, example: string): string {
  return `retrieve_data(source="${source}", datatype="${datatype}", params=${example})`;
}

/** The failure as the tool reports it: what happened, the vendor's words, and what to do. */
export function explainFailure(message: string, ctx: FailureContext): string {
  // A 401/403 from a source that takes no key isn't about a key: the vendor blocks this
  // network, or the service moved behind a login.
  const read = classifyFailure(message);
  const kind: FailureKind = read === "auth" && !ctx.keyEnvVar ? "denied" : read;
  const example = ctx.exampleCall ? ` Compare with a known-good call: ${ctx.exampleCall}` : "";
  const todo: Record<FailureKind, string> = {
    request:
      `Fix the params, not the source: the message above names the problem. ` +
      `describe_datasource("${ctx.source}", "${ctx.datatype}") gives each param's rules.${example}`,
    "no-data": ctx.diagnosis
      ? `Change the request to what the source has (above).${example}`
      : `Check that ${[
        ctx.period ? `the dates fall inside the datatype's span (${ctx.period})` : "the dates are ones the source has",
        "the site or area measures this variable (a gauge may not carry every parameter)",
        "an area or point isn't outside the source's coverage",
      ].join(", ")}.${example}`,
    "rate-limited":
      `Not a problem with the params: don't change them. The source counts requests, so further calls to ${ctx.source} fail until its window resets ` +
      `(the wait is above when the source states one). Meanwhile work from the handles already retrieved, or use find_datasource for another source of ` +
      `the same variable. When calls resume, send fewer: describe_datasource("${ctx.source}", "${ctx.datatype}") shows which params take a list of sites ` +
      `or a whole period in one call.${ctx.keyEnvVar ? ` ${ctx.keyEnvVar} on the server sets the key that decides the allowance.` : ""}`,
    auth: `Not a problem with the params. ${ctx.keyEnvVar ? `Check ${ctx.keyEnvVar} on the server: ` : "The server's key "}may be missing, expired, or without access to this dataset (some need a license accepted on the vendor's site).`,
    denied: `Not a problem with the params, and this source takes no key: it refuses requests from this server (a network block, or the service now needs a login). Use find_datasource for another source of the same variable.`,
    upstream: `Not a problem with the params: don't change them. Retry later, or find_datasource for another source of the same variable.`,
    timeout: `Retry once; if the request is large, narrow it (a shorter window, a smaller area, fewer variables). Otherwise find_datasource for another source.`,
    network: `Not a problem with the params. Retry later, or find_datasource for another source.`,
    unknown: `describe_datasource("${ctx.source}", "${ctx.datatype}") gives each param's rules.${example}`,
  };
  const found = (ctx.diagnosis ? `\nThe source says: ${ctx.diagnosis}` : "") + (ctx.findings?.length ? `\nAlso: ${ctx.findings.join(" ")}` : "");
  return `Retrieval failed (${LABEL[kind]}): ${message}${found}\nWhat to do: ${todo[kind]}`;
}
