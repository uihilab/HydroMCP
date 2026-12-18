// FAO Fisheries and Aquaculture GeoServer: WMS GetMap renders of its reference layers
// (FAO major fishing areas, EEZs, countries, continents). No key. Capabilities:
// https://www.fao.org/fishery/geoserver/wms?service=WMS&version=1.3.0&request=GetCapabilities

import type { SourceDef } from "../types.ts";

/** GeoServer answers a bad GetMap with a ServiceExceptionReport under HTTP 200. */
const wmsException = (b: unknown): string | null => {
  if (typeof b !== "string" || !/ServiceExceptionReport|ExceptionReport/.test(b)) return null;
  const m = b.match(/<ServiceException([^>]*)>([\s\S]*?)<\/ServiceException>/);
  const code = m?.[1].match(/code="([^"]*)"/)?.[1];
  return `${code ? `${code}: ` : ""}${(m?.[2] ?? b).replace(/\s+/g, " ").trim()}`.slice(0, 300);
};

export const fao: SourceDef = {
  source: "fao",
  agency: "Food and Agriculture Organization of the United Nations (FAO)",
  description:
    "FAO Fisheries GeoServer — global fisheries reference maps (FAO major fishing areas, exclusive economic zones, countries, continents) rendered via WMS as PNG, JPEG, GeoTIFF, SVG or KML.",
  variables: ["fisheries", "fishing areas", "FAO major fishing areas", "exclusive economic zones", "marine boundaries", "country boundaries"],
  regions: ["global"],
  datatypes: [
    {
      datatype: "fisheries-wms",
      description: "A rendered map (image or KML) of one or more FAO fisheries layers over a bounding box, via WMS GetMap.",
      url: "https://www.fao.org/fishery/geoserver/wms",
      // Protocol constants; the service/request params only repeat them (GeoServer accepts it).
      fixed: { service: "WMS", request: "GetMap" },
      params: [
        { name: "layers", required: true, example: "fifao:FAO_MAJOR", note: "Comma-separated, e.g. fifao:FAO_MAJOR, fifao:UN_CONTINENT2, fifao:ISO3_COUNTRY, fifao:EEZ (see GetCapabilities)." },
        { name: "bbox", required: true, example: "-90,-180,90,180", note: "minY,minX,maxY,maxX for WMS 1.3.0 with EPSG:4326 (lat,lon order); lon,lat in 1.1.1." },
        { name: "crs", required: true, example: "EPSG:4326" },
        { name: "width", required: true, type: "number", example: "400", units: "px" },
        { name: "height", required: true, type: "number", example: "200", units: "px" },
        {
          name: "format",
          required: true,
          example: "image/png",
          note: "image/png, image/jpeg, image/geotiff, image/svg+xml, application/vnd.google-earth.kml+xml (KML of a global layer can be tens of MB).",
        },
        { name: "styles", example: "", note: "Empty = each layer's default style." },
        { name: "transparent", allowed: ["TRUE", "FALSE"], note: "Transparent background (PNG)." },
        { name: "service", allowed: ["WMS"], note: "Protocol constant, already sent." },
        { name: "version", example: "1.3.0", note: "Default 1.3.0; 1.1.1/1.1.0 take lon,lat bbox order." },
        { name: "request", allowed: ["GetMap"], note: "Protocol constant, already sent." },
      ],
      response: { error: wmsException },
      doc_url: "https://www.fao.org/fishery/geoserver/wms?service=WMS&version=1.3.0&request=GetCapabilities",
      coverage: "global",
      spatial_query: "bbox",
      granularity: "gridded",
    },
  ],
};
