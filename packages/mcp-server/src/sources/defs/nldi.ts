// USGS Network Linked Data Index (NLDI) v3, run by the native adapter
// (retrievers/nldi.ts): it builds the v3 paths, validates COMIDs / navigation modes /
// WKT points before any request, resolves a navigation dataSource against the live
// source list (NLDI answers a misspelt one with an empty 200), and turns the empty 200s
// NLDI gives for nonexistent start features into errors.
// Docs: https://api.water.usgs.gov/nldi/docs/openapi.json (3.0.4).
// Retired in v3 and left out here (so hidden): lookups, characteristics.

import type { ParamDef, SourceDef } from "../types.ts";
import { retrieveNldi } from "../../retrievers/nldi.ts";

const NLDI = "https://api.water.usgs.gov/nldi";
const DOCS = "https://api.water.usgs.gov/nldi/docs/openapi.json";

const featureSource: ParamDef = {
  name: "featureSource",
  as: "source_name",
  required: true,
  example: "nwissite",
  note: "Feature source: comid, nwissite (USGS gauges, ids like USGS-05454500), huc12pp, WQP, ref_gage, … (linkedData lists all).",
};
const featureId: ParamDef = {
  name: "featureId",
  as: "identifier",
  required: true,
  example: "USGS-05454500",
  note: "Feature id within featureSource (a COMID when featureSource=comid).",
};
const comid: ParamDef = {
  name: "comid",
  as: "identifier",
  required: true,
  pattern: "^\\d+$",
  example: "11916315",
  note: "NHDPlus v2 COMID.",
};
const coords: ParamDef = {
  name: "coords",
  required: true,
  pattern: String.raw`^POINT\s*\(\s*-?\d+(\.\d+)?\s+-?\d+(\.\d+)?\s*\)$`,
  example: "POINT(-91.541 41.657)",
  note: "WKT point, longitude first (NAD83).",
};
const navigationMode: ParamDef = {
  name: "navigationMode",
  as: "nav_mode",
  required: true,
  allowed: ["UM", "UT", "DM", "DD"],
  example: "UM",
  note: "UM/UT upstream main stem/with tributaries; DM/DD downstream main stem/with diversions.",
};
const distance: ParamDef = {
  name: "distance",
  type: "number",
  pattern: "^\\d+(\\.\\d+)?$",
  units: "km",
  example: "10",
  note: "How far to navigate. Unset, NLDI cuts UT and DD short itself; pass e.g. 9999 for everything.",
};
const excludeGeometry: ParamDef = {
  name: "excludeGeometry",
  type: "boolean",
  example: "true",
  note: "true: attributes only (geometry null).",
};
const f: ParamDef = {
  name: "f",
  allowed: ["json", "jsonld", "html"],
  example: "jsonld",
  note: "Response format (default json = GeoJSON).",
};
const trimStart: ParamDef = {
  name: "trimStart",
  type: "boolean",
  example: "true",
  note: "Clip the first flowline at the start feature's measure (flowlines only; not from a COMID start).",
};
const trimTolerance: ParamDef = {
  name: "trimTolerance",
  type: "number",
  example: "0.1",
  note: "Tolerance for trimStart (default 0).",
};

const net = { doc_url: DOCS, spatial_query: "network", granularity: "network" } as const;

export const nldi: SourceDef = {
  source: "nldi",
  shape: "geometry",
  agency: "USGS",
  description:
    "USGS Network Linked Data Index (NLDI) — navigate the US stream network up or downstream from a gauge, reach " +
    "or point; delineate upstream drainage basins (watershed boundaries); and find gauges, water-quality sites and " +
    "HUC12 pour points linked to NHDPlus flowlines.",
  variables: [
    "basin", "upstream basin boundary", "watershed delineation", "flowlines", "upstream flowlines",
    "downstream flowlines", "network navigation", "stream network", "catchment", "comid",
  ],
  regions: ["US", "CONUS"],
  quirks:
    "Features are addressed by featureSource + featureId: comid (NHDPlus reach, e.g. 11916315), nwissite (USGS " +
    "gauge, written USGS-05454500), huc12pp, WQP, ref_gage and others (linkedData lists them). Only have a lat/lon? " +
    "getFeatureByCoordinates gives the COMID. distance is in km; without it NLDI silently cuts UT and DD short. " +
    "api.water.usgs.gov allows 3600 requests/hour per client.",
  native: retrieveNldi,
  datatypes: [
    {
      datatype: "linkedData",
      description: "The feature sources NLDI links to the stream network (comid, nwissite, huc12pp, WQP, …), with their names and URLs.",
      url: `${NLDI}/linked-data`,
      params: [],
      doc_url: DOCS,
    },
    {
      datatype: "features",
      description: "One page of the features of a source (e.g. USGS gauges or HUC12 pour points) as GeoJSON; limit defaults to 100.",
      url: `${NLDI}/linked-data/{featureSource}`,
      params: [
        { ...featureSource, example: "huc12pp" },
        { name: "limit", type: "number", pattern: "^\\d+$", example: "5", note: "Page size (default 100 here; NLDI's own 0 = no limit returns millions for comid)." },
        { name: "offset", type: "number", pattern: "^\\d+$", example: "10" },
        f,
      ],
      ...net,
    },
    {
      datatype: "getFeature",
      description: "One feature of any source by id (e.g. a USGS gauge's location, COMID, reachcode and measure), as GeoJSON.",
      url: `${NLDI}/linked-data/{featureSource}/{featureId}`,
      params: [featureSource, featureId, f],
      ...net,
      consumes: ["usgs.site_id"],
      produces: ["nhdplus.comid"],
    },
    {
      datatype: "getComid",
      description: "Geometry and attributes of one NHDPlus reach, by COMID.",
      url: `${NLDI}/linked-data/comid/{comid}`,
      params: [comid, f],
      ...net,
      consumes: ["nhdplus.comid"],
    },
    {
      datatype: "getFeatureByCoordinates",
      description: "The NHDPlus reach (COMID) whose catchment contains a lon/lat point.",
      url: `${NLDI}/linked-data/comid/position`,
      params: [coords],
      doc_url: DOCS,
      spatial_query: "point",
      granularity: "network",
      consumes: ["point"],
      produces: ["nhdplus.comid"],
    },
    {
      datatype: "getHydrologicLocation",
      description: "A lon/lat point snapped onto the nearest flowline: the COMID, reachcode and measure along the reach.",
      url: `${NLDI}/linked-data/hydrolocation`,
      params: [coords],
      doc_url: DOCS,
      spatial_query: "point",
      granularity: "network",
      consumes: ["point"],
      produces: ["nhdplus.comid"],
    },
    {
      datatype: "getBasin",
      description: "The upstream drainage basin (watershed boundary polygon) of a gauge, reach or other feature, as GeoJSON.",
      url: `${NLDI}/linked-data/{featureSource}/{featureId}/basin`,
      params: [
        featureSource,
        featureId,
        { name: "simplified", type: "boolean", example: "false", note: "Simplified polygon (default true); false = full resolution." },
        {
          name: "splitCatchment",
          type: "boolean",
          example: "true",
          note: "Split the local catchment at the feature's exact location (default false). Not for featureSource=comid. Currently fails at the vendor (HTTP 502) for station features; leave it out to get the whole catchment.",
        },
      ],
      ...net,
      consumes: ["nhdplus.comid", "usgs.site_id"],
    },
    {
      datatype: "getNavigationTypes",
      description: "The navigation modes (UM, UT, DM, DD) available from a feature, with their URLs.",
      url: `${NLDI}/linked-data/{featureSource}/{featureId}/navigation`,
      params: [featureSource, featureId],
      ...net,
    },
    {
      datatype: "getNavigationFeatures",
      description:
        "Walk the network up or downstream from a feature and return what lies along it: flowlines, or the features " +
        "of another source (e.g. every USGS gauge upstream), as GeoJSON.",
      url: `${NLDI}/linked-data/{featureSource}/{featureId}/navigation/{navigationMode}/{dataSource}`,
      params: [
        featureSource,
        featureId,
        navigationMode,
        {
          name: "dataSource",
          as: "data_source",
          required: true,
          example: "nwissite",
          note: "What to return along the path: flowlines, or any featureSource (nwissite for gauges, WQP, huc12pp). An unknown name is an error.",
        },
        distance,
        trimStart,
        trimTolerance,
        excludeGeometry,
        f,
      ],
      ...net,
      consumes: ["nhdplus.comid", "usgs.site_id"],
      produces: ["usgs.site_id", "nhdplus.comid"],
    },
    {
      datatype: "getFlowlines",
      description: "The flowlines up or downstream of an NHDPlus reach, by COMID, as GeoJSON.",
      url: `${NLDI}/linked-data/comid/{comid}/navigation/{navigationMode}/flowlines`,
      params: [
        comid,
        navigationMode,
        distance,
        { ...trimStart, example: "false", note: "NLDI refuses trimStart=true from a COMID start (400); use getNavigationFeatures from a gauge to trim." },
        trimTolerance,
        excludeGeometry,
      ],
      ...net,
      consumes: ["nhdplus.comid"],
    },
  ],
};
