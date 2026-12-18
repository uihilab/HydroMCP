// Watershed Boundary Dataset (2020-10-06 snapshot) on the USGS WMA GeoServer, run by the
// same native WFS adapter as nhdplus (retrievers/wfs.ts; see nhdplus.ts for why, and
// for the GeoServer's 2026-12-31 sunset and its pygeoapi successor).

import type { SourceDef } from "../types.ts";
import { retrieveWfs } from "../../retrievers/wfs.ts";
import { wfsDatatype, WFS_SUNSET_QUIRK } from "./nhdplus.ts";

const LEVELS: [string, string][] = [
  ["02", "Region-scale watershed boundaries (2-digit HUC, 22 units). Polygons average 3.5 MB each; propertyName without SHAPE gives attributes only."],
  ["04", "Subregion-scale watershed boundaries (4-digit HUC)."],
  ["06", "Basin-scale watershed boundaries (6-digit HUC)."],
  ["08", "Subbasin-scale watershed boundaries (8-digit HUC), the level most watershed studies use."],
  ["10", "Watershed-scale boundaries (10-digit HUC)."],
  ["12", "Subwatershed-scale boundaries (12-digit HUC), the finest WBD level (101,725 units)."],
];

const FILTER_EXAMPLE: Record<string, string> = {
  "02": "huc2='07'",
  "04": "huc4='0708'",
  "06": "huc6='070802'",
  "08": "huc8='07080209'",
  "10": "huc10 LIKE '07080209%'",
  "12": "huc12 LIKE '07080209%'",
};

export const wbd: SourceDef = {
  source: "wbd",
  agency: "USGS",
  description:
    "USGS Watershed Boundary Dataset (WBD) — hydrologic unit (HUC) watershed boundary polygons for the US at " +
    "HUC 2/4/6/8/10/12 levels (regions to subwatersheds), with codes, names and areas, as GeoJSON.",
  variables: ["watershed boundaries", "watershed", "HUC", "hydrologic unit", "basin boundary", "subbasin"],
  regions: ["US", "CONUS"],
  quirks: WFS_SUNSET_QUIRK,
  native: (datatype, params) => retrieveWfs("wbd", datatype, params),
  datatypes: LEVELS.map(([n, description]) => {
    const huc = `huc${Number(n)}`;
    return wfsDatatype({
      datatype: `huc${n}`,
      typeName: `wmadata:wbd${n}_20201006`,
      geom: "SHAPE",
      description,
      attributes: `${huc} (the ${Number(n)}-digit code as text), name, states, areasqkm`,
      filterExample: FILTER_EXAMPLE[n],
      propertyExample: `${huc},name,areasqkm`,
      sortExample: "areasqkm DESC",
      granularity: "polygon",
    });
  }),
};
