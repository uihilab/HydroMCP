// EPA Hydrologic Micro Services (HMS) REST API (no key). Docs:
// https://qed.epa.gov/hms/api_doc/  (swagger: https://qed.epa.gov/hms/api_doc/swagger/)
// Synchronous POST endpoints taking a nested JSON body; the flat tool params nest into it
// through dotted wire names (dateTimeSpan.startDate, geometry.point.latitude, …).
// HydroLang posted evapotranspiration to /api/v3/…, the async twin that only returns a
// job_id, and never sent `algorithm`, which HMS requires. HMS reports failures as HTTP 200
// with metadata.ERROR and an empty `data`.

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";

const HMS = "https://qed.epa.gov/hms/rest/api";
const DOCS = "https://qed.epa.gov/hms/api_doc/";

const hmsError = (b: unknown): string | null => {
  const e = (b as { metadata?: { ERROR?: unknown } })?.metadata?.ERROR;
  return e ? String(e) : null;
};
const hmsRecords = (b: unknown) => {
  const d = (b as { data?: Record<string, unknown> })?.data;
  return d && typeof d === "object" ? Object.keys(d) : [];
};

const common: ParamDef[] = [
  { name: "startDate", as: "dateTimeSpan.startDate", in: "body", required: true, example: "2023-06-01", note: "in dateTimeFormat (default yyyy-MM-dd)" },
  { name: "endDate", as: "dateTimeSpan.endDate", in: "body", required: true, example: "2023-06-05" },
  { name: "dateTimeFormat", as: "dateTimeSpan.dateTimeFormat", in: "body", note: ".NET format of startDate/endDate, e.g. yyyy-MM-dd HH" },
  { name: "latitude", as: "geometry.point.latitude", in: "body", type: "number", example: "41.6611", note: "point location, with longitude" },
  { name: "longitude", as: "geometry.point.longitude", in: "body", type: "number", example: "-91.5302" },
  { name: "stationID", as: "geometry.stationID", in: "body", note: "NCEI station for source=ncei, e.g. GHCND:USC00134101" },
  { name: "comID", as: "geometry.comID", in: "body", note: "NHDPlusV2 catchment COMID, e.g. 5641174" },
  { name: "hucID", as: "geometry.hucID", in: "body", note: "HUC8/HUC12 id" },
  { name: "dataValueFormat", in: "body", note: ".NET numeric format of the values, e.g. E3 (default), F2" },
  { name: "temporalResolution", in: "body", allowed: ["default", "hourly", "3hourly", "daily", "monthly"], example: "daily", note: "availability depends on source (daymet: daily/monthly)" },
  { name: "timeLocalized", in: "body", type: "boolean", note: "timestamps in local time instead of GMT" },
  { name: "units", in: "body", allowed: ["metric", "imperial"] },
  { name: "outputFormat", in: "body", allowed: ["json"] },
];

const where = [{ name: "location", params: ["latitude", "stationID", "comID", "hucID"] }];

const hms = (datatype: string, path: string, description: string, params: ParamDef[], docPage: string): DatatypeDef => ({
  datatype,
  description,
  method: "POST",
  body: "json",
  url: `${HMS}/${path}`,
  params,
  oneOf: where,
  response: { error: hmsError, records: hmsRecords },
  timeoutMs: 120_000,
  doc_url: docPage,
  temporal_res: "P1D",
  spatial_query: "point",
  granularity: "point",
  // The newest of its sources (NLDAS) lags ~4 days; GLDAS a month, Daymet a year.
  period: { end: "-P4D" },
});

export const epa: SourceDef = {
  source: "epa",
  agency: "EPA",
  description:
    "EPA Hydrologic Micro Services (HMS) — precipitation and evapotranspiration time series for a US point, station, " +
    "NHDPlus catchment or HUC, from NLDAS, GLDAS, Daymet, PRISM, NCEI and other sources.",
  variables: ["precipitation", "evapotranspiration", "potential evapotranspiration", "rainfall"],
  regions: ["US"],
  // Live checks 2026-09-25 and 2026-10-02 (sweep and direct POSTs): HMS's NLDAS, GLDAS and
  // TRMM back ends return its generic ERROR for any request, and PRISM times out (504). The
  // allowed lists stay as HMS documents them; the notes say what answers today.
  quirks:
    "Only Daymet and NCEI (precipitation, with stationID) currently return data: HMS's NLDAS, GLDAS and TRMM " +
    "sources fail inside HMS and PRISM times out. Daymet is daily or monthly only.",
  datatypes: [
    hms(
      "precipitation",
      "meteorology/precipitation",
      "Precipitation time series (hourly to monthly) for a point, NCEI station or catchment, from the chosen source dataset.",
      [
        { name: "source", in: "body", required: true, allowed: ["nldas", "gldas", "ncei", "daymet", "prism", "trmm"], example: "daymet", note: "daymet, or ncei with stationID; nldas, gldas, trmm and prism currently fail inside HMS" },
        ...common,
      ],
      "https://qed.epa.gov/hms/meteorology/precipitation/"
    ),
    hms(
      "evapotranspiration",
      "hydrology/evapotranspiration",
      "Potential evapotranspiration time series for a point or catchment, computed with the chosen algorithm from the chosen weather source.",
      [
        { name: "source", in: "body", required: true, allowed: ["nldas", "gldas", "daymet", "ncei", "prism"], example: "daymet", note: "weather-data source; use daymet: ncei is refused for evapotranspiration, and nldas, gldas and prism currently fail inside HMS" },
        { name: "algorithm", in: "body", required: true, example: "hamon", note: "with daymet: hamon, hargreaves or priestlytaylor (penmandaily and the nldas/gldas algorithms need the NLDAS/GLDAS back ends, which currently fail)" },
        ...common,
      ],
      "https://qed.epa.gov/hms/hydrology/evapotranspiration/"
    ),
  ],
};
