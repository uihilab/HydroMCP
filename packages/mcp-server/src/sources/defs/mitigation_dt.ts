// UIowa Hydroinformatics Lab MIDAS (flood mitigation digital twin) — static per-community
// JSON/GeoJSON files (no key). Docs: https://hydroinformatics.tulane.edu/lab/midas/communities
// (the docs index itself answers 403). A community without a file is a 404.

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";

const BASE = "https://hydroinformatics.tulane.edu/lab/midas";
const DOCS = "https://hydroinformatics.tulane.edu/lab/midas/communities";
const COMMUNITIES = ["Cedar Rapids", "Cedar Falls", "Waterloo"];

const community: ParamDef = {
  name: "sourceType",
  required: true,
  allowed: COMMUNITIES,
  example: "Cedar Falls",
  note: "Iowa community; mapped to the lowercase_underscore file name",
  encode: (v) => String(v).toLowerCase().replace(/ /g, "_"),
};

const file = (datatype: string, url: string, description: string, params: ParamDef[], extra: Partial<DatatypeDef> = {}): DatatypeDef => ({
  datatype,
  description,
  url,
  params,
  doc_url: DOCS,
  ...extra,
});

export const mitigation_dt: SourceDef = {
  source: "mitigation_dt",
  agency: "University of Iowa Hydroinformatics Lab",
  description:
    "Iowa MIDAS flood-mitigation digital twin — modeled flood damage by flood level and inundation extents for Cedar Rapids, " +
    "Cedar Falls and Waterloo, Iowa, plus a table of property flood-mitigation measures and their unit costs.",
  variables: ["flood mitigation cost", "mitigation", "flood damage", "flood inundation", "flood loss"],
  regions: ["Iowa", "US"],
  datatypes: [
    file(
      "community_flood_damage",
      `${BASE}/communities/{sourceType}.json`,
      "Modeled flood damage for the community at a series of flood levels: buildings flooded, structure/content losses, and more.",
      [community],
      { response: { records: (b) => (b as { city?: unknown[] })?.city }, granularity: "community" }
    ),
    file(
      "community_flood_inundation",
      `${BASE}/communities/{sourceType}.geojson`,
      "Flood inundation extent polygons for the community, as GeoJSON (1-15 MB).",
      [community],
      { response: { records: (b) => (b as { features?: unknown[] })?.features }, timeoutMs: 180_000, granularity: "community" }
    ),
    file(
      "property_mitigation_cost",
      `${BASE}/jsons/mitigations.json`,
      "Property flood-mitigation options (elevate, floodproof, buy out, …) with descriptions and unit costs.",
      [],
      { response: { records: (b) => (b as { mitigation_options?: unknown[] })?.mitigation_options } }
    ),
  ],
};
