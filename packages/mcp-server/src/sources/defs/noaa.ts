// NOAA NCEI Climate Data Online (CDO) web services v2. Docs:
// https://www.ncei.noaa.gov/cdo-web/webservices/v2
// The token goes in a `token` header. Limits per token: 5 requests/second, 10,000/day.
// CDO answers 200 `{}` for "nothing matched" (unknown station, reversed dates), so every
// datatype reads `results` and an absent/empty list fails as no data.
// HydroLang's /data endpoints already carry `?datasetid=X` and it appended a second `?`,
// which CDO answers with a 500; here datasetid is a fixed query param instead.

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";
import { formatDuration, type Period } from "../../lib/period.ts";
import type { RetrievalAuth } from "../../retrievers/registry.ts";

const CDO = "https://www.ncei.noaa.gov/cdo-web/api/v2";
const DOCS = "https://www.ncei.noaa.gov/cdo-web/webservices/v2";

const results = (b: unknown) => (b as { results?: unknown[] })?.results ?? [];

const SORTFIELD: ParamDef = { name: "sortfield", allowed: ["id", "name", "mindate", "maxdate", "datacoverage"] };
const SORTORDER: ParamDef = { name: "sortorder", allowed: ["asc", "desc"] };
const DATE = "^\\d{4}-\\d{2}-\\d{2}(T\\d{2}:\\d{2}:\\d{2})?$";

/** One CDO /data dataset. */
/** After a failed or empty data request for a station: the CDO datasets it has, with their
 *  dates (one request, with the token), so a station outside the dataset or the dates shows. */
async function diagnoseCdo(datatype: string, params: Record<string, unknown>, auth?: RetrievalAuth): Promise<string | null> {
  const station = String(params.stationid ?? "").split(",")[0].trim();
  if (!station || !auth?.key) return null;
  const res = await fetch(`${CDO}/datasets?stationid=${encodeURIComponent(station)}&limit=50`, {
    headers: { token: auth.key },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return null;
  const sets = ((await res.json()) as { results?: { id: string; mindate: string; maxdate: string }[] })?.results ?? [];
  if (!sets.length) return `CDO has no data for station '${station}': check the id (availablestations lists stations, e.g. GHCND:USC00134101).`;
  const wanted = DATASET_OF[datatype];
  const own = sets.find((s) => s.id === wanted);
  const listed = sets.slice(0, 6).map((s) => `${s.id} ${s.mindate.slice(0, 10)} to ${s.maxdate.slice(0, 10)}`).join("; ");
  return own
    ? `${station} has ${wanted} data from ${own.mindate.slice(0, 10)} to ${own.maxdate.slice(0, 10)} (all its datasets: ${listed}).`
    : `${station} isn't in ${wanted}; it has ${listed}.`;
}

/** The CDO dataset each data datatype reads. */
const DATASET_OF: Record<string, string> = { "prec-15min": "PRECIP_15", "prec-hourly": "PRECIP_HLY", "daily-summaries": "GHCND", "global-summary": "GSOM" };

function data(
  datatype: string,
  datasetid: string,
  description: string,
  ex: { station: string; start: string; end: string; datatypeid: string },
  /** The dataset's span and CDO's per-request range limit. */
  period: Period,
  quirks: string | undefined,
  temporal_res: string
): DatatypeDef {
  return {
    datatype,
    description,
    url: `${CDO}/data`,
    fixed: { datasetid },
    params: [
      { name: "stationid", example: ex.station, note: "CDO station id, e.g. GHCND:USC00134101 or COOP:134101" },
      { name: "locationid", note: "CDO location id, e.g. FIPS:19 (Iowa), ZIP:52240, CITY:US190006" },
      { name: "startdate", required: true, type: "date", pattern: DATE, example: ex.start, note: "YYYY-MM-DD (or YYYY-MM-DDThh:mm:ss)" },
      { name: "enddate", required: true, type: "date", pattern: DATE, example: ex.end, note: `YYYY-MM-DD; range limit ${formatDuration(period.maxSpan!)}` },
      { name: "datatypeid", example: ex.datatypeid, note: "CDO datatype id(s), comma-separated (see availablestations/datasets)" },
      { name: "units", allowed: ["standard", "metric"], note: "omit for raw values" },
      // CDO pages at 25 by default and says nothing when more matched: ask for its maximum.
      { name: "limit", type: "number", default: "1000", example: "1000", note: "records per page, max 1000 (CDO's own default is 25); use offset for the next page" },
      { name: "offset", type: "number", note: "1-based paging offset" },
      { name: "includemetadata", type: "boolean", note: "default true" },
      SORTORDER,
    ],
    response: { records: results },
    doc_url: DOCS,
    temporal_res,
    quirks,
    period,
    regions: datasetid.startsWith("PRECIP") ? ["US"] : ["global"],
    diagnose: diagnoseCdo,
    granularity: "station",
    consumes: ["noaa.station_id"],
  };
}

export const noaa: SourceDef = {
  source: "noaa",
  agency: "NOAA NCEI",
  description:
    "NOAA Climate Data Online (CDO) — historical weather station observations: daily summaries (GHCN-Daily precipitation, " +
    "temperature, snow), monthly summaries (GSOM), and 15-minute/hourly precipitation, plus dataset and station lookup.",
  variables: ["precipitation", "temperature", "daily temperature", "maximum temperature", "minimum temperature", "snowfall", "snow depth"],
  regions: ["US", "global"],
  auth: { in: "header", name: "token", hosts: ["www.ncei.noaa.gov"] },
  datatypes: [
    {
      datatype: "datasets",
      description: "The CDO datasets (GHCND, GSOM, PRECIP_15, PRECIP_HLY, …) with their date coverage, optionally filtered by station, location or datatype.",
      url: `${CDO}/datasets`,
      params: [
        { name: "datatypeid", example: "PRCP" },
        { name: "locationid", example: "FIPS:19" },
        { name: "stationid", example: "GHCND:USC00134101" },
        { name: "startdate", type: "date", pattern: DATE, example: "2024-01-01" },
        { name: "enddate", type: "date", pattern: DATE, example: "2024-12-31" },
        SORTFIELD,
        SORTORDER,
        { name: "limit", type: "number", example: "5", default: "1000", note: "max 1000 (CDO's own default is 25)" },
        { name: "offset", type: "number" },
      ],
      response: { records: results },
      doc_url: DOCS,
    },
    {
      datatype: "availablestations",
      description: "CDO weather stations in a location (FIPS/ZIP/city id) or lat/lon extent, optionally with data for a dataset, datatype and date range.",
      url: `${CDO}/stations`,
      params: [
        { name: "locationid", example: "FIPS:19", note: "e.g. FIPS:19 (Iowa), ZIP:52240" },
        { name: "extent", example: "41.5,-91.7,41.8,-91.4", note: "south,west,north,east (lat/lon)" },
        { name: "datasetid", example: "GHCND", note: "e.g. GHCND, GSOM, PRECIP_HLY, PRECIP_15" },
        { name: "datacategoryid", example: "PRCP" },
        { name: "datatypeid", example: "PRCP" },
        { name: "startdate", type: "date", pattern: DATE, example: "2024-06-01" },
        { name: "enddate", type: "date", pattern: DATE, example: "2024-06-07" },
        SORTFIELD,
        SORTORDER,
        { name: "limit", type: "number", example: "5", default: "1000", note: "max 1000 (CDO's own default is 25)" },
        { name: "offset", type: "number" },
      ],
      response: { records: results },
      doc_url: DOCS,
      spatial_query: "bbox",
      granularity: "station",
      produces: ["noaa.station_id"],
    },
    data(
      "prec-15min", "PRECIP_15",
      "15-minute precipitation (QPCP) at US COOP stations, from the PRECIP_15 dataset (ends 2014).",
      { station: "COOP:134101", start: "2010-06-01", end: "2010-06-10", datatypeid: "QPCP" },
      { start: "1970-05-12", end: "2014-01-01", maxSpan: "P1Y" }, "PRECIP_15 ends 2014-01-01; stations are COOP: ids; 99999 marks a missing/flagged value.", "PT15M"
    ),
    data(
      "prec-hourly", "PRECIP_HLY",
      "Hourly precipitation (HPCP) at US COOP stations, from the PRECIP_HLY dataset (ends 2014).",
      { station: "COOP:134101", start: "2010-06-01", end: "2010-06-10", datatypeid: "HPCP" },
      { start: "1900-01-01", end: "2014-01-01", maxSpan: "P1Y" }, "PRECIP_HLY ends 2014-01-01; stations are COOP: ids; 99999 marks a missing/flagged value.", "PT1H"
    ),
    data(
      "daily-summaries", "GHCND",
      "Daily station observations (precipitation, max/min temperature, snowfall, snow depth, …) from GHCN-Daily.",
      { station: "GHCND:USC00134101", start: "2024-06-01", end: "2024-06-03", datatypeid: "PRCP" },
      { start: "1763-01-01", end: "-P3D", maxSpan: "P1Y" }, "Values are in tenths (mm, °C) unless units is set.", "P1D"
    ),
    data(
      "global-summary", "GSOM",
      "Monthly station summaries (total precipitation, mean/max/min temperature, …) from the Global Summary of the Month.",
      { station: "GHCND:USC00134101", start: "2024-01-01", end: "2024-03-31", datatypeid: "PRCP" },
      { start: "1763-01-01", end: "-P1M", maxSpan: "P10Y" }, undefined, "P1M"
    ),
  ],
};
