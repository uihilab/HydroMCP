// Météo-France public API portal (https://portail-api.meteofrance.fr/). The key goes in the
// `apikey` header; quota is 50 req/min per API per account. Four of HydroLang's five URLs
// do not exist on the gateway (it answers 404 for unknown paths even without a key and 401
// for real ones): ARPEGE-05-GLOBE, /DPPObs/v1/models/synop, /DPVigilance/v1/map and
// /DPPrecip/v1/map/mosaic. The paths below are the live ones (401 without a key, 2026-09-25).
// Docs: https://confluence-meteofrance.atlassian.net/wiki/spaces/OpenDataMeteoFrance

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";
import type { Period } from "../../lib/period.ts";

const MF = "https://public-api.meteofrance.fr/public";
const CONFLUENCE = "https://confluence-meteofrance.atlassian.net/wiki/spaces/OpenDataMeteoFrance/pages";
const RUN = "2026-09-25T00.00.00Z";

const wcsParams = (lat: string, long: string): ParamDef[] => [
  { name: "service", required: true, allowed: ["WCS"], example: "WCS" },
  { name: "version", required: true, allowed: ["2.0.1"], example: "2.0.1" },
  {
    name: "coverageId",
    as: "coverageid",
    required: true,
    example: `TEMPERATURE__SPECIFIC_HEIGHT_LEVEL_ABOVE_GROUND___${RUN}`,
    note:
      "<PARAM>__<LEVEL_TYPE>___<run YYYY-MM-DDTHH.MM.SSZ>[_PTnH], from the service's GetCapabilities; " +
      "runs are kept about 5 days, so use a recent run date. e.g. WIND_SPEED_GUST__SPECIFIC_HEIGHT_LEVEL_ABOVE_GROUND___<run>",
  },
  {
    name: "subset",
    required: true,
    type: "array",
    array: "repeat",
    example: `["time(2026-09-25T12:00:00Z)","height(2)","lat(${lat})","long(${long})"]`,
    note: "one entry per axis, sent as repeated subset=: time(ISO), height(m) or pressure(hPa) when the coverage has it, lat(min,max), long(min,max); the result must be 2-D",
  },
  { name: "format", required: true, allowed: ["image/tiff", "application/wmo-grib"], example: "image/tiff", note: "GeoTIFF or GRIB2" },
];

const wcs = (datatype: string, description: string, url: string, lat: string, long: string, coverage: string, period: Period): DatatypeDef => ({
  datatype,
  description,
  url,
  params: wcsParams(lat, long),
  doc_url: `${CONFLUENCE}/854032416`,
  temporal_res: "hourly",
  coverage,
  regions: coverage === "global" ? ["global"] : ["France"],
  period,
  spatial_query: "bbox",
  granularity: "grid",
  quirks: "WCS 2.0.1 GetCoverage; returns GeoTIFF or GRIB only (no JSON).",
});

export const meteofrance: SourceDef = {
  source: "meteofrance",
  agency: "Météo-France",
  description:
    "Météo-France — AROME (1.3 km, France) and ARPEGE (0.25°, global) weather-model fields via WCS, SYNOP surface observations " +
    "(temperature, precipitation, wind), the weather-hazard vigilance map, and radar reflectivity/rainfall mosaics for France.",
  variables: [
    "temperature",
    "precipitation",
    "wind",
    "humidity",
    "pressure",
    "weather_forecast",
    "nwp",
    "radar",
    "weather_warnings",
  ],
  regions: ["France", "global"],
  auth: { in: "header", name: "apikey", hosts: ["public-api.meteofrance.fr"] },
  datatypes: [
    wcs(
      "arome",
      "AROME high-resolution (0.01°) forecast field for France — one parameter (temperature, wind gust, precipitation, …) at one time and level over a lat/long box, as GeoTIFF or GRIB.",
      `${MF}/arome/1.0/wcs/MF-NWP-HIGHRES-AROME-001-FRANCE-WCS/GetCoverage`,
      "48.5,49",
      "2,2.5",
      "France (metropolitan)",
      // Runs are kept 5 days; each reaches about 51 hours.
      { start: "-P5D", end: "+P2D" }
    ),
    wcs(
      "arpege",
      "ARPEGE global (0.25°) forecast field — one parameter at one time and level over a lat/long box, as GeoTIFF or GRIB.",
      `${MF}/arpege/1.0/wcs/MF-NWP-GLOBAL-ARPEGE-025-GLOBE-WCS/GetCoverage`,
      "48,49",
      "2,3",
      "global",
      // Runs are kept 5 days; each reaches 102 hours.
      { start: "-P5D", end: "+P4D" }
    ),
    {
      datatype: "observation-synop",
      regions: ["France"],
      period: { start: "-P5D", end: "now" },
      description: "SYNOP surface observations (temperature, humidity, wind, pressure, precipitation) from French WMO stations; the last 5 days when no dates are given.",
      url: `${MF}/DPObs/v2/synop`,
      params: [
        { name: "id_station", example: "07149", note: "5-digit WMO id(s), comma list, e.g. 07149 Paris-Orly, 07110,07120; omit for all stations" },
        { name: "date_debut", type: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$", example: "2026-09-24T00:00:00Z", note: "AAAA-MM-JJThh:00:00Z" },
        { name: "date_fin", type: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$", example: "2026-09-25T00:00:00Z", note: "AAAA-MM-JJThh:00:00Z" },
        { name: "format", required: true, allowed: ["json", "csv", "geojson"], example: "json" },
      ],
      response: { records: (b) => (Array.isArray(b) ? b : Array.isArray((b as { features?: unknown[] })?.features) ? (b as { features: unknown[] }).features : null) },
      doc_url: `${CONFLUENCE}/853639294`,
      temporal_res: "3-hourly",
      granularity: "station",
    },
    {
      datatype: "vigilance",
      regions: ["France"],
      period: { start: "now", end: "+P1D" },
      description: "Current weather-hazard vigilance map for metropolitan France: alert color per department and hazard (wind, rain-flood, storms, snow, heat, cold, avalanche, waves) for today and tomorrow.",
      url: `${MF}/DPVigilance/v1/cartevigilance/encours`,
      params: [],
      doc_url: `${CONFLUENCE}/854065168`,
    },
    {
      datatype: "radar-mosaic",
      regions: ["France"],
      period: { start: "now", end: "now" },
      description: "Latest radar mosaic product — reflectivity or rainfall accumulation (lame d'eau) — for metropolitan France or an overseas zone (BUFR/HDF5, gzipped).",
      url: `${MF}/DPRadar/v1/mosaiques/{domain}/observations/{observation}/produit`,
      params: [
        { name: "domain", as: "zone", required: true, example: "METROPOLE", note: "METROPOLE, or an overseas zone listed by the vendor's /mosaiques" },
        { name: "observation", required: true, allowed: ["REFLECTIVITE", "LAME_D_EAU"], example: "LAME_D_EAU" },
        { name: "maille", allowed: ["500", "1000"], units: "m", note: "grid spacing; 500 only for LAME_D_EAU" },
      ],
      doc_url: `${CONFLUENCE}/853639355`,
      temporal_res: "5-minute",
      granularity: "grid",
    },
  ],
};
