// China Meteorological Administration: the CIMISS/MUSIC data interface on api.data.cma.cn
// (key-gated: a data.cma.cn subscription order issues a userId + pwd). Docs:
// https://data.cma.cn/site/apidoc.html , https://github.com/perillaroc/nuwe-cmadaas-python
// Quota: 10–50 calls/day depending on account type.
// HydroLang's grid-nwp / s2s-products / satellite-fy are placeholders with no vendor
// endpoint (404 / host gone), so they are not defined (hidden from the catalog).

import type { SourceDef } from "../types.ts";

type CmaBody = { returnCode?: string | number; returnMessage?: string; DS?: unknown[] };

export const cma: SourceDef = {
  source: "cma",
  agency: "China Meteorological Administration (CMA)",
  description:
    "China Meteorological Administration (CMA) — hourly surface observations (temperature, precipitation, humidity, " +
    "pressure, wind) from China's national weather stations for the last 7 days, via the CIMISS data interface (subscription key).",
  variables: ["temperature", "precipitation", "humidity", "pressure", "wind", "weather observations", "weather"],
  regions: ["China"],
  quirks: "Credentials are a userId + pwd pair from a data.cma.cn order; 10–50 calls/day; hourly data for the last 7 days only; 1–30 stations per call.",
  // ENGINE-GAP: CIMISS takes TWO query-param credentials, userId=…&pwd=…, and only over
  // plain http (http://api.data.cma.cn:8090; https on that host does not answer). The
  // engine sends one credential under one name, and only to https hosts, so as defined
  // here the key never goes out and every call gets returnCode -1002 "Invalid User".
  // Needed: a multi-part key (e.g. HYDRO_KEY_CMA="userId:pwd" split into two query params)
  // and an explicit per-source opt-in for an http-only host.
  auth: { in: "query", name: "userId", hosts: ["api.data.cma.cn"] },
  datatypes: [
    {
      datatype: "station-surface",
      period: { start: "-P7D", end: "now", maxSpan: "P7D" },
      description:
        "Hourly surface observations (temperature, precipitation, humidity, pressure, wind — the fields you name) for 1–30 Chinese weather stations over a UTC time window within the last 7 days.",
      url: "http://api.data.cma.cn:8090/api",
      params: [
        { name: "interfaceId", required: true, example: "getSurfEleByTimeRangeAndStaID", note: "CIMISS operation, e.g. getSurfEleByTimeRangeAndStaID." },
        { name: "dataCode", required: true, example: "SURF_CHN_MUL_HOR", note: "Dataset code, e.g. SURF_CHN_MUL_HOR (hourly surface observations)." },
        { name: "dataFormat", allowed: ["json"], example: "json" },
        { name: "stationId", as: "staIDs", required: true, example: "54511", note: "WMO station ids, comma-separated, 1–30 (54511 Beijing, 58362 Shanghai, 59287 Guangzhou)." },
        {
          name: "element",
          as: "elements",
          required: true,
          example: "Station_Id_C,Year,Mon,Day,Hour,TEM",
          note: "Comma-separated field codes, e.g. Station_Id_C,Year,Mon,Day,Hour,TEM (temperature), PRE_1h (1-h precipitation), RHU (humidity), PRS (pressure), WIN_S_Avg_2mi (wind).",
        },
        {
          name: "timeRange",
          required: true,
          pattern: "^\\[\\d{14},\\d{14}\\]$",
          example: "[20260923000000,20260923030000]",
          note: "[YYYYMMDDHHMISS,YYYYMMDDHHMISS] UTC, within the last 7 days.",
        },
      ],
      response: {
        error: (b) => {
          // Without credentials the interface answers 200 text "Exception:null".
          if (typeof b === "string") return /^\s*(Exception|Error)\b|^\s*$/i.test(b) ? b.trim().slice(0, 200) || "empty response" : null;
          const o = b as CmaBody;
          if (!o || typeof o !== "object" || o.returnCode === undefined) return null;
          return String(o.returnCode) === "0" ? null : `returnCode ${o.returnCode}: ${o.returnMessage ?? ""}`.trim();
        },
        records: (b) => (b as CmaBody)?.DS,
      },
      doc_url: "https://data.cma.cn/site/apidoc.html",
      temporal_res: "hourly",
      granularity: "station",
    },
  ],
};
