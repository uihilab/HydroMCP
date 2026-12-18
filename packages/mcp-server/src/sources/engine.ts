// The one executor for endpoint definitions (types.ts): builds the request a datatype's
// definition describes, sends it, and turns the response into a retriever result.
// Everything HydroLang's generic builder got wrong is a definition field here: path vs
// query params, repeated vs comma-joined arrays, vendor param names, Accept headers, where
// the key goes and which hosts may see it, two-step responses, and errors inside 2xx.

import type { RetrievedSeries } from "../retrievers/usgs.ts";
import type { RetrievalAuth } from "../retrievers/registry.ts";
import { toRetrievedSeries } from "../retrievers/hydrolang.ts";
import { readCapped } from "../lib/body.ts";
import { rateLimitNote } from "../lib/failure.ts";
import type { DatatypeDef, ParamDef, SourceDef } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 60_000;
/** Content types returned whole as bytes rather than decoded as text. */
const BINARY_CT = /(octet-stream|netcdf|grib|tiff|image\/|application\/zip|gzip|x-tar|zarr|x-hdf|hdf5|bufr|parquet|pdf|vnd\.google-earth|spreadsheetml|vnd\.ms-excel)/;

export interface BuiltRequest {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: string;
}

const present = (v: unknown): boolean =>
  v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);

const where = (dt: DatatypeDef, p: ParamDef): NonNullable<ParamDef["in"]> =>
  p.in ?? (dt.url.includes(`{${p.name}}`) || dt.url.includes(`{${p.name}?}`) ? "path" : "query");

/** A oneOf member (`a` or `a+b`) is given when every param in it is. */
const memberGiven = (member: string, params: Record<string, unknown>): boolean =>
  member.split("+").every((n) => present(params[n]));

function encodeValue(p: ParamDef, v: unknown, params: Record<string, unknown>): string[] {
  if (p.encode) return [p.encode(v, params)];
  const values = (Array.isArray(v) ? v : [v]).map(String);
  return p.array === "repeat" ? values : [values.join(",")];
}

/** Check the definition's either-or groups; the catalog can't express them per param. */
export function checkOneOf(source: string, dt: DatatypeDef, params: Record<string, unknown>): void {
  for (const g of dt.oneOf ?? []) {
    const given = g.params.filter((m) => memberGiven(m, params));
    if (given.length === 0) {
      throw new Error(`${source} ${dt.datatype} needs one of ${g.params.map((n) => `params.${n}`).join(" | ")} (${g.name}).`);
    }
    if (given.length > 1 && g.exclusive !== false) {
      throw new Error(`${source} ${dt.datatype} takes only one of ${g.params.join(" | ")} (${g.name}); got ${given.join(", ")}.`);
    }
  }
}

/** Build the request for a datatype from the caller's (catalog-validated) params. */
export function buildRequest(src: SourceDef, dt: DatatypeDef, params: Record<string, unknown>, auth?: RetrievalAuth): BuiltRequest {
  // Defaults first, so they fill slots and count for oneOf like caller-given values.
  const defaults = Object.fromEntries(dt.params.filter((p) => p.default !== undefined && !present(params[p.name])).map((p) => [p.name, p.default]));
  params = { ...defaults, ...params };
  checkOneOf(src.source, dt, params);
  const refused = dt.check?.(params);
  if (refused) throw new Error(`${src.source} ${dt.datatype}: ${refused}`);
  const byName = new Map(dt.params.map((p) => [p.name, p]));
  const query: [string, string][] = Object.entries(dt.fixed ?? {});
  const headers: Record<string, string> = { ...(dt.headers ?? {}) };
  const body: Record<string, unknown> = {};
  let url = dt.url;

  for (const name of Object.keys(params)) {
    if (!byName.has(name)) throw new Error(`${src.source} ${dt.datatype} has no param '${name}'.`);
  }
  // In the definition's order, so SOAP elements follow the WSDL's sequence.
  for (const p of dt.params) {
    const v = params[p.name];
    // A body param defaulting to "" is sent empty (HIS Central faults when a string
    // argument is missing from the SOAP body, even one it ignores).
    if (!present(v) && !(p.default === "" && where(dt, p) === "body")) continue;
    const wire = p.as ?? p.name;
    const values = encodeValue(p, v, params);
    switch (where(dt, p)) {
      case "path": {
        const value = values.map(encodeURIComponent).join(",");
        url = url.replaceAll(`{${p.name}}`, value).replaceAll(`{${p.name}?}`, value);
        break;
      }
      case "header":
        headers[wire] = values.join(",");
        break;
      case "body":
        // Keep the caller's types in a JSON body (numbers stay numbers); encode wins. An
        // object param arrives as JSON text (tool params are scalars/arrays) and goes as the object.
        setPath(body, wire, p.encode ? values[0] : p.type === "object" && typeof v === "string" ? parseObject(p.name, v) : v);
        break;
      default:
        for (const x of values) query.push([wire, x]);
    }
  }
  // Optional slots nobody filled go, with the separator before them.
  url = url.replace(/\/?{\w+\?}/g, "");
  const unfilled = [...url.matchAll(/{(\w+)}/g)].map((m) => m[1]);
  if (unfilled.length) {
    throw new Error(`${src.source} ${dt.datatype} needs ${unfilled.map((k) => `params.${k}`).join(", ")} (part of the request URL).`);
  }

  // The key goes only where the definition says, and only to its own https hosts.
  const host = new URL(url).hostname;
  const keyed =
    auth && src.auth && url.startsWith("https:") && src.auth.hosts.includes(host) && !src.auth.publicDatatypes?.includes(dt.datatype);
  if (keyed) {
    Object.assign(headers, src.auth!.headers ?? {});
    if (src.auth!.in === "bearer") headers.Authorization = `Bearer ${auth!.key}`;
    else if (src.auth!.in === "basic") headers.Authorization = `Basic ${Buffer.from(auth!.key).toString("base64")}`;
    else if (src.auth!.in === "header") headers[src.auth!.name ?? auth!.keyName] = auth!.key;
    else query.push([src.auth!.name ?? auth!.keyName, auth!.key]);
  }

  const qs = new URLSearchParams(query).toString();
  const full = qs ? `${url}${url.includes("?") ? "&" : "?"}${qs}` : url;
  const method = dt.method ?? "GET";
  if (dt.body === "soap") {
    if (!dt.soap) throw new Error(`${src.source} ${dt.datatype}: body "soap" needs a soap namespace.`);
    const operation = dt.soap.operation ?? dt.datatype;
    headers["content-type"] = "text/xml; charset=utf-8";
    headers.SOAPAction = `"${dt.soap.namespace}${operation}"`;
    return { method: "POST", url: full, headers, body: soapEnvelope(operation, dt.soap.namespace, body) };
  }
  if (method === "POST" && Object.keys(body).length) {
    if (dt.body === "form") {
      headers["content-type"] = "application/x-www-form-urlencoded";
      return { method, url: full, headers, body: new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString() };
    }
    headers["content-type"] = "application/json";
    return { method, url: full, headers, body: JSON.stringify(body) };
  }
  return { method, url: full, headers };
}

function parseObject(name: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`params.${name} must be a JSON object, e.g. {"longitude": -91.5, "latitude": 41.6}; got ${text.slice(0, 60)}`);
  }
}

/** Put a value at a dotted path: body.dateTimeSpan.startDate = v. */
function setPath(obj: Record<string, unknown>, path: string, v: unknown): void {
  const keys = path.split(".");
  let o = obj;
  for (const k of keys.slice(0, -1)) o = (o[k] ??= {}) as Record<string, unknown>;
  o[keys.at(-1)!] = v;
}

const xmlEscape = (s: string): string =>
  s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!);

function soapEnvelope(operation: string, namespace: string, args: Record<string, unknown>): string {
  const el = ([k, v]: [string, unknown]) =>
    Array.isArray(v) ? `<${k}>${v.map((x) => `<string>${xmlEscape(String(x))}</string>`).join("")}</${k}>` : `<${k}>${xmlEscape(String(v))}</${k}>`;
  return (
    `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">` +
    `<soap:Body><${operation} xmlns="${namespace}">${Object.entries(args).map(el).join("")}</${operation}></soap:Body></soap:Envelope>`
  );
}

/** Body text for an error message: strip markup, collapse whitespace, keep it short. */
const errorText = (s: string): string => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);

async function send(req: BuiltRequest, timeoutMs: number): Promise<Response> {
  return fetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: AbortSignal.timeout(timeoutMs) });
}

/** Decode a response by content type: bytes for binary formats, JSON when it parses, else
 *  text (or the definition's own parser). */
async function decode(res: Response, parse?: (text: string) => unknown, binary = false, what = "the response"): Promise<unknown> {
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  // A definition's own parser wins over the content type (FIDAS serves JS as octet-stream).
  if (binary || (!parse && BINARY_CT.test(ct))) {
    return { __binary__: true, contentType: ct, bytes: await readCapped(res, what) };
  }
  // Honour the declared charset (SMN serves ISO-8859-1); res.text() always assumes UTF-8.
  const charset = /charset=([^;\s]+)/.exec(ct)?.[1]?.replace(/"/g, "");
  const buf = await readCapped(res, what);
  let text: string;
  try {
    text = new TextDecoder(charset ?? "utf-8").decode(buf);
  } catch {
    text = new TextDecoder("utf-8").decode(buf); // unknown charset label
  }
  if (parse) return parse(text);
  const t = text.trim();
  if (/json/.test(ct) || t.startsWith("{") || t.startsWith("[")) {
    try {
      return JSON.parse(t);
    } catch {
      /* not JSON after all */
    }
  }
  return text;
}

async function fetchOk(source: string, datatype: string, req: BuiltRequest, timeoutMs: number): Promise<Response> {
  const res = await send(req, timeoutMs);
  if (res.status === 204) throw new Error(`${source}:${datatype} returned no data (HTTP 204 No Content).`);
  if (!res.ok) throw new Error(`${source}:${datatype} -> HTTP ${res.status}: ${errorText(await res.text())}${res.status === 429 ? rateLimitNote(res.headers) : ""}`);
  return res;
}

/** Retrieve one datatype of a defined source (its native adapter, when it has one). */
export async function retrieveFromDef(
  src: SourceDef,
  datatype: string,
  params: Record<string, unknown>,
  auth?: RetrievalAuth
): Promise<RetrievedSeries> {
  try {
    const native = src.datatypes.find((d) => d.datatype === datatype)?.native ?? src.native;
    return await (native ? native(datatype, params, auth) : retrieve(src, datatype, params, auth));
  } catch (e) {
    // Error text reaches the agent and the logs; a vendor may echo the request back. A new
    // Error, because some errors' message can't be reassigned (AbortSignal's DOMException).
    const message = e instanceof Error ? e.message : String(e);
    if (auth?.key && message.includes(auth.key)) throw new Error(message.split(auth.key).join("<key>"), { cause: e });
    throw e;
  }
}

async function retrieve(src: SourceDef, datatype: string, params: Record<string, unknown>, auth?: RetrievalAuth): Promise<RetrievedSeries> {
  const dt = src.datatypes.find((d) => d.datatype === datatype);
  if (!dt) throw new Error(`${src.source} has no datatype '${datatype}'.`);
  const timeoutMs = dt.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const req = buildRequest(src, dt, params, auth);
  const follows = !!dt.response?.follow;
  let raw = await decode(
    await fetchOk(src.source, datatype, req, timeoutMs),
    follows ? undefined : dt.response?.parse,
    !follows && dt.response?.binary,
    `${src.source} ${datatype}'s response`
  );

  const checkVendorError = (body: unknown) => {
    const vendorError = dt.response?.error?.(body);
    if (vendorError) throw new Error(`${src.source}:${datatype} returned an error instead of data: ${vendorError}`);
  };
  checkVendorError(raw);

  // Two-step APIs answer with a pointer to the data; fetch it (no key: it's a signed URL).
  const next = dt.response?.follow?.(raw);
  if (dt.response?.follow && (next || !dt.response.followOptional)) {
    if (!next) throw new Error(`${src.source}:${datatype} returned no data URL: ${errorText(JSON.stringify(raw))}`);
    raw = await decode(await fetchOk(src.source, datatype, { method: "GET", url: next, headers: {} }, timeoutMs), dt.response?.parse, dt.response?.binary, `${src.source} ${datatype}'s data file`);
    checkVendorError(raw);
  }

  if ((raw as { __binary__?: boolean })?.__binary__) return { points: [], raw };

  const records = dt.response?.records?.(raw);
  if (records && records.length === 0) {
    throw new Error(`${src.source}:${datatype} returned no data for this request (0 records).`);
  }
  return toRetrievedSeries(src.source, datatype, raw, params);
}
