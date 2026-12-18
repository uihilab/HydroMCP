import type { DomainSpec, EndpointSpec, ExtraCase, HostLimit, ParamSpec } from "../lib/spec.ts";

// Iowa City context: gauge USGS-05454500 (Iowa River at Iowa City) sits on COMID 11916315,
// in HUC8 07080209. All baselines below were checked live with curl on 2026-09-25.

// api.water.usgs.gov (NLDI + WMA GeoServer) sits behind api-umbrella, which answers every
// request with `X-Ratelimit-Limit: 3600` (per hour, per client) — i.e. 1 request/second.
const USGS_API: HostLimit = {
  host: "api.water.usgs.gov",
  concurrency: 2,
  minIntervalMs: 1000,
  basis: "X-Ratelimit-Limit: 3600 (per hour) response header from api-umbrella, seen 2026-09-25",
};

// ---------------------------------------------------------------- NLDI v3
const NLDI = "https://api.water.usgs.gov/nldi";
const NLDI_DOCS = ["https://api.water.usgs.gov/nldi/docs/openapi.json", "https://waterdata.usgs.gov/blog/nldi-intro/"];
const GAUGE = { featureSource: "nwissite", featureId: "USGS-05454500" };

const featureSource: ParamSpec = {
  name: "featureSource", vendorName: "source_name", required: true,
  note: "Open set, listed by linkedData (comid, nwissite, huc12pp, WQP, ref_gage, ...).",
};
const featureId: ParamSpec = { name: "featureId", vendorName: "identifier", required: true };
const navigationMode: ParamSpec = { name: "navigationMode", vendorName: "nav_mode", required: true, enum: ["UM", "UT", "DM", "DD"] };
const distance: ParamSpec = {
  name: "distance", example: 10,
  note: "km, query param in v3 (HydroLang put it in the path, which 404s). Unset: NLDI caps UT/DD itself.",
};
const excludeGeometry: ParamSpec = { name: "excludeGeometry", example: true, note: "Attributes only (geometry null)." };
const fmt: ParamSpec = {
  name: "f", enum: ["json", "jsonld", "html"], example: "jsonld",
  note: "Response format; anything else is a 400 'Must be one of: html, json, jsonld'.",
};

// ---------------------------------------------------------------- WMA GeoServer WFS
const WFS = "https://api.water.usgs.gov/geoserver/wmadata/ows";
const WFS_DOCS = [
  "https://docs.geoserver.org/stable/en/user/services/wfs/reference/index.html",
  "https://docs.geoserver.org/stable/en/user/services/wfs/vendor/index.html",
  "https://api.water.usgs.gov/geoserver/wmadata/ows?service=WFS&request=GetCapabilities&version=2.0.0",
];
const WFS_NOTE =
  "WFS 2.0.0 GetFeature. service/version/request/typeName/outputFormat are protocol fields the adapter owns. " +
  "GeoServer is deprecated (Deprecation header 2026-04-22, Sunset 2026-12-31); successor: " +
  "https://api.water.usgs.gov/fabric/pygeoapi (OGC API Features, same layers + WBD 2025).";
const IOWA_CITY_BOX = [-91.6, 41.6, -91.5, 41.7];

interface Layer {
  datatype: string;
  typeName: string;
  bbox: number[];
  byFilter: string;
  propertyName: string;
  sortBy: string;
  /** Baseline alternative: "area" (bbox) or "filter" (cql_filter). */
  base: "area" | "filter";
  /** Extra baseline params (e.g. propertyName to keep a HUC2 polygon out of the download). */
  baseExtra?: Record<string, string | number>;
  extra?: ExtraCase[];
}

function wfsEndpoint(l: Layer): EndpointSpec {
  const area = { bbox: l.bbox };
  const filter = { cql_filter: l.byFilter };
  return {
    datatype: l.datatype,
    endpoint: `${WFS} (typeNames=${l.typeName})`,
    docs: WFS_DOCS,
    note: WFS_NOTE,
    params: [
      {
        name: "bbox",
        note: "Vendor form 'minx,miny,maxx,maxy,CRS'; our form [W,S,E,N] lon/lat. GeoServer refuses bbox together with cql_filter.",
      },
      { name: "cql_filter", note: "GeoServer vendor parameter (ECQL)." },
      { name: "propertyName", example: l.propertyName },
      { name: "limit", vendorName: "count", example: 5, note: "WFS 2.0 page size (maxFeatures is WFS 1.x)." },
      { name: "offset", vendorName: "startIndex", example: 1 },
      { name: "sortBy", example: l.sortBy, note: "WFS 2.0 'attr ASC|DESC'." },
      { name: "srsName", example: "EPSG:3857", note: "Output CRS; default EPSG:4326." },
    ],
    baseline: { ...(l.base === "area" ? area : filter), limit: 20, ...(l.baseExtra ?? {}) },
    oneOf: [{ name: "selection", alternatives: [area, filter] }],
    extra: l.extra,
  };
}

const wfsNegatives = (badAttrFilter: string, unbalanced: string, both: Record<string, unknown>): ExtraCase[] => [
  { id: "bad-attribute", desc: "cql_filter on a column the layer lacks", params: { cql_filter: badAttrFilter }, expect: "reject", replace: true },
  { id: "unbalanced-filter", desc: "cql_filter with an unclosed quote", params: { cql_filter: unbalanced }, expect: "reject", replace: true },
  {
    id: "bbox-and-filter",
    desc: "bbox and cql_filter together (raw GeoServer refuses the pair; tool merges them into one CQL)",
    params: both as Record<string, string>,
    replace: true,
  },
];

// ---------------------------------------------------------------- 3DEP ImageServer
const THREEDEP = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer";
const dataset: ParamSpec = {
  name: "dataset", enum: ["3dep-dem"], example: "3dep-dem", echo: false,
  note: "HydroLang selector for the one ImageServer; mapped to the service URL, so never in the request.",
};
const RASTER_FUNCTIONS = [
  "Hillshade Gray", "Aspect Degrees", "Aspect Map", "Contour 25", "Hillshade Elevation Tinted",
  "Hillshade Gray-Stretch", "Hillshade Multidirectional", "Preset 2ft Contour Interval",
  "Preset 5ft Contour Interval", "Preset 10ft Contour Interval", "Slope Map", "Slope Degrees",
  "Contour Smoothed 25", "None",
];

export const hydrofabric: DomainSpec = {
  domain: "hydrofabric",
  sources: [
    // ============================================================ nldi
    {
      source: "nldi",
      hosts: [USGS_API],
      find: [
        { variable: "upstream basin boundary", region: "Iowa" },
        { variable: "upstream flowlines navigation" },
      ],
      endpoints: [
        {
          datatype: "lookups",
          endpoint: `${NLDI}/lookups`,
          docs: NLDI_DOCS,
          status: "retired",
          note: "Not in NLDI v3 OpenAPI (3.0.4); 404 live 2026-09-25. No v3 replacement.",
          params: [],
          baseline: {},
        },
        {
          datatype: "characteristics",
          endpoint: `${NLDI}/lookups/{characteristicType}/characteristics`,
          docs: NLDI_DOCS,
          status: "retired",
          note: "Not in NLDI v3 OpenAPI; /lookups/local/characteristics and /comid/{id}/tot 404 live 2026-09-25.",
          params: [{ name: "characteristicType", required: true }],
          baseline: { characteristicType: "local" },
        },
        {
          datatype: "linkedData",
          endpoint: `${NLDI}/linked-data`,
          docs: NLDI_DOCS,
          params: [],
          baseline: {},
        },
        {
          datatype: "features",
          endpoint: `${NLDI}/linked-data/{source_name}`,
          docs: NLDI_DOCS,
          note: "Vendor default limit=0 means no limit (comid = 2.7M features).",
          params: [
            { ...featureSource, samples: ["huc12pp", "WQP", "ref_gage", "comid"] },
            { name: "limit", example: 5, note: "0 = no limit (vendor default)." },
            { name: "offset", example: 10 },
            fmt,
          ],
          baseline: { featureSource: "nwissite", limit: 5 },
          extra: [{ id: "bad-source", desc: "unknown feature source (vendor 404 'No such source')", params: { featureSource: "nosuchsource" }, expect: "reject" }],
        },
        {
          // Vendor's GetFeatureByIdentifier, which HydroLang only exposes for comid (getComid).
          datatype: "getFeature",
          endpoint: `${NLDI}/linked-data/{source_name}/{identifier}`,
          docs: NLDI_DOCS,
          note: "Not in HydroLang: any source's feature by id (gauge -> location, comid, reachcode, measure).",
          params: [featureSource, featureId, fmt],
          baseline: GAUGE,
          extra: [
            { id: "huc12pp", desc: "a HUC12 pour point", params: { featureSource: "huc12pp", featureId: "070802090402" } },
            { id: "missing", desc: "nonexistent gauge", params: { featureId: "NOTAGAUGE" }, expect: "reject" },
          ],
        },
        {
          datatype: "getComid",
          endpoint: `${NLDI}/linked-data/comid/{comid}`,
          docs: NLDI_DOCS,
          note: "HydroLang's example URL (/linked-data/13297246) omits the /comid segment.",
          params: [{ name: "comid", vendorName: "identifier", required: true }, fmt],
          baseline: { comid: "11916315" },
          extra: [{ id: "missing", desc: "COMID that does not exist (vendor 404)", params: { comid: "1" }, expect: "reject" }],
        },
        {
          datatype: "getFeatureByCoordinates",
          endpoint: `${NLDI}/linked-data/comid/position?coords=POINT(lon lat)`,
          docs: NLDI_DOCS,
          params: [{ name: "coords", required: true, note: "WKT point, NAD83 lon/lat." }],
          baseline: { coords: "POINT(-91.541 41.657)" },
          extra: [
            { id: "ocean", desc: "point with no catchment (vendor 404)", params: { coords: "POINT(-40 30)" }, expect: "reject" },
            { id: "not-wkt", desc: "coords not WKT", params: { coords: "41.657,-91.541" }, expect: "reject" },
          ],
        },
        {
          datatype: "getHydrologicLocation",
          endpoint: `${NLDI}/linked-data/hydrolocation?coords=POINT(lon lat)`,
          docs: NLDI_DOCS,
          params: [{ name: "coords", required: true, note: "WKT point, NAD83 lon/lat." }],
          baseline: { coords: "POINT(-91.541 41.657)" },
          extra: [{ id: "not-wkt", desc: "coords not WKT", params: { coords: "41.657,-91.541" }, expect: "reject" }],
        },
        {
          datatype: "getBasin",
          endpoint: `${NLDI}/linked-data/{source_name}/{identifier}/basin`,
          docs: NLDI_DOCS,
          params: [
            featureSource,
            featureId,
            { name: "simplified", example: false, note: "Default true." },
            {
              name: "splitCatchment", example: true,
              note: "Default false. 400 for comid; 502 'NoneType has no attribute lower' for nwissite/huc12pp (vendor bug, 2026-09-25).",
            },
          ],
          baseline: GAUGE,
          extra: [
            { id: "comid-start", desc: "basin of a reach", params: { featureSource: "comid", featureId: "11916315" } },
            { id: "missing", desc: "nonexistent gauge", params: { featureId: "NOTAGAUGE" }, expect: "reject" },
          ],
        },
        {
          datatype: "getNavigationTypes",
          endpoint: `${NLDI}/linked-data/{source_name}/{identifier}/navigation`,
          docs: NLDI_DOCS,
          note: "v3 path is /navigation (HydroLang's /navigation-types 404s). Vendor answers 200 for any id.",
          params: [featureSource, featureId],
          baseline: GAUGE,
          extra: [{ id: "missing", desc: "nonexistent gauge", params: { featureId: "NOTAGAUGE" }, expect: "reject" }],
        },
        {
          datatype: "getNavigationFeatures",
          endpoint: `${NLDI}/linked-data/{source_name}/{identifier}/navigation/{nav_mode}/{data_source}`,
          docs: NLDI_DOCS,
          params: [
            featureSource,
            featureId,
            navigationMode,
            {
              name: "dataSource", vendorName: "data_source", required: true,
              samples: ["flowlines", "huc12pp", "WQP"],
              note: "flowlines or any linkedData source; vendor returns 200 + empty for unknown names.",
            },
            distance,
            // Spec fix (2026-09-25): the OpenAPI routes data_source=flowlines to the flowlines
            // operation, which takes trimStart/trimTolerance; this is the only way to trim
            // at a gauge, since getFlowlines starts from a COMID (where trimStart is a 400).
            { name: "trimStart", example: true, note: "Flowlines only: clip the first flowline at the feature's measure." },
            { name: "trimTolerance", example: 0.1, note: "Default 0; used with trimStart." },
            excludeGeometry,
            fmt,
          ],
          baseline: { ...GAUGE, navigationMode: "UM", dataSource: "nwissite", distance: 50 },
          extra: [
            { id: "bad-datasource", desc: "misspelled dataSource (vendor: silent empty 200)", params: { dataSource: "nwissites" }, expect: "reject" },
            { id: "trimmed-flowlines", desc: "flowlines trimmed at the gauge", params: { dataSource: "flowlines", distance: 10, trimStart: true, trimTolerance: 0.1 } },
            { id: "missing", desc: "walk from a nonexistent gauge", params: { featureId: "NOTAGAUGE" }, expect: "reject" },
          ],
        },
        {
          datatype: "getFlowlines",
          endpoint: `${NLDI}/linked-data/comid/{comid}/navigation/{nav_mode}/flowlines`,
          docs: NLDI_DOCS,
          note: "Vendor path takes any {source_name}/{identifier}; HydroLang fixes source=comid.",
          params: [
            { name: "comid", vendorName: "identifier", required: true },
            navigationMode,
            distance,
            // Spec fix (2026-09-25): example was true, but from a comid start the vendor answers
            // 400 "Cannot use trimStart with comid source." (curl .../comid/11916315/navigation/UM/
            // flowlines?trimStart=true). false is the only value this endpoint can take; true
            // is covered as a reject case below, and on getNavigationFeatures from a gauge.
            { name: "trimStart", example: false, note: "Clip the start flowline at the feature's measure. Default false; true is a 400 from a comid start." },
            { name: "trimTolerance", example: 0.1, note: "Default 0; used with trimStart." },
            excludeGeometry,
          ],
          baseline: { comid: "11916315", navigationMode: "UM", distance: 10 },
          extra: [
            { id: "trimstart-comid", desc: "trimStart=true from a COMID (vendor 400 'Cannot use trimStart with comid source')", params: { trimStart: true }, expect: "reject" },            { id: "bad-mode", desc: "invalid navigation mode (vendor 400)", params: { navigationMode: "XX" }, expect: "reject" },
            { id: "missing", desc: "COMID that does not exist", params: { comid: "1" }, expect: "reject" },
          ],
        },
      ],
    },

    // ============================================================ nhdplus
    {
      source: "nhdplus",
      hosts: [USGS_API],
      find: [
        { variable: "stream flowlines", region: "Iowa" },
        { variable: "lakes and waterbodies", region: "United States" },
        { variable: "catchments" },
      ],
      endpoints: [
        wfsEndpoint({
          datatype: "flowlines", typeName: "wmadata:nhdflowline_network", base: "area",
          bbox: IOWA_CITY_BOX, byFilter: "comid=11916315",
          propertyName: "comid,gnis_name,streamorde,lengthkm", sortBy: "lengthkm DESC",
          extra: wfsNegatives("nosuchcol=1", "gnis_name='Iowa River", { bbox: IOWA_CITY_BOX, cql_filter: "streamorde >= 3", limit: 20 }),
        }),
        wfsEndpoint({
          datatype: "waterbodies", typeName: "wmadata:nhdwaterbody", base: "area",
          bbox: [-91.65, 41.7, -91.5, 41.8], byFilter: "comid=17539867",
          propertyName: "comid,gnis_name,areasqkm", sortBy: "areasqkm DESC",
        }),
        wfsEndpoint({
          datatype: "catchments", typeName: "wmadata:catchmentsp", base: "area",
          bbox: IOWA_CITY_BOX, byFilter: "featureid=11916315",
          propertyName: "featureid,areasqkm", sortBy: "areasqkm DESC",
        }),
        wfsEndpoint({
          datatype: "gages", typeName: "wmadata:gagesii", base: "filter",
          bbox: IOWA_CITY_BOX, byFilter: "state='IA'",
          propertyName: "staid,staname,drain_sqkm", sortBy: "drain_sqkm DESC",
          extra: [
            { id: "reversed-bbox", desc: "bbox with west > east", params: { bbox: [-91.5, 41.6, -91.6, 41.7] }, expect: "reject", replace: true },
          ],
        }),
      ],
    },

    // ============================================================ wbd
    {
      source: "wbd",
      hosts: [USGS_API],
      find: [
        { variable: "watershed boundaries HUC" },
        { variable: "HUC8 subbasin boundary", region: "Iowa" },
      ],
      endpoints: [
        wfsEndpoint({
          datatype: "huc02", typeName: "wmadata:wbd02_20201006", base: "filter",
          bbox: IOWA_CITY_BOX, byFilter: "huc2 LIKE '0%'",
          propertyName: "huc2,name,areasqkm", sortBy: "areasqkm DESC",
          baseExtra: { propertyName: "huc2,name,areasqkm" }, // HUC2 polygons average 3.5 MB
        }),
        wfsEndpoint({
          datatype: "huc04", typeName: "wmadata:wbd04_20201006", base: "filter",
          bbox: IOWA_CITY_BOX, byFilter: "huc4 LIKE '07%'",
          propertyName: "huc4,name,areasqkm", sortBy: "areasqkm DESC",
          baseExtra: { propertyName: "huc4,name,areasqkm" },
        }),
        wfsEndpoint({
          datatype: "huc06", typeName: "wmadata:wbd06_20201006", base: "filter",
          bbox: IOWA_CITY_BOX, byFilter: "huc6 LIKE '07080%'",
          propertyName: "huc6,name,areasqkm", sortBy: "areasqkm DESC",
        }),
        wfsEndpoint({
          datatype: "huc08", typeName: "wmadata:wbd08_20201006", base: "filter",
          bbox: IOWA_CITY_BOX, byFilter: "huc8 LIKE '070802%'",
          propertyName: "huc8,name,areasqkm", sortBy: "areasqkm DESC",
          extra: wfsNegatives("huc12='07080209'", "huc8='0708", { bbox: IOWA_CITY_BOX, cql_filter: "huc8 LIKE '0708%'" }),
        }),
        wfsEndpoint({
          datatype: "huc10", typeName: "wmadata:wbd10_20201006", base: "area",
          bbox: IOWA_CITY_BOX, byFilter: "huc10 LIKE '07080209%'",
          propertyName: "huc10,name,areasqkm", sortBy: "areasqkm DESC",
        }),
        wfsEndpoint({
          datatype: "huc12", typeName: "wmadata:wbd12_20201006", base: "filter",
          bbox: IOWA_CITY_BOX, byFilter: "huc12 LIKE '07080209%'",
          propertyName: "huc12,name,areasqkm", sortBy: "areasqkm DESC",
        }),
      ],
    },

    // ============================================================ threedep
    {
      source: "threedep",
      find: [
        { variable: "elevation", region: "Iowa" },
        { variable: "digital elevation model" },
      ],
      endpoints: [
        {
          datatype: "grid-data",
          endpoint: `${THREEDEP}/exportImage`,
          docs: [
            "https://developers.arcgis.com/rest/services-reference/enterprise/export-image/",
            `${THREEDEP}?f=json`,
            "https://www.usgs.gov/3d-elevation-program",
          ],
          note:
            "HydroLang's variables/format(geotiff|json|georaster) are client-side only; vendor maxImageWidth/Height 8000, " +
            "native 1 m (EPSG:3857). mosaicRule/pixelType/noData not spec'd.",
          params: [
            dataset,
            { name: "bbox", required: true, note: "[W,S,E,N] lon/lat (vendor bbox + bboxSR=4326)." },
            {
              name: "resolution", enum: ["1", "3", "5", "10", "30"], example: "10", echo: false,
              note: "HydroLang's ground resolution (m); becomes the vendor's size=W,H, so not echoed.",
            },
            {
              name: "format", example: "png",
              enum: ["tiff", "png", "png8", "png24", "png32", "jpg", "jpgpng", "bmp", "gif", "bip", "bsq", "lerc"],
              // bmp is refused on raw 32-bit elevation; it works on a rendered product (live 2026-10-02).
              with: { bmp: { renderingRule: "Hillshade Gray" } },
              note: "Vendor exportImage format.",
            },
            {
              name: "renderingRule", enum: RASTER_FUNCTIONS, example: "Hillshade Gray",
              note: "Vendor takes {\"rasterFunction\":\"<name>\"}; names from the service's rasterFunctionInfos.",
            },
            {
              name: "interpolation", example: "RSP_NearestNeighbor",
              enum: ["RSP_BilinearInterpolation", "RSP_CubicConvolution", "RSP_Majority", "RSP_NearestNeighbor"],
              // Majority is for categorical output: "Not implemented" on raw elevation, fine on a hillshade.
              with: { RSP_Majority: { renderingRule: "Hillshade Gray" } },
            },
            { name: "imageSR", samples: ["5070", "3857"], example: "5070", note: "Output CRS wkid; HydroLang fixes 4326." },
          ],
          baseline: { dataset: "3dep-dem", bbox: [-91.55, 41.65, -91.54, 41.66], resolution: "30" },
          extra: [
            {
              id: "no-dataset", desc: "without dataset (vendor has no such param; adapter defaults to 3dep-dem)",
              params: { bbox: [-91.55, 41.65, -91.54, 41.66], resolution: "30" }, replace: true,
            },
            { id: "bad-bbox", desc: "bbox with three numbers", params: { bbox: "-91.55,41.65,-91.54" }, expect: "reject" }],
        },
        {
          datatype: "point-data",
          endpoint: `${THREEDEP}/identify`,
          docs: [
            "https://developers.arcgis.com/rest/services-reference/enterprise/identify-image-service/",
            "https://www.usgs.gov/3d-elevation-program",
          ],
          note: "Vendor takes geometry={x,y,spatialReference:{wkid:4326}}; HydroLang's variables/format are client-side.",
          params: [
            dataset,
            { name: "latitude", vendorName: "geometry", required: true },
            { name: "longitude", vendorName: "geometry", required: true },
          ],
          baseline: { latitude: 41.657, longitude: -91.541 },
          extra: [
            { id: "no-coverage", desc: "point in the Atlantic: vendor 'NoData' must not be stored as a result", params: { latitude: 30, longitude: -40 }, expect: "reject" },
            { id: "not-numeric", desc: "latitude not a number", params: { latitude: "abc" }, expect: "reject" },
          ],
        },
        {
          datatype: "dataset-info",
          endpoint: `${THREEDEP}?f=json`,
          docs: ["https://developers.arcgis.com/rest/services-reference/enterprise/image-service/"],
          note: "HydroLang's info=variables|spatial|metadata is a client-side filter; the vendor returns the whole service description.",
          params: [dataset],
          baseline: {},
          extra: [{ id: "bad-dataset", desc: "unknown dataset id", params: { dataset: "srtm" }, expect: "reject" }],
        },
      ],
    },

    // ============================================================ hydro_geospatial
    {
      source: "hydro_geospatial",
      find: [
        { variable: "surface water occurrence", region: "global" },
        { variable: "surface water change" },
      ],
      endpoints: [
        {
          datatype: "global-surface-water",
          endpoint: "https://storage.googleapis.com/water-world/tiles2024/{layer}/{z}/{x}/{y}.png",
          docs: ["https://global-surface-water.appspot.com/download"],
          note:
            "JRC Global Surface Water XYZ tiles, max zoom 13. HydroLang's URL (global-surface-water.appspot.com/map_v1/2021/change/...) " +
            "404s; v2021 tiles live on at storage.googleapis.com/global-surface-water/tiles2021/{layer}/{z}/{x}/{y}.png.",
          params: [
            { name: "z", required: true },
            { name: "x", required: true },
            { name: "y", required: true },
            {
              name: "layer", example: "occurrence", enum: ["change", "occurrence", "seasonality", "recurrence", "transitions"],
              note: "HydroLang fixes 'change'. 'extent' is left out: documented, but 404s in both 2021 and 2024 tiles (2026-09-25); see extra.",
            },
          ],
          baseline: { z: 4, x: 3, y: 5 },
          extra: [
            { id: "past-max-zoom", desc: "zoom 14 (> documented max 13; vendor 404)", params: { z: 14, x: 4024, y: 6100 }, expect: "reject" },
            { id: "extent-layer", desc: "HydroLang's unpublished 'extent' layer is refused by the catalog", params: { layer: "extent" }, expect: "reject" },
          ],
        },
      ],
    },
  ],
};
