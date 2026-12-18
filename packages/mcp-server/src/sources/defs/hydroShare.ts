// CUAHSI HydroShare REST API (read-only use). HydroLang listed resource_list as a POST and
// a /hsapi/resource/search that no longer exists (the OpenAPI's search today is
// /hsapi/discovery-atlas/search). resource_create (POST /hsapi/resource/) writes to the
// caller's HydroShare account, so it is deliberately not defined: a retrieval tool must
// never call it. Docs: https://www.hydroshare.org/hsapi/ (OpenAPI: ?format=openapi)

import type { SourceDef } from "../types.ts";

const HS = "https://www.hydroshare.org/hsapi";
const DOCS = "https://www.hydroshare.org/hsapi/";

const results = (b: unknown) => (b as { results?: unknown[] })?.results;
const list = (b: unknown) => (Array.isArray(b) ? b : null);

export const hydroShare: SourceDef = {
  source: "hydroShare",
  agency: "CUAHSI",
  description:
    "CUAHSI HydroShare — repository of shared hydrologic data and model resources (model instances and programs, time series, geographic rasters/features, notebooks, tools): search and list public resources and their metadata.",
  variables: ["hydrologic model resources", "hydrologic models", "model instances", "shared datasets", "research data", "notebooks"],
  regions: ["global"],
  datatypes: [
    {
      datatype: "resource_list",
      description: "Public HydroShare resources (id, title, abstract, authors, type, dates, coverage, links) filtered by keyword, full text, creator, dates or type.",
      url: `${HS}/resource/`,
      params: [
        { name: "subject", example: "streamflow", note: "comma-separated keywords" },
        { name: "full_text_search", example: "iowa river" },
        { name: "creator", example: "dtarb", note: "username or email of the resource creator" },
        { name: "author", example: "dtarb", note: "comma-separated author names, usernames or emails" },
        { name: "from_date", type: "date", example: "2024-01-01", note: "created on/after, YYYY-MM-DD" },
        { name: "to_date", type: "date", example: "2026-01-01", note: "created on/before, YYYY-MM-DD" },
        { name: "published", type: "boolean", example: "true", note: "only published (DOI) resources" },
        { name: "type", allowed: ["CompositeResource", "CollectionResource", "ToolResource"] },
        { name: "include_obsolete", type: "boolean", example: "true" },
        { name: "page", type: "number", example: "2" },
        { name: "count", type: "number", example: "5", note: "results per page" },
      ],
      response: { records: results },
      doc_url: DOCS,
      quirks: "Spatial filters (coverage_type/north/...) are disabled in hsapi; use discovery-search.",
      produces: ["hydroShare.resource_id"],
    },
    {
      datatype: "types",
      description: "The resource types HydroShare supports (CompositeResource, CollectionResource, ToolResource).",
      url: `${HS}/resource/types/`,
      params: [],
      response: { records: list },
      doc_url: DOCS,
    },
    {
      datatype: "content_types",
      description: "The content (aggregation) types a resource can hold: generic files, rasters, NetCDF, features, time series, model programs/instances, ...",
      url: `${HS}/resource/content_types/`,
      params: [],
      response: { records: list },
      doc_url: DOCS,
    },
    {
      datatype: "discovery-search",
      description: "Full-text search of HydroShare's public resources (name, description, keywords, creators, coverage), as on the Discover page.",
      url: `${HS}/discovery-atlas/search`,
      params: [
        { name: "term", example: "iowa river", note: "free-text query" },
        { name: "sortBy", allowed: ["viewCount", "name", "dateCreated", "lastModified", "creatorName"] },
        { name: "order", allowed: ["asc", "desc"] },
        { name: "keyword", example: "streamflow" },
        { name: "creatorName", example: "David Tarboton" },
        { name: "dataCoverageStart", type: "number", example: "2000", note: "year" },
        { name: "pageNumber", type: "number", example: "2" },
        { name: "pageSize", type: "number", example: "3" },
      ],
      response: { records: (b) => list(b) ?? results(b) },
      doc_url: DOCS,
      produces: ["hydroShare.resource_id"],
    },
  ],
};
