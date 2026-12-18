// USGS 3D Elevation Program (3DEP) ArcGIS ImageServer, run by the native adapter
// (retrievers/threedep.ts): exportImage needs a pixel size computed from the bbox and the
// ground resolution, identify needs the point's CRS inside the geometry JSON, and both
// answer failures with HTTP 200 (a JSON error body, or value "NoData").
// Docs: https://developers.arcgis.com/rest/services-reference/enterprise/export-image/
// Service: https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer?f=json
// HydroLang's `variables` and format geotiff|json|georaster were client-side options, not
// vendor params, so they are not declared here.

import type { ParamDef, SourceDef } from "../types.ts";
import { retrieveThreeDEP } from "../../retrievers/threedep.ts";

const SERVICE = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer";

const dataset: ParamDef = {
  name: "dataset",
  allowed: ["3dep-dem"],
  example: "3dep-dem",
  note: "The one 3DEP elevation service (default). Selects the service URL; not sent as a param.",
};

// rasterFunctionInfos of the service (?f=json, 2026-09-25).
const RASTER_FUNCTIONS = [
  "Hillshade Gray", "Aspect Degrees", "Aspect Map", "Contour 25", "Hillshade Elevation Tinted",
  "Hillshade Gray-Stretch", "Hillshade Multidirectional", "Preset 2ft Contour Interval",
  "Preset 5ft Contour Interval", "Preset 10ft Contour Interval", "Slope Map", "Slope Degrees",
  "Contour Smoothed 25", "None",
];

const NUMBER = "^-?\\d+(\\.\\d+)?$";

export const threedep: SourceDef = {
  source: "threedep",
  agency: "USGS",
  description:
    "USGS 3D Elevation Program (3DEP) — seamless digital elevation model (DEM) for the US (down to 1 m), as " +
    "GeoTIFF subsets for a bounding box (or rendered hillshade/slope/aspect/contours), or the elevation at a point.",
  variables: ["elevation", "digital elevation model", "DEM", "topography", "hillshade", "slope"],
  regions: ["US", "CONUS", "Alaska", "Hawaii"],
  quirks:
    "Raster sizes are derived from bbox and resolution, capped at the service's 8000 x 8000 pixels. Raw elevation " +
    "(no renderingRule) is 32-bit float: use tiff/lerc/bip/bsq for values; png/jpg/gif carry a stretched image, and " +
    "bmp or RSP_Majority on raw elevation are refused by the service.",
  native: retrieveThreeDEP,
  datatypes: [
    {
      datatype: "grid-data",
      description: "A 3DEP elevation raster (GeoTIFF by default, meters) for a bounding box at a chosen ground resolution, or a rendered product (hillshade, slope, aspect, contours).",
      url: `${SERVICE}/exportImage`,
      params: [
        dataset,
        { name: "bbox", required: true, type: "array", example: "[-91.55, 41.65, -91.54, 41.66]", note: "[west, south, east, north] in degrees (lon/lat)." },
        {
          name: "resolution",
          allowed: ["1", "3", "5", "10", "30"],
          example: "10",
          units: "m",
          note: "Ground resolution (default 30). With imageSR a UTM zone, 5070 or 3857 the cells are exactly this; in lon/lat (the default) about this on the ground. The reply says the cell size.",
        },
        {
          name: "format",
          allowed: ["tiff", "png", "png8", "png24", "png32", "jpg", "jpgpng", "bmp", "gif", "bip", "bsq", "lerc"],
          example: "tiff",
          note: "Output format (default tiff). tiff/lerc/bip/bsq keep the float elevations; image formats are display renderings.",
        },
        {
          name: "renderingRule",
          allowed: RASTER_FUNCTIONS,
          example: "Hillshade Gray",
          note: "Server-side raster function by name; sent as {\"rasterFunction\": name}.",
        },
        {
          name: "interpolation",
          allowed: ["RSP_BilinearInterpolation", "RSP_CubicConvolution", "RSP_Majority", "RSP_NearestNeighbor"],
          example: "RSP_NearestNeighbor",
          note: "Resampling (default bilinear). RSP_Majority is for categorical output (rendered products), not raw elevation.",
        },
        { name: "imageSR", pattern: "^\\d+$", example: "5070", note: "Output CRS as an EPSG/ESRI wkid (default 4326 lon/lat; e.g. 5070 CONUS Albers, 3857)." },
      ],
      doc_url: "https://developers.arcgis.com/rest/services-reference/enterprise/export-image/",
      spatial_query: "bbox",
      granularity: "gridded",
      consumes: ["bbox"],
      produces: ["raster"],
    },
    {
      datatype: "point-data",
      description: "The 3DEP elevation (meters) at one latitude/longitude.",
      url: `${SERVICE}/identify`,
      params: [
        dataset,
        { name: "latitude", as: "geometry", required: true, type: "number", pattern: NUMBER, example: "41.657" },
        { name: "longitude", as: "geometry", required: true, type: "number", pattern: NUMBER, example: "-91.541" },
      ],
      doc_url: "https://developers.arcgis.com/rest/services-reference/enterprise/identify-image-service/",
      spatial_query: "point",
      granularity: "point",
      consumes: ["point"],
    },
    {
      datatype: "dataset-info",
      description: "The 3DEP elevation service's description: extent, native resolution, CRS, pixel type, size limits and available raster functions.",
      url: `${SERVICE}?f=json`,
      params: [dataset],
      doc_url: "https://developers.arcgis.com/rest/services-reference/enterprise/image-service/",
    },
  ],
};
