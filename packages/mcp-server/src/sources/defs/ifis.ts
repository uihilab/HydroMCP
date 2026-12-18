// Iowa Flood Center — IFIS web services (no key). Docs: https://ifis.iowafloodcenter.org/ifis/ws/
// https only: HydroLang's http:// URLs time out. An unknown site is answered HTTP 200 with
// the text "ERROR: Site name can't be recognized!". The rain-gauge/soil-moisture service
// (rgsm) is commented out of the WS page and returns an empty body, so soil-moisture is
// left out (hidden).

import type { DatatypeDef, SourceDef } from "../types.ts";

const IFIS = "https://ifis.iowafloodcenter.org/ifis/ws";
const DOCS = "https://ifis.iowafloodcenter.org/ifis/ws/";

const ifisError = (b: unknown): string | null => {
  if (typeof b !== "string") return null;
  const t = b.trim();
  if (!t) return "empty response";
  return /^ERROR\b/i.test(t) ? t.slice(0, 200) : null;
};

const stream = (datatype: string, script: string, description: string): DatatypeDef => ({
  datatype,
  description,
  url: `${IFIS}/${script}`,
  params: [
    { name: "site", example: "RLSTNCR01", note: "IFIS site id (e.g. RLSTNCR01, Ralston Creek at Iowa City); omit to list every site with its latest value" },
    { name: "period", type: "number", units: "hours", example: "24", note: "1-720 hours back from now" },
    { name: "format", allowed: ["xml", "tab"], example: "xml", note: "default tab (tab-separated text with a # header)" },
  ],
  response: { error: ifisError },
  doc_url: DOCS,
  temporal_res: "PT15M",
  granularity: "station",
  period: { start: "-P30D", end: "now" },
});

export const ifis: SourceDef = {
  source: "ifis",
  agency: "Iowa Flood Center",
  description:
    "Iowa Flood Information System (IFIS) — real-time Iowa stream sensor network: water depth and water-surface elevation " +
    "at IFC stream stage sensors (15-minute readings, up to 30 days back).",
  variables: ["stream sensor", "stream stage", "water_level", "water depth", "gage_height", "river"],
  regions: ["Iowa", "US"],
  datatypes: [
    stream("stream-data", "sites.php", "Water depth readings from Iowa Flood Center stream sensors (one site, or every site's latest value)."),
    stream("sensor-elevation", "elev_sites.php", "Water-surface elevation readings (ft NAVD88) from Iowa Flood Center stream sensors."),
  ],
};
