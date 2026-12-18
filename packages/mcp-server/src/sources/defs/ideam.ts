// IDEAM (Colombia) WIS2-in-a-box, OGC API - Features (pygeoapi), no key.
// Docs: https://wis.ideam.gov.co/oapi/collections?f=json , OGC 17-069r4.
// HydroLang's collection id `observations` 404s; the automatic-station observations
// collection is urn:wmo:md:co-ideam:automaticas (one feature per station/time/variable).

import type { SourceDef } from "../types.ts";

export const ideam: SourceDef = {
  source: "ideam",
  agency: "Instituto de Hidrología, Meteorología y Estudios Ambientales (IDEAM)",
  description:
    "IDEAM — Colombia's hydrometeorological institute: near-real-time observations from its automatic weather stations " +
    "(air temperature, humidity, pressure, precipitation, wind) served through its WIS2 OGC API.",
  variables: ["weather observations", "temperature", "humidity", "pressure", "precipitation", "wind", "weather"],
  regions: ["Colombia"],
  datatypes: [
    {
      datatype: "observations",
      period: { start: "-P3M", end: "now" },
      description:
        "Observations from IDEAM's automatic weather stations as GeoJSON features (one per station, time and variable: air temperature, humidity, pressure, precipitation, wind), filterable by bbox, time, station and variable.",
      url: "https://wis.ideam.gov.co/oapi/collections/urn:wmo:md:co-ideam:automaticas/items",
      params: [
        { name: "f", allowed: ["json"], example: "json", note: "Response format (default json; the vendor's html is a browser page and jsonld carries only feature ids)." },
        { name: "limit", type: "number", example: "5", note: "Max features returned." },
        { name: "offset", type: "number", example: "10" },
        { name: "bbox", example: "-75,10,-74,12", note: "minLon,minLat,maxLon,maxLat" },
        { name: "datetime", example: "2026-09-20T00:00:00Z/2026-09-21T00:00:00Z", note: "RFC 3339 instant or interval (matches reportTime)." },
        { name: "wigos_station_identifier", example: "0-170-0-15015050", note: "WIGOS station id." },
        { name: "name", example: "air_temperature", note: "Observed variable, e.g. air_temperature, relative_humidity, non_coordinate_pressure." },
        { name: "sortby", example: "-reportTime", note: "Property to sort on; prefix - for descending." },
      ],
      response: { records: (b) => (b && typeof b === "object" ? (b as { features?: unknown[] }).features : null) },
      doc_url: "https://wis.ideam.gov.co/oapi/collections?f=json",
      temporal_res: "hourly",
      spatial_query: "bbox",
      granularity: "station",
    },
  ],
};
