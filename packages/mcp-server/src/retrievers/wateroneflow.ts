// Native CUAHSI WaterOneFlow 1.1 (SOAP) adapter. HydroLang's own SOAP path assumes the
// browser (it throws "Cannot convert undefined or null to object" in Node), so — following
// the USGS precedent — we build the SOAP 1.1 envelope and POST it ourselves, then hand the
// embedded WaterML to the existing normalizer (normalize.ts `fromWaterML`).
//
// Spec: https://hydroportal.cuahsi.org/nwisdv/cuahsi_1_1.asmx?WSDL (WaterOneFlow 1.1). Each
// HIS network is its own .asmx under hydroportal.cuahsi.org; `sourceType` names it by
// HydroLang's label (NETWORKS below). Methods (the datatype) map 1:1 to SOAP operations.
// The catalog rows come from sources/defs/waterOneFlow.ts; this adapter sends exactly the
// args that definition declares, in WSDL order.

import type { RetrievedSeries } from "./usgs.ts";
import { normalizeSeries } from "./normalize.ts";

const NS = "http://www.cuahsi.org/his/1.1/ws/";
const HYDROPORTAL = "https://hydroportal.cuahsi.org";
/** HydroLang's default network when no sourceType is given. */
const DEFAULT_PATH = "ipswich";
const TIMEOUT_MS = 120_000;

/** HydroLang's network labels → the hydroportal path of each network's .asmx. HydroLang's
 *  Delaware River WS (DRWI) is left out: its endpoint is a 404 (live 2026-09-28). */
export const NETWORKS: Record<string, string> = {
  "USGS Daily Values": "nwisdv",
  "USGS GroundWater": "nwisgw",
  "USGS Unit Values": "nwisuv",
  "Andrew Forest StreamFlow": "Andrewsforestlter",
  "Curated Brazilian Savana": "Brazil_UCB",
  "Aquatic Habitat Lab CALVIN": "CALVIN_HHS",
  "Crowd Hydrology": "MobileCrowdHydrology",
  "Corpus Christi Bay": "CCBEPDAP",
  "California DEC": "CDEC",
  "Cedar River WS Forest": "cedarriver",
  "Clarksburg CSU": "clarksburg_sp",
  "Commmunity Rain Network": "CocoRaHs",
  "Coopercreek Watershed": "Coopercreek",
  "Charles River Watershed": "Charles_River_WA",
  "Cornell Six Mile Isotopes": "CUISO",
  "Farmington River Watershed": "FRWA",
  "Florida Everglades LTER": "FCELTER",
  "FSU Hydrowell": "FSUHydro",
  "NOAA GHCN": "ghcn",
  "Boston Harbor": "MWRA",
  MOPEX: "MOPEX",
  "Swedish Monitoring": "SwedishMonitoringData",
  "Humedales Atacama": "Ramsar_atacama",
  "Global Rivers": "GlobalRiversObservatory",
  "NLDAS Hourly Forcings": "NLDAS_FORA",
  "NLDAS Hourly NOAH Data": "NLDAS_NOAH",
};

/** Each operation's args in WSDL order. `list` args are ArrayOfString. */
type Arg = { name: string; list?: boolean };
const ARGS: Record<string, Arg[]> = {
  GetSites: [{ name: "site", list: true }],
  GetSitesObject: [{ name: "site", list: true }],
  GetSiteInfo: [{ name: "site" }],
  GetSiteInfoObject: [{ name: "site" }],
  GetSiteInfoMultpleObject: [{ name: "site", list: true }],
  GetSitesByBoxObject: [{ name: "west" }, { name: "south" }, { name: "east" }, { name: "north" }, { name: "IncludeSeries" }],
  GetVariableInfo: [{ name: "variable" }],
  GetVariableInfoObject: [{ name: "variable" }],
  GetVariables: [],
  GetVariablesObject: [],
  GetValues: [{ name: "location" }, { name: "variable" }, { name: "startDate" }, { name: "endDate" }],
  GetValuesObject: [{ name: "location" }, { name: "variable" }, { name: "startDate" }, { name: "endDate" }],
};

/** What a non-empty answer contains, per kind of method (checked on the WaterML). */
const RECORD_TAG: [RegExp, RegExp][] = [
  [/^GetValues/, /<value\b/],
  [/^GetSite/, /<site(Info)?\b/],
  [/^GetVariable/, /<variable\b/],
];

// Methods that carry a timeseries payload (WaterML) and take an authToken arg.
const VALUE_METHODS = new Set(["GetValues", "GetValuesObject"]);

const xmlEscape = (s: string): string =>
  s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]!));
const xmlUnescape = (s: string): string =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

const given = (v: unknown): boolean => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);

/** An ArrayOfString arg's items: an array, or a comma-separated string. */
const items = (v: unknown): string[] =>
  (Array.isArray(v) ? v : String(v).split(",")).map((x) => String(x).trim()).filter(Boolean);

/** The endpoint for a network label (or, leniently, a hydroportal path). */
export function endpointFor(sourceType: unknown): string {
  if (!given(sourceType)) return `${HYDROPORTAL}/${DEFAULT_PATH}/cuahsi_1_1.asmx`;
  const label = String(sourceType).trim();
  const path =
    NETWORKS[label] ??
    Object.entries(NETWORKS).find(([k]) => k.toLowerCase() === label.toLowerCase())?.[1] ??
    Object.values(NETWORKS).find((p) => p.toLowerCase() === label.toLowerCase());
  if (!path) throw new Error(`Unknown WaterOneFlow sourceType '${label}'. Known networks: ${Object.keys(NETWORKS).join(", ")}.`);
  return `${HYDROPORTAL}/${path}/cuahsi_1_1.asmx`;
}

/** The SOAP body's args for `method`, in WSDL order. An ArrayOfString arg is
 *  `<site><string>a</string>…</site>`; an empty one (GetSites with no site: every site on
 *  the network) is `<site></site>`. */
export function soapArgs(method: string, params: Record<string, unknown>): string {
  const args = ARGS[method];
  if (!args) throw new Error(`WaterOneFlow has no method '${method}' (supported: ${Object.keys(ARGS).join(", ")}).`);
  const out: string[] = [];
  for (const a of args) {
    const v = params[a.name];
    if (a.list) {
      out.push(`<${a.name}>${given(v) ? items(v).map((x) => `<string>${xmlEscape(x)}</string>`).join("") : ""}</${a.name}>`);
    } else if (given(v)) {
      out.push(`<${a.name}>${xmlEscape(Array.isArray(v) ? v.join(",") : String(v))}</${a.name}>`);
    }
  }
  if (VALUE_METHODS.has(method)) out.push("<authToken></authToken>");
  return out.join("");
}

/** Build the SOAP 1.1 envelope for `method`. */
export function envelope(method: string, params: Record<string, unknown>): string {
  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">` +
    `<soap:Body><${method} xmlns="${NS}">${soapArgs(method, params)}</${method}></soap:Body></soap:Envelope>`
  );
}

/** The payload: `<MethodResult>` (an XML-escaped WaterML string) for the plain methods, the
 *  `<MethodResponse>` content (inline WaterML) for the *Object methods. */
function extractResult(soap: string, method: string): string {
  const m =
    new RegExp(`<${method}Result>([\\s\\S]*?)</${method}Result>`).exec(soap) ??
    new RegExp(`<${method}Response\\b[^>]*>([\\s\\S]*?)</${method}Response>`).exec(soap);
  const inner = m ? m[1] : soap;
  return inner.includes("&lt;") ? xmlUnescape(inner) : inner;
}

/** POST one SOAP operation; the response text, or a thrown fault/HTTP error. */
async function soap(endpoint: string, method: string, params: Record<string, unknown>): Promise<string> {
  const resp = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "text/xml; charset=utf-8", soapaction: `"${NS}${method}"` },
    body: envelope(method, params),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await resp.text();
  if (/<soap:Fault|<faultstring/.test(text)) {
    const fault = xmlUnescape(/<faultstring>([^<]*)<\/faultstring>/.exec(text)?.[1] ?? "SOAP fault").split("\n")[0].trim();
    // HydroServers report an empty result as a fault ("No Data Available for Time Period").
    if (/no data/i.test(fault)) throw new Error(`WaterOneFlow ${method} on ${endpoint} returned no data for this request: ${fault}`);
    throw new Error(`WaterOneFlow ${method} on ${endpoint} returned a SOAP fault (HTTP ${resp.status}): ${fault}`);
  }
  if (!resp.ok) {
    throw new Error(`WaterOneFlow ${method} on ${endpoint} -> HTTP ${resp.status}: ${text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160)}`);
  }
  return text;
}

export async function retrieveWaterOneFlow(datatype: string, params: Record<string, unknown>): Promise<RetrievedSeries> {
  let method = datatype;
  // Every arg is required except GetSites/GetSitesObject's site list (empty = all sites).
  const optional = method === "GetSites" || method === "GetSitesObject";
  const missing = optional ? [] : (ARGS[method] ?? []).filter((a) => !given(params[a.name]));
  if (missing.length) throw new Error(`WaterOneFlow ${method} needs ${missing.map((a) => `params.${a.name}`).join(", ")}.`);
  const endpoint = endpointFor(params.sourceType);

  let text: string;
  try {
    text = await soap(endpoint, method, params);
  } catch (e) {
    // GetValues is GetValuesObject serialized to a string, and on some networks (nwisdv,
    // live 2026-09-28) that serializer faults "Value cannot be null" for a request
    // GetValuesObject answers. Same WaterML either way, so take it from there.
    if (method !== "GetValues" || !/Value cannot be null/i.test((e as Error).message)) throw e;
    method = "GetValuesObject";
    text = await soap(endpoint, method, params);
  }

  const waterml = extractResult(text, method);
  const recordTag = RECORD_TAG.find(([m]) => m.test(method))?.[1];
  if (recordTag && !recordTag.test(waterml)) {
    throw new Error(`WaterOneFlow ${method} returned no data for this request (0 ${method.startsWith("GetValues") ? "values" : "records"}).`);
  }
  const norm = normalizeSeries(waterml); // fromWaterML handles GetValues; others return null → raw
  if (norm && norm.points.length) {
    const start = String(norm.points[0][0]);
    const end = String(norm.points[norm.points.length - 1][0]);
    return { points: norm.points, units: norm.units, variableName: norm.variableName, siteName: norm.siteName, temporal: { start, end, step: "" } };
  }
  // Site/variable catalog responses (GetVariables/GetSites/GetSiteInfo) — return the WaterML raw.
  return { points: [], raw: waterml, normalized: false };
}
