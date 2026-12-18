// World Bank: the Indicators API v2 (api.worldbank.org, no key) and the Climate Change
// Knowledge Portal API (cckpapi.worldbank.org) that replaced the retired Climate Data API
// (climatedataapi.worldbank.org no longer resolves — its eight datatypes are left out, so
// the catalog hides them). Docs:
// https://datahelpdesk.worldbank.org/knowledgebase/articles/898581-api-basic-call-structures
// https://climateknowledgeportal.worldbank.org/download-Data

import type { ResponseDef, SourceDef } from "../types.ts";

const V2 = "https://api.worldbank.org/v2";
const V2_DOCS = "https://datahelpdesk.worldbank.org/knowledgebase/articles/898599-indicator-api-queries";

/** Bad codes come back as HTTP 200 with a message instead of data, in JSON or XML. */
const v2Error = (b: unknown): string | null => {
  if (typeof b === "string") {
    const m = b.match(/<wb:error[\s\S]*?<wb:message[^>]*key="([^"]*)"[^>]*>([\s\S]*?)<\/wb:message>/);
    return m ? `${m[1]}: ${m[2].trim()}` : null;
  }
  const msg = Array.isArray(b) ? (b[0] as { message?: { key?: string; value?: string }[] })?.message : undefined;
  return msg?.length ? msg.map((x) => `${x.key}: ${x.value}`).join("; ") : null;
};

/** JSON pages are [meta, rows]; rows is null when nothing matched. */
const v2Response: ResponseDef = {
  error: v2Error,
  records: (b) => (Array.isArray(b) && b.length === 2 && typeof b[0] === "object" && b[0] && "page" in b[0] ? ((b[1] as unknown[] | null) ?? []) : undefined),
};

export const worldbank: SourceDef = {
  source: "worldbank",
  agency: "World Bank",
  description:
    "World Bank — World Development Indicators and other indicator series by country and year (population, GDP, water withdrawals, precipitation), plus Climate Change Knowledge Portal climate averages, time series and CMIP6 projections by country.",
  variables: [
    "development indicators",
    "climate averages by country",
    "climate projections",
    "climate",
    "population",
    "gdp",
    "freshwater withdrawals",
    "socioeconomic",
  ],
  regions: ["global"],
  datatypes: [
    {
      datatype: "indicators",
      description: "The catalog of World Bank indicators (id, name, unit, source, definition), paged; filter by data source id.",
      url: `${V2}/indicator`,
      params: [
        { name: "format", allowed: ["json", "xml"], example: "json", note: "Default xml." },
        { name: "per_page", type: "number", example: "5", note: "Default 50." },
        { name: "page", type: "number", example: "2" },
        { name: "source", type: "number", example: "2", note: "Data source id (2 = World Development Indicators, 11 = Africa Development Indicators)." },
      ],
      response: v2Response,
      doc_url: V2_DOCS,
      quirks: "Topics are a path (/v2/topic/{id}/indicator), not a filter here.",
    },
    {
      datatype: "country-indicators",
      period: { start: "1960-01-01", end: "-P1Y" },
      description: "Yearly (or monthly/quarterly) values of one indicator (e.g. SP.POP.TOTL, AG.LND.PRCP.MM) for one or more countries.",
      url: `${V2}/country/{country}/indicator/{indicator}`,
      params: [
        { name: "country", required: true, example: "KEN", note: "ISO2/ISO3 code, a ';'-joined list (KEN;TZA), or 'all'." },
        { name: "indicator", required: true, example: "SP.POP.TOTL", note: "Indicator id, e.g. SP.POP.TOTL, AG.LND.PRCP.MM, ER.H2O.FWTL.K3." },
        { name: "date", example: "2019:2020", note: "YYYY or YYYY:YYYY (also YYYYMmm, YYYYQn forms)." },
        { name: "format", allowed: ["json", "xml", "jsonstat"], example: "json", note: "Default xml." },
        { name: "per_page", type: "number", example: "10" },
        { name: "page", type: "number", example: "1" },
        { name: "mrv", type: "number", example: "3", note: "Only the most recent N values." },
        { name: "downloadformat", allowed: ["csv", "xml", "excel"], note: "Returns a ZIP file instead of the API response." },
      ],
      response: v2Response,
      doc_url: V2_DOCS,
      temporal_res: "yearly",
      spatial_query: "country",
    },
    {
      datatype: "cckp",
      // CRU observations from 1901 to CMIP6 projections to 2100; each dataset id fixes its own span.
      period: { start: "1901-01-01", end: "2100-12-31" },
      description:
        "Climate Change Knowledge Portal data for a country or subnational unit: observed (CRU, ERA5) climatologies and time series, and CMIP6 projections, of precipitation, temperature and derived indices.",
      url: "https://cckpapi.worldbank.org/cckp/v1/{dataset}/{geocode}",
      params: [
        {
          name: "dataset",
          required: true,
          example: "cru-x0.5_climatology_pr_climatology_monthly_1991-2020_mean_historical_cru_ts4.08_mean",
          note:
            "{collection}_{type}_{variable}_{product}_{aggregation}_{period}_{percentile}_{scenario}_{model}_{calculation}_{statistic}, e.g. " +
            "era5-x0.25_timeseries_pr_timeseries_monthly_1950-2022_mean_historical_era5_x0.25_mean or " +
            "cmip6-x0.25_climatology_tas_climatology_annual_2040-2059_median_ssp245_ensemble_all_mean.",
        },
        { name: "geocode", required: true, example: "KEN", note: "ISO3 country code or subnational code; comma-separated list allowed." },
        { name: "_format", allowed: ["json"], note: "Default json." },
      ],
      response: {
        error: (b) => {
          const m = (b as { metadata?: { status?: string; message?: unknown } })?.metadata;
          return m?.status === "error" ? [m.message].flat().join("; ") || "error" : null;
        },
        // data is {geocode: {period: value}}, or [] when the geocode is unknown.
        records: (b) => {
          const d = (b as { data?: unknown })?.data;
          if (d === undefined) return undefined;
          return Array.isArray(d) ? d : Object.values(d as object);
        },
      },
      doc_url: "https://climateknowledgeportal.worldbank.org/download-Data",
      spatial_query: "country",
    },
  ],
};
