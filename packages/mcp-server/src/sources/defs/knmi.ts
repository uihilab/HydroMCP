// KNMI (Royal Netherlands Meteorological Institute): the Data Platform's Open Data API
// (file listings and downloads, key-gated), its EDR API (separate key), and the public
// FDSN seismology services at rdsa.knmi.nl. Docs:
// https://developer.dataplatform.knmi.nl/open-data-api
// https://developer.dataplatform.knmi.nl/edr-api
// https://rdsa.knmi.nl/fdsnws/event/1/  https://rdsa.knmi.nl/fdsnws/station/1/

import type { ParamDef, SourceDef } from "../types.ts";

const ODA = "https://api.dataplatform.knmi.nl/open-data/v1";
const EDR = "https://api.dataplatform.knmi.nl/edr/v1";
const FDSN = "https://rdsa.knmi.nl/fdsnws";
const ODA_DOCS = "https://developer.dataplatform.knmi.nl/open-data-api";

const dataset: ParamDef[] = [
  { name: "datasetName", required: true, example: "10-minute-in-situ-meteorological-observations", note: "dataset id, e.g. hourly-in-situ-meteorological-observations, Rd1, radar_reflectivity_composites" },
  { name: "version", required: true, example: "1.0", note: "dataset version, e.g. 1.0 (Rd1: 5, radar_reflectivity_composites: 2.0)" },
];

export const knmi: SourceDef = {
  source: "knmi",
  agency: "Royal Netherlands Meteorological Institute (KNMI)",
  description:
    "KNMI Data Platform — Dutch weather observations (10-minute, hourly, daily station data), gridded precipitation, radar and model datasets as files, " +
    "EDR point queries, and Netherlands earthquake (seismology) events and seismic stations.",
  variables: [
    "weather observations", "weather", "temperature", "precipitation", "wind", "radar", "climate",
    "earthquake", "seismology", "seismic events",
  ],
  // The Netherlands only; find's region hierarchy already places it in Europe.
  regions: ["Netherlands"],
  quirks: "Open Data API key goes in the Authorization header; seismology (rdsa.knmi.nl) is public. EDR needs a separate EDR key.",
  auth: {
    in: "header",
    name: "Authorization",
    hosts: ["api.dataplatform.knmi.nl"],
    publicDatatypes: ["seismology-event", "seismology-station"],
    keyEnv: { "edr-query": "HYDRO_KEY_KNMI_EDR" },
  },
  datatypes: [
    {
      datatype: "dataset-files",
      period: { end: "now" },
      description: "Lists the files (name, size, timestamps) of one version of a KNMI Data Platform dataset, e.g. 10-minute station observations or radar composites.",
      url: `${ODA}/datasets/{datasetName}/versions/{version}/files`,
      params: [
        ...dataset,
        { name: "maxKeys", type: "number", example: "5", note: "files per page; default 10, max 1000" },
        { name: "orderBy", allowed: ["filename", "lastModified", "created"] },
        { name: "sorting", allowed: ["asc", "desc"] },
        { name: "begin", note: "e.g. KMDS__OPER_P___10M_OBS_L2_202509010000.nc; filename or timestamp to start the listing at" },
        { name: "end", note: "e.g. KMDS__OPER_P___10M_OBS_L2_202509020000.nc; filename or timestamp to end the listing at" },
        { name: "startAfterFilename", note: "legacy paging: list files after this name" },
      ],
      response: { records: (b) => (b as { files?: unknown[] })?.files },
      doc_url: ODA_DOCS,
      produces: ["knmi.filename"],
    },
    {
      datatype: "dataset-file-url",
      period: { end: "now" },
      description: "Downloads one file of a KNMI dataset (e.g. a NetCDF of 10-minute observations), via the temporary download URL the API issues for it.",
      url: `${ODA}/datasets/{datasetName}/versions/{version}/files/{filename}/url`,
      params: [
        ...dataset,
        { name: "filename", required: true, example: "KMDS__OPER_P___10M_OBS_L2_201201010000.nc", note: "a filename from dataset-files" },
      ],
      // The API answers with a signed S3 URL; the file itself is fetched from there, always
      // as bytes (S3 serves some older files, e.g. the 2012 10-minute NetCDF, as application/text).
      response: { follow: (b) => (b as { temporaryDownloadUrl?: string })?.temporaryDownloadUrl, binary: true },
      quirks: "Returns the whole file; model/radar files can be large.",
      doc_url: ODA_DOCS,
      consumes: ["knmi.filename"],
    },
    {
      datatype: "edr-query",
      shape: "station",
      period: { start: "1901-01-01", end: "now" },
      description: "Observations of an in-situ collection (10-minute, hourly or daily station data) at a point via the EDR API, as CoverageJSON or NetCDF.",
      url: `${EDR}/collections/{collectionId}/position`,
      params: [
        { name: "collectionId", required: true, example: "10-minute-in-situ-meteorological-observations", note: "e.g. hourly-in-situ-meteorological-observations, daily-in-situ-meteorological-observations" },
        { name: "coords", required: true, example: "POINT(5.1797 52.0989)", note: "WKT point, lon lat (De Bilt in the example)" },
        { name: "datetime", note: "RFC 3339 instant or interval start/end ('..' for an open end)" },
        { name: "parameter-name", note: "e.g. ta; comma-separated parameter names from the collection metadata" },
        { name: "standard_name", note: "CF standard name filter, e.g. air_temperature" },
        { name: "f", allowed: ["CoverageJSON", "netCDF4"] },
      ],
      quirks: "Needs an EDR API key (separate registration), read from HYDRO_KEY_KNMI_EDR; an Open Data API key gets HTTP 403.",
      doc_url: "https://developer.dataplatform.knmi.nl/edr-api",
      spatial_query: "point",
    },
    {
      datatype: "seismology-event",
      period: { start: "1911-05-30", end: "now" },
      description: "Earthquakes and induced events in and around the Netherlands (KNMI FDSN event service), as QuakeML or text, by time, magnitude and area.",
      url: `${FDSN}/event/1/query`,
      params: [
        { name: "starttime", type: "date", example: "2024-06-01", note: "ISO 8601" },
        { name: "endtime", type: "date", example: "2024-06-30" },
        { name: "minmag", as: "minmagnitude", type: "number", example: "1.5" },
        { name: "maxmag", as: "maxmagnitude", type: "number" },
        { name: "format", allowed: ["xml", "text"], note: "xml = QuakeML (default)" },
        { name: "minlatitude", type: "number", note: "bounding box, degrees; e.g. 50.7-53.7 N, 3.3-7.3 E for the Netherlands" },
        { name: "maxlatitude", type: "number" },
        { name: "minlongitude", type: "number" },
        { name: "maxlongitude", type: "number" },
        { name: "latitude", type: "number", note: "circle center (with longitude and maxradius), e.g. 53.3 / 6.8 for Groningen" },
        { name: "longitude", type: "number" },
        { name: "minradius", type: "number", units: "degrees" },
        { name: "maxradius", type: "number", units: "degrees" },
        { name: "limit", type: "number", note: "max events returned" },
        { name: "orderby", allowed: ["time", "time-asc", "magnitude", "magnitude-asc"] },
        { name: "eventtype", note: "e.g. earthquake, induced or triggered event, quarry blast" },
      ],
      quirks: "No matching events answers HTTP 204 (no data).",
      doc_url: "https://rdsa.knmi.nl/fdsnws/event/1/",
      spatial_query: "bbox",
    },
    {
      datatype: "seismology-station",
      description: "Seismic network, station and channel metadata (KNMI FDSN station service), as StationXML or text.",
      url: `${FDSN}/station/1/query`,
      params: [
        { name: "network", example: "NL", note: "NL (Netherlands), NA (Caribbean Netherlands), ..." },
        { name: "station", example: "HGN", note: "e.g. HGN Heimansgroeve, ALK1, ANDK" },
        { name: "level", allowed: ["network", "station", "channel", "response"] },
        { name: "format", allowed: ["xml", "text"], note: "text is not valid with level=response" },
        { name: "channel", note: "e.g. BHZ" },
        { name: "starttime", type: "date", note: "stations operating at/after this time" },
      ],
      quirks: "No match answers HTTP 204 (no data). level=response for a whole network is very large.",
      doc_url: "https://rdsa.knmi.nl/fdsnws/station/1/",
    },
  ],
};
