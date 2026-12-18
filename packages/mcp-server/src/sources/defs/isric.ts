// ISRIC SoilGrids 2.0: the WCS coverage service (maps.isric.org, MapServer) and the
// REST point query (rest.isric.org, beta; fair use 5 calls/minute). Docs:
// https://docs.isric.org/globaldata/soilgrids/wcs.html
// https://rest.isric.org/soilgrids/v2.0/docs

import type { SourceDef } from "../types.ts";

const EPSG4326 = "http://www.opengis.net/def/crs/EPSG/0/4326";

/** MapServer answers a bad WCS request with an OWS ExceptionReport (sometimes HTTP 200). */
const owsException = (b: unknown): string | null => {
  if (typeof b !== "string" || !/ExceptionReport/.test(b)) return null;
  const m = b.match(/<(?:ows:)?ExceptionText>([\s\S]*?)<\/(?:ows:)?ExceptionText>/);
  return (m?.[1] ?? b).replace(/\s+/g, " ").trim().slice(0, 300);
};

export const isric: SourceDef = {
  source: "isric",
  agency: "ISRIC — World Soil Information",
  description:
    "ISRIC SoilGrids — global 250 m soil property maps (organic carbon, texture, pH, bulk density, nitrogen, CEC, water content) at six depths, as GeoTIFF coverages or point values.",
  variables: ["soil", "soil organic carbon", "soil properties", "soil texture", "clay", "sand", "silt", "soil pH", "bulk density", "soil water content"],
  regions: ["global"],
  datatypes: [
    {
      datatype: "soil-properties",
      description:
        "A GeoTIFF (or PNG) cut of one SoilGrids coverage — a property at one depth and statistic, e.g. soc_0-5cm_mean — over a lon/lat or Homolosine box.",
      // Protocol constants live in the URL; the service/version/request params below only
      // repeat them (MapServer accepts the duplicate). `property` fills map=/map/{property}.map.
      url: "https://maps.isric.org/mapserv?SERVICE=WCS&VERSION=2.0.1&REQUEST=GetCoverage",
      params: [
        {
          name: "property",
          required: true,
          as: "map",
          encode: (v) => `/map/${String(v)}.map`,
          example: "soc",
          note: "Selects the map file (map=/map/{property}.map); must match coverageId's prefix. bdod cec cfvo clay nitrogen ocd ocs phh2o sand silt soc wv0010 wv0033 wv1500.",
        },
        {
          name: "coverageId",
          required: true,
          example: "soc_0-5cm_mean",
          note: "{property}_{depth}_{stat}; depth 0-5cm 5-15cm 15-30cm 30-60cm 60-100cm 100-200cm; stat mean|Q0.05|Q0.5|Q0.95|uncertainty (ocs: 0-30cm only).",
        },
        {
          name: "subset",
          required: true,
          type: "array",
          array: "repeat",
          example: '["long(-4.1,-4)","lat(40,40.1)"]',
          note: "Two axis limits, sent as repeated subset=: long(..)/lat(..) with subsettingcrs EPSG:4326, or X(..)/Y(..) in native Homolosine meters.",
        },
        { name: "subsettingcrs", example: EPSG4326, note: "CRS of the subset values; needed for lon/lat degrees (default native Homolosine, EPSG:152160)." },
        { name: "outputcrs", example: EPSG4326, note: "CRS of the returned grid; default Homolosine." },
        { name: "format", example: "image/tiff", note: "image/tiff (default, GeoTIFF), GEOTIFF_INT16, image/png." },
        { name: "map", note: "Set by `property`; leave unset." },
        { name: "service", allowed: ["WCS"], note: "Protocol constant, already sent." },
        { name: "version", allowed: ["2.0.1"], note: "Protocol constant, already sent." },
        { name: "request", allowed: ["GetCoverage"], note: "Protocol constant, already sent." },
      ],
      response: { error: owsException },
      doc_url: "https://docs.isric.org/globaldata/soilgrids/wcs.html",
      coverage: "global, 250 m",
      spatial_query: "bbox",
      granularity: "gridded",
      quirks: "Keep boxes small (a few tenths of a degree): large cuts time out or return 'out of memory'.",
    },
    {
      datatype: "point-query",
      description: "SoilGrids property values (mean, median, 5/95% quantiles, uncertainty) at every depth for one lat/lon point.",
      url: "https://rest.isric.org/soilgrids/v2.0/properties/query",
      params: [
        { name: "lat", required: true, type: "number", example: "40.5" },
        { name: "lon", required: true, type: "number", example: "-4.5" },
        {
          name: "property",
          allowed: ["bdod", "cec", "cfvo", "clay", "nitrogen", "ocd", "ocs", "phh2o", "sand", "silt", "soc", "wv0010", "wv0033", "wv1500"],
          array: "repeat",
          example: "soc",
          note: "One or a list (sent as repeated property=); omitted = all.",
        },
        {
          name: "depth",
          allowed: ["0-5cm", "0-30cm", "5-15cm", "15-30cm", "30-60cm", "60-100cm", "100-200cm"],
          array: "repeat",
          example: "0-5cm",
          note: "One or a list; omitted = all. 0-30cm exists only for ocs, and ocs only at 0-30cm.",
        },
        { name: "value", allowed: ["Q0.5", "Q0.05", "Q0.95", "mean", "uncertainty"], array: "repeat", example: "mean", note: "One or a list; omitted = all." },
      ],
      // An impossible property/depth combination comes back 200 with layers: [].
      response: { records: (b) => (b as { properties?: { layers?: unknown[] } })?.properties?.layers },
      doc_url: "https://rest.isric.org/soilgrids/v2.0/docs",
      coverage: "global, 250 m",
      spatial_query: "point",
      granularity: "point",
      quirks: "Beta service, fair use 5 calls per minute.",
    },
  ],
};
