// JRC Global Surface Water (1984-2024) XYZ map tiles, public on Google Cloud Storage.
// HydroLang's template (global-surface-water.appspot.com/map_v1/2021/change/...) is dead
// (404); the current tiles are at storage.googleapis.com/water-world/tiles2024/{layer}/
// {z}/{x}/{y}.png, max zoom 13. Each tile comes back as a PNG (a styled map image, not
// the underlying percentages). Docs: https://global-surface-water.appspot.com/download

import type { DatatypeDef, SourceDef } from "../types.ts";

const TILES = "https://storage.googleapis.com/water-world/tiles2024";

const INT = "^\\d+$";

const tiles: DatatypeDef = {
  datatype: "global-surface-water",
  description:
    "One JRC Global Surface Water map tile (256 px PNG, Web Mercator XYZ, zoom 0-13) for a layer: occurrence, " +
    "change in occurrence, seasonality, recurrence or transitions of surface water, 1984-2024.",
  url: `${TILES}/{layer}/{z}/{x}/{y}.png`,
  params: [
    { name: "z", required: true, type: "number", pattern: INT, example: "4", note: "Zoom level, 0-13." },
    { name: "x", required: true, type: "number", pattern: INT, example: "3", note: "Tile column (0 to 2^z - 1)." },
    { name: "y", required: true, type: "number", pattern: INT, example: "5", note: "Tile row from the top (0 to 2^z - 1)." },
    {
      name: "layer",
      allowed: ["change", "occurrence", "seasonality", "recurrence", "transitions"],
      default: "change", // HydroLang's fixed layer
      example: "occurrence",
      note: "Map layer. (HydroLang's 'extent' is left out: documented, but published in neither the 2021 nor the 2024 tiles.)",
    },
  ],
  doc_url: "https://global-surface-water.appspot.com/download",
  granularity: "gridded",
  produces: ["raster"],
};

export const hydro_geospatial: SourceDef = {
  source: "hydro_geospatial",
  agency: "European Commission JRC / Google",
  description:
    "JRC Global Surface Water — global 30 m maps of where and when surface water (lakes, rivers, wetlands) occurred " +
    "1984-2024: occurrence, change, seasonality, recurrence and transitions, as XYZ map tiles.",
  variables: ["surface water", "surface water occurrence", "surface water change", "water extent", "inundation", "lakes", "wetlands"],
  regions: ["global", "worldwide"],
  quirks: "Map tiles (styled PNG), zoom 0-13; convert lon/lat to tile x/y at the chosen zoom first.",
  datatypes: [tiles],
};
