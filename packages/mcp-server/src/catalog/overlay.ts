// Curated overlay on the auto-generated catalog, for sources that have no endpoint
// definition yet (the discovery-only gridded sources). A source with a definition in
// sources/defs/ gets its catalog rows from that definition instead (catalog/definitions.ts),
// which replaces anything the generator or this overlay produced for it — so patch a
// defined source's definition, not this file.
//
// What's here: one plain-English description per source (so find/describe read uniformly),
// plus the variables and regions find_datasource ranks on.

import type { CatalogRows, ParamRow } from "./generate.ts";

interface SourcePatch {
  agency?: string;
  description?: string;
  variables?: string[];
  regions?: string[];
  executable?: boolean;
  quirks?: string;
}
interface DatatypePatch {
  temporal_res?: string;
  description?: string;
  spatial_query?: string;
  granularity?: string;
  produces?: string[];
  consumes?: string[];
  /** Overrides a datatype-level example straight from the vendored file when it's
   *  actually broken (e.g. nasapower:regional-data's own exampleRequest uses a format
   *  value the live endpoint 422s on) rather than just stale/thin. */
  example?: string;
  /** The URL template a native adapter actually calls, when it differs from the one the
   *  generator copied out of the vendored HydroLang file (e.g. nldi, whose file predates
   *  NLDI v3). Display only: describe_datasource shows it; retrieval never reads it. */
  endpoint?: string;
  /** false ⇒ confirmed-dead endpoint (404/decommissioned, live-checked) — hide entirely
   *  from find/describe_datasource and reject as an unknown datatype, not just "not
   *  wired" (that flag still shows up in listings; this doesn't show up at all). */
  active?: boolean;
}
interface ParamPatch extends Partial<Omit<ParamRow, "source" | "datatype" | "name">> {}

interface Overlay {
  sources: Record<string, SourcePatch>;
  datatypes: Record<string, DatatypePatch>; // key `${source}:${datatype}`
  /** `${source}:${datatype}` → name → patch. `null` removes a param the generator emitted
   *  (e.g. a protocol field a native adapter sets itself and must not let the caller change). */
  params: Record<string, Record<string, ParamPatch | null>>;
}

export const OVERLAY: Overlay = {
  sources: {
    aorc: { description: "NOAA AORC — high-resolution historical meteorological forcing data (precipitation, temperature, etc.) for the US, stored in Zarr on S3.", variables: ["precipitation", "temperature", "humidity", "wind", "solar_radiation"], regions: ["US"] },
    clearcreek: { description: "Clear Creek BMI.js case study — MRMS-Stage IV-derived hydrologic model outputs for the Clear Creek watershed, Iowa." },
    hrrr: { description: "NOAA HRRR — 3 km hourly-updated High-Resolution Rapid Refresh weather model forecasts and analyses for the US.", variables: ["weather", "precipitation", "temperature", "wind"], regions: ["US"] },
    mrms: { description: "NOAA MRMS — high-resolution (Multi-Radar Multi-Sensor) precipitation and severe-weather radar products in GRIB2, for the US.", variables: ["precipitation", "radar", "precipitation_rate"], regions: ["US"] },
    nldas: { description: "NLDAS-3 — high-resolution North American land-surface meteorological forcing data (NetCDF on S3) for hydrologic modeling.", variables: ["precipitation", "temperature", "humidity", "wind", "solar_radiation", "soil_moisture"], regions: ["US"] },
  },
  datatypes: {
    // The Clear Creek BMI.js data service (bmi-data-service.herokuapp.com) is gone: Heroku
    // answers "No such app" (checked 2026-09-25).
    "clearcreek:req-data": { active: false },
  },
  params: {
  },
};

/** Apply the curated overlay, adding params HydroLang omits and setting quality fields. */
export function applyOverlay(rows: CatalogRows, overlay: Overlay = OVERLAY): CatalogRows {
  for (const s of rows.sources) {
    const patch = overlay.sources[s.source];
    if (!patch) continue;
    if (patch.agency !== undefined) s.agency = patch.agency;
    if (patch.description) {
      s.description = patch.description;
      s.desc_source = "curated";
    }
    if (patch.variables) {
      s.variables = patch.variables;
      s.vars_source = "curated";
    }
    if (patch.regions) s.regions = patch.regions;
    if (patch.executable !== undefined) s.executable = patch.executable;
    if (patch.quirks !== undefined) s.quirks = patch.quirks;
  }
  for (const [key, patch] of Object.entries(overlay.datatypes)) {
    const [source, datatype] = key.split(":");
    // Find-or-create: a curated datatype (e.g. usgs:site-information) may not be emitted
    // by the generator; create the row so its params don't orphan (FK) at seed time.
    let dt = rows.datatypes.find((d) => d.source === source && d.datatype === datatype);
    if (!dt) {
      dt = {
        source, datatype, description: "", temporal_res: null, coverage: null, quirks: null,
        endpoint: null, http_method: null, response_format: null, doc_url: null, example: null,
        desc_source: null, active: true, spatial_query: null, granularity: null, produces: [], consumes: [],
      };
      rows.datatypes.push(dt);
    }
    if (patch.temporal_res !== undefined) dt.temporal_res = patch.temporal_res;
    if (patch.description) {
      dt.description = patch.description;
      dt.desc_source = "curated";
    }
    if (patch.active !== undefined) dt.active = patch.active;
    if (patch.spatial_query !== undefined) dt.spatial_query = patch.spatial_query;
    if (patch.granularity !== undefined) dt.granularity = patch.granularity;
    if (patch.produces !== undefined) dt.produces = patch.produces;
    if (patch.consumes !== undefined) dt.consumes = patch.consumes;
    if (patch.example !== undefined) dt.example = patch.example;
    if (patch.endpoint !== undefined) dt.endpoint = patch.endpoint;
  }
  for (const [key, names] of Object.entries(overlay.params)) {
    const [source, datatype] = key.split(":");
    for (const [name, patch] of Object.entries(names)) {
      if (patch === null) {
        rows.params = rows.params.filter((p) => !(p.source === source && p.datatype === datatype && p.name === name));
        continue;
      }
      let row = rows.params.find((p) => p.source === source && p.datatype === datatype && p.name === name);
      if (!row) {
        row = { source, datatype, name, required: false, value_type: "string", allowed: null, units: null, example: null, note: null, pattern: null };
        rows.params.push(row);
      }
      Object.assign(row, patch);
    }
  }
  return rows;
}
