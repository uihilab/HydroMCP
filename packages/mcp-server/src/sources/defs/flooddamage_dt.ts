// UIowa Hydroinformatics Lab FIDAS (Flood Impact and Damage Assessment System) — static
// per-community layer files (no key). Docs: https://hydroinformatics.tulane.edu/lab/fidas/data/functions
// Each file is a JS assignment `waverlyF100={GeoJSON}` served as application/octet-stream;
// `parse` strips the assignment. A community without that layer is a 404.

import type { DatatypeDef, SourceDef } from "../types.ts";

const BASE = "https://hydroinformatics.tulane.edu/lab/fidas/data";
const DOCS = "https://hydroinformatics.tulane.edu/lab/fidas/data/functions";
const ALL = ["Bettendorf", "Cedar Falls", "Cedar Rapids", "Davenport", "Iowa City", "Waterloo", "Waverly"];

/** `name = {…}` (optionally `var name = {…};`) → the GeoJSON object. */
const parseJsAssignment = (text: string): unknown => {
  const t = text.replace(/^﻿/, "").trim();
  const m = /^(?:(?:var|let|const)\s+)?[\w$.]+\s*=\s*/.exec(t);
  const body = (m ? t.slice(m[0].length) : t).replace(/;\s*$/, "");
  try {
    return JSON.parse(body);
  } catch {
    return text;
  }
};
const features = (b: unknown) => (b as { features?: unknown[] })?.features;

const layer = (datatype: string, file: string, communities: string[], example: string, description: string): DatatypeDef => ({
  datatype,
  description,
  url: `${BASE}/{sourceType}/${file}`,
  params: [
    {
      name: "sourceType",
      required: true,
      allowed: communities,
      example,
      note: "Iowa community; mapped to the file's lowercase_underscore folder",
      encode: (v) => String(v).toLowerCase().replace(/ /g, "_"),
    },
  ],
  response: { parse: parseJsAssignment, records: features },
  timeoutMs: 120_000,
  doc_url: DOCS,
  granularity: "community",
});

export const flooddamage_dt: SourceDef = {
  source: "flooddamage_dt",
  agency: "University of Iowa Hydroinformatics Lab",
  description:
    "Iowa FIDAS flood-damage digital twin — GeoJSON layers per Iowa community: 100- and 500-year flood extents, and the " +
    "buildings, vehicles, bridges and utilities exposed to flood damage, for Bettendorf, Cedar Falls, Cedar Rapids, " +
    "Davenport, Iowa City, Waterloo and Waverly.",
  variables: ["flood damage", "flood extent", "flood inundation", "buildings", "infrastructure"],
  regions: ["Iowa", "US"],
  datatypes: [
    layer("x100_year", "flood_extent_100yr.geojson", ALL, "Waverly", "100-year (1% annual chance) flood extent polygons for the community, as GeoJSON."),
    layer("x500_year", "flood_extent_500yr.geojson", ALL, "Waverly", "500-year (0.2% annual chance) flood extent polygons for the community, as GeoJSON."),
    layer("vehicles", "vehicle_Day_Night.geojson", ALL, "Bettendorf", "Estimated vehicles exposed to flooding by day and night, as GeoJSON."),
    layer("utilities", "utility.geojson", ["Cedar Falls"], "Cedar Falls", "Utility facilities in the flood-damage model, as GeoJSON (Cedar Falls only)."),
    layer("buildings", "buildings.geojson", ALL, "Bettendorf", "Building footprints/points with flood-damage attributes, as GeoJSON."),
    layer(
      "bridges",
      "bridge_locations.geojson",
      ["Cedar Falls", "Cedar Rapids", "Davenport", "Waverly"],
      "Cedar Rapids",
      "Bridge locations in the flood-damage model, as GeoJSON."
    ),
  ],
};
