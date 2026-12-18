// SMHI (Swedish Meteorological and Hydrological Institute) open data, no key. Docs:
// https://opendata.smhi.se/metobs/introduction  https://opendata.smhi.se/hydroobs/introduction
// https://opendata.smhi.se/ocobs/introduction  https://opendata.smhi.se/metfcst/snow1gv1
//
// Station observations are read in two steps: the period document
// (/parameter/{p}/station/{s}/period/{period}.json) lists the data files that period
// actually offers, and the data file is fetched from there. HydroLang hard-coded
// data.json, but corrected-archive exists only as data.csv. The PMP3g point forecast
// (HydroLang's met-forecast) shut down on 2026-03-31; SNOW1g replaces it.

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";

const DL = (service: string) => `https://opendata-download-${service}.smhi.se/api/version/1.0`;

type Link = { href?: string; type?: string };
/** The period document's data file: JSON when offered, else the first file (CSV). */
const dataFile = (b: unknown): string | undefined => {
  const links: Link[] = ((b as { data?: { link?: Link[] }[] })?.data ?? []).flatMap((d) => d.link ?? []);
  return (links.find((l) => l.type === "application/json") ?? links[0])?.href;
};
/** data.json holds its observations in `value`; CSV bodies are returned as they are. */
const values = (b: unknown): unknown[] | null =>
  b && typeof b === "object" && "value" in b ? ((b as { value?: unknown[] | null }).value ?? []) : null;

const station = (service: string, datatype: string, description: string, params: ParamDef[], docs: string): DatatypeDef => ({
  datatype,
  description,
  url: `${DL(service)}/parameter/{parameter}/station/{station}/period/{period}.json`,
  params,
  response: { follow: dataFile, records: values },
  doc_url: docs,
  granularity: "station",
  regions: ["Sweden"],
  // Records start per station; the period param picks the latest hour/day/months or the archive.
  period: { end: "now" },
});

const PERIODS = "latest-hour | latest-day | latest-months | corrected-archive (which ones exist depends on the parameter)";

export const smhi: SourceDef = {
  source: "smhi",
  agency: "Swedish Meteorological and Hydrological Institute (SMHI)",
  description:
    "SMHI Open Data — Sweden's weather station observations (temperature, precipitation, wind, humidity), river discharge and water level, " +
    "sea level and sea temperature observations, and point weather forecasts for the Nordic region.",
  variables: [
    "discharge", "streamflow", "water level", "water temperature", "temperature", "air temperature", "precipitation", "wind",
    "humidity", "pressure", "sea level", "sea temperature", "weather forecast", "hydrology",
  ],
  regions: ["Sweden", "Nordic"],
  quirks: "Station data is fetched via the period document's data link: JSON where offered, CSV for corrected-archive.",
  datatypes: [
    station(
      "metobs",
      "met-obs",
      "Weather observations at one Swedish station for one parameter (e.g. air temperature, precipitation, humidity, pressure): last hour, day, months, or the quality-controlled archive (CSV).",
      [
        { name: "parameter", required: true, example: "1", note: "1 air temperature (hourly), 6 relative humidity, 7 precipitation (1 h), 9 air pressure; full list at /api/version/1.0/parameter.json" },
        { name: "station", required: true, example: "98230", note: "station id, e.g. 98230 Stockholm-Observatoriekullen, 97400, 78400, 52350" },
        { name: "period", required: true, allowed: ["latest-hour", "latest-day", "latest-months", "corrected-archive"], example: "latest-hour", note: "corrected-archive: quality-controlled history except the last 3 months, CSV" },
      ],
      "https://opendata.smhi.se/metobs/introduction"
    ),
    {
      datatype: "met-forecast-snow1g",
      regions: ["Nordic"],
      shape: "grid",
      period: { start: "now", end: "+P10D" },
      description: "Point weather forecast (SNOW1g) for the Nordic region: temperature, precipitation, wind, cloud and more, hourly for ~10 days.",
      url: "https://opendata-download-metfcst.smhi.se/api/category/snow1g/version/1/geotype/point/lon/{lon}/lat/{lat}/data.json",
      params: [
        { name: "lon", required: true, type: "number", example: "16.158" },
        { name: "lat", required: true, type: "number", example: "58.5812" },
        { name: "parameters", note: "comma-separated variable filter, e.g. air_temperature" },
      ],
      response: { records: (b) => (b as { timeSeries?: unknown[] })?.timeSeries },
      doc_url: "https://opendata.smhi.se/metfcst/snow1gv1",
      spatial_query: "point",
      coverage: "Nordic forecast grid (points outside answer 404)",
    },
    station(
      "hydroobs",
      "hydro-obs",
      "River and lake observations at one Swedish station: discharge (daily or 15-minute), water level or water temperature, recent or the quality-controlled archive (CSV).",
      [
        { name: "parameter", required: true, example: "2", note: "1 discharge daily, 2 discharge 15-min, 3 water level, 4 water temperature; list at /api/version/1.0.json" },
        { name: "station", required: true, example: "2357" },
        { name: "period", required: true, example: "latest-day", note: PERIODS },
      ],
      "https://opendata.smhi.se/hydroobs/introduction"
    ),
    station(
      "ocobs",
      "ocean-obs",
      "Oceanographic observations at one Swedish coastal station: sea level (per minute or hourly), sea temperature, and others, recent or archived.",
      [
        { name: "parameter", required: true, example: "13", note: "13 sea level (minute), 6 sea level, 5 sea temperature; list at /api/version/1.0.json" },
        { name: "station", required: true, example: "2545", note: "e.g. 2545, 35109; latest-hour 404s when a station hasn't reported in the last hour" },
        { name: "period", required: true, example: "latest-hour", note: "latest-hour | latest-day | corrected-archive (depends on the parameter)" },
      ],
      "https://opendata.smhi.se/ocobs/introduction"
    ),
  ],
};
