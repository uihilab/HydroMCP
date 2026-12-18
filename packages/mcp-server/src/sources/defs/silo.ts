// SILO (Queensland Government): daily Australian climate, as station series
// (PatchedPointDataset) or 0.05° grid-cell series (DataDrillDataset). No key; `username`
// is the caller's email address. Docs:
// https://www.longpaddock.qld.gov.au/silo/api-documentation/reference/
//
// Every error is an HTTP 200 text/plain sentence ("Sorry, your request is missing
// essential parameters…", "Invalid station number…", "SILO is unable to supply data for
// location…"), so `response.error` turns those into failures. The request is a plain GET
// with no content-type: SILO's firewall rejects a GET carrying `content-type:
// application/json` (what HydroLang sent).

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";

const SILO = "https://www.longpaddock.qld.gov.au/cgi-bin/silo";
const DOCS = "https://www.longpaddock.qld.gov.au/silo/api-documentation/reference/";

const FORMATS = [
  "json", "csv", "standard", "fao56", "apsim", "p51", "rainman", "rainonly",
  "ascepm", "monthly", "allmort", "evap_span", "span", "cenw", "all2016", "alldata",
];

/** SILO answers every problem as 200 text: a sentence instead of a data file. */
const siloError = (b: unknown): string | null => {
  if (typeof b !== "string") return null;
  const s = b.trim();
  return /^(Sorry|Invalid|SILO is unable|Error|Request Rejected)/i.test(s) ? s.replace(/\s+/g, " ").slice(0, 300) : null;
};
/** The JSON format's daily records (other formats are text files, returned whole). */
const siloRecords = (b: unknown) => (b && typeof b === "object" ? ((b as { data?: unknown[] }).data ?? null) : null);

const DATE = "^\\d{8}$";
const common = (formatParam: ParamDef): ParamDef[] => [
  { name: "start", required: true, pattern: DATE, example: "20230101", note: "YYYYMMDD" },
  { name: "finish", required: true, pattern: DATE, example: "20230103", note: "YYYYMMDD" },
  formatParam,
  {
    name: "comment",
    example: "RXN",
    note:
      "Variable codes, one letter each (R rain, X max temp, N min temp, J radiation, E pan evaporation, V vapor pressure, " +
      "D dew point, H humidity at tmax, G humidity at tmin, S synthetic evap, C Penman-Monteith ET, L ET0 short crop, F FAO56 ET, " +
      "T ET tall crop, A ASCE ET, P Morton lake evap, W Morton wet-area ET, M mean sea level pressure); max 20 chars. " +
      "REQUIRED for format json, csv and rainman; ignored by the other formats.",
  },
  { name: "username", required: true, example: "hydromcp.sweep@example.com", note: "Your email address (SILO's docs ask for it)." },
];

const pointFormat: ParamDef = {
  name: "format",
  required: true,
  allowed: FORMATS,
  example: "json",
  note: "json/csv (need `comment`), or a fixed-column text file: alldata, standard, fao56, apsim, p51, rainman, rainonly, ascepm, monthly, allmort, evap_span, span, cenw, all2016.",
};

const series = (d: Omit<DatatypeDef, "response" | "doc_url" | "temporal_res">): DatatypeDef => ({
  ...d,
  response: { error: siloError, records: siloRecords },
  doc_url: DOCS,
  temporal_res: "daily",
});

export const silo: SourceDef = {
  source: "silo",
  agency: "Queensland Government (Department of Environment, Science and Innovation)",
  description:
    "SILO — Queensland Government's daily Australian climate dataset (from 1889): rainfall, maximum/minimum temperature, " +
    "evaporation, solar radiation, vapor pressure, humidity and evapotranspiration, for Bureau of Meteorology stations " +
    "(patched point data) or any 0.05° grid cell (data drill).",
  variables: [
    "precipitation", "rainfall", "temperature", "evaporation", "evapotranspiration", "solar_radiation",
    "humidity", "vapour_pressure", "climate",
  ],
  regions: [
    "Australia", "Queensland", "New South Wales", "Victoria", "Tasmania", "South Australia",
    "Western Australia", "Northern Territory", "Australian Capital Territory",
  ],
  datatypes: [
    series({
      datatype: "daily-climate",
      period: { start: "1889-01-01", end: "-P1D" },
      description:
        "Daily rainfall, max/min temperature, evaporation, radiation and humidity for one Bureau of Meteorology station, with gaps patched by interpolation (SILO Patched Point Dataset).",
      url: `${SILO}/PatchedPointDataset.php`,
      params: [
        { name: "station", required: true, example: "040913", note: "BoM station number, e.g. 040913 Brisbane, 066062 Sydney Obs Hill, 086071 Melbourne, 009021 Perth Airport." },
        ...common(pointFormat),
        { name: "password", example: "apirequest", note: "Not used by the patched point dataset (data-drill only); harmless." },
      ],
      spatial_query: "point",
      granularity: "station",
    }),
    series({
      datatype: "data-drill",
      period: { start: "1889-01-01", end: "-P1D" },
      description:
        "Daily rainfall, max/min temperature, evaporation, radiation and humidity for any location in Australia, from SILO's 0.05° interpolated grids (Data Drill).",
      url: `${SILO}/DataDrillDataset.php`,
      params: [
        { name: "lat", required: true, type: "number", example: "-27.50", note: "Decimal degrees, snapped to the 0.05° grid." },
        { name: "lon", required: true, type: "number", example: "153.00", note: "Decimal degrees, snapped to the 0.05° grid." },
        ...common(pointFormat),
        { name: "password", required: true, example: "apirequest", note: "Any alphanumeric string; SILO's docs use 'apirequest'." },
      ],
      spatial_query: "point",
      granularity: "grid",
    }),
  ],
};
