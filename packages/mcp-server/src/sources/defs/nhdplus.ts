// NHDPlus v2 layers on the USGS WMA GeoServer (WFS 2.0.0), run by the native WFS adapter
// (retrievers/wfs.ts): it fixes the layer/version/format, puts the lon/lat box into the
// CQL as a real-shape INTERSECTS (GeoServer refuses bbox together with cql_filter and
// reads a bare EPSG:4326 box as lat/lon), bounds the page size and download, and says
// when a page is not the whole result. Docs:
// https://docs.geoserver.org/stable/en/user/services/wfs/reference/index.html
//
// Sunset: the GeoServer answers with `Deprecation: 2026-04-22` and `Sunset: 2026-12-31`.
// Its successor is the OGC API Features service at
// https://api.water.usgs.gov/fabric/pygeoapi (same layers, plus WBD 2025). Moving to it
// is a separate decision; this definition still targets the GeoServer.
//
// wbd.ts builds its datatypes with wfsDatatype() from this file (same server, same adapter).

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";
import { retrieveWfs } from "../../retrievers/wfs.ts";

export const WFS_URL = "https://api.water.usgs.gov/geoserver/wmadata/ows";
const WFS_DOCS = "https://docs.geoserver.org/stable/en/user/services/wfs/reference/index.html";

export const WFS_SUNSET_QUIRK =
  "USGS WMA GeoServer (WFS 2.0.0). Deprecated: Sunset 2026-12-31; successor " +
  "https://api.water.usgs.gov/fabric/pygeoapi (OGC API Features). Give bbox, cql_filter, or both " +
  "(the tool merges them into one CQL). limit defaults to 200 (max 2000); a full page reports the total " +
  "that match. USGS's firewall 403s some filters with several quoted conditions. api.water.usgs.gov " +
  "allows 3600 requests/hour per client.";

export interface WfsLayer {
  datatype: string;
  typeName: string;
  /** Geometry column: the_geom (NHDPlus) or SHAPE (WBD). */
  geom: string;
  description: string;
  /** Filterable attributes, for the cql_filter note. */
  attributes: string;
  filterExample: string;
  propertyExample: string;
  sortExample: string;
  granularity: string;
  produces?: string[];
}

export function wfsParams(l: WfsLayer): ParamDef[] {
  return [
    {
      name: "bbox",
      type: "array",
      example: "[-91.6, 41.6, -91.5, 41.7]",
      note: "[west, south, east, north] in degrees (lon/lat). Combines with cql_filter (both must hold).",
    },
    {
      name: "cql_filter",
      example: l.filterExample,
      note:
        `GeoServer ECQL filter on this layer's attributes: ${l.attributes}. One complete expression ` +
        `(balanced quotes and parentheses).`,
    },
    {
      name: "propertyName",
      example: l.propertyExample,
      note: `Comma-separated attributes to return. Leave out the geometry (${l.geom}) for attributes only.`,
    },
    {
      name: "limit",
      as: "count",
      type: "number",
      pattern: "^\\d+$",
      example: "20",
      note: "Features per request, 1-2000 (default 200). When more match, the reply gives the total.",
    },
    { name: "offset", as: "startIndex", type: "number", pattern: "^\\d+$", example: "0", note: "Skip this many features, to page through a large result." },
    { name: "sortBy", example: l.sortExample, note: "WFS 2.0 sort: 'attr ASC|DESC', comma-separated for several." },
    { name: "srsName", example: "EPSG:3857", note: "Output CRS (default EPSG:4269 lon/lat). The bbox is always lon/lat." },
  ];
}

export function wfsDatatype(l: WfsLayer): DatatypeDef {
  return {
    datatype: l.datatype,
    description: l.description,
    url: `${WFS_URL}?typeNames=${l.typeName}`,
    params: wfsParams(l),
    oneOf: [{ name: "selection", params: ["bbox", "cql_filter"], exclusive: false }],
    doc_url: WFS_DOCS,
    spatial_query: "bbox",
    granularity: l.granularity,
    consumes: ["bbox"],
    produces: l.produces ?? [],
  };
}

const NHD = "the_geom";

export const nhdplus: SourceDef = {
  source: "nhdplus",
  shape: "geometry",
  agency: "USGS",
  description:
    "USGS NHDPlus v2 (National Hydrography Dataset) via the WMA GeoServer — stream flowlines, lakes and waterbodies, " +
    "reach catchments, and GAGES-II streamgage locations for the conterminous US, as GeoJSON.",
  variables: ["stream flowlines", "flowlines", "streams", "rivers", "stream network", "waterbodies", "lakes", "catchments", "gages", "hydrography"],
  regions: ["US", "CONUS"],
  quirks: WFS_SUNSET_QUIRK,
  native: (datatype, params) => retrieveWfs("nhdplus", datatype, params),
  datatypes: [
    wfsDatatype({
      datatype: "flowlines",
      typeName: "wmadata:nhdflowline_network",
      geom: NHD,
      description: "NHDPlus stream and river flowlines (reaches) in an area or matching a filter, with COMID, name, stream order and length.",
      attributes: "comid, gnis_name, reachcode, streamorde, ftype, lengthkm",
      filterExample: "streamorde >= 5",
      propertyExample: "comid,gnis_name,streamorde,lengthkm",
      sortExample: "lengthkm DESC",
      granularity: "network",
      produces: ["nhdplus.comid"],
    }),
    wfsDatatype({
      datatype: "waterbodies",
      typeName: "wmadata:nhdwaterbody",
      geom: NHD,
      description: "NHDPlus lakes, reservoirs and ponds (polygons) in an area or matching a filter.",
      attributes: "comid, gnis_name, reachcode, ftype, areasqkm",
      filterExample: "comid=17539867",
      propertyExample: "comid,gnis_name,areasqkm",
      sortExample: "areasqkm DESC",
      granularity: "polygon",
    }),
    wfsDatatype({
      datatype: "catchments",
      typeName: "wmadata:catchmentsp",
      geom: NHD,
      description: "NHDPlus catchments: each reach's local drainage-area polygon (featureid is the reach COMID).",
      attributes: "featureid (the reach COMID), areasqkm",
      filterExample: "featureid=11916315",
      propertyExample: "featureid,areasqkm",
      sortExample: "areasqkm DESC",
      granularity: "polygon",
      produces: ["nhdplus.comid"],
    }),
    wfsDatatype({
      datatype: "gages",
      typeName: "wmadata:gagesii",
      geom: NHD,
      description: "GAGES-II USGS streamgage locations with drainage area and reference/non-reference class (staid is the site number).",
      attributes: "staid (site number), staname, state, drain_sqkm, class ('Ref' or 'Non-ref'), huc02",
      filterExample: "state='IA'",
      propertyExample: "staid,staname,drain_sqkm",
      sortExample: "drain_sqkm DESC",
      granularity: "station",
      produces: ["usgs.site_id"],
    }),
  ],
};
