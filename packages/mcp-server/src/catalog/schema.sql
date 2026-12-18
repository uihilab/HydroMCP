-- Datasource catalog. The authority that both informs the model
-- (find/describe_datasource) and validates retrieve_data server-side. Three-level
-- hierarchy: source → (source, datatype) → param, because datatype depends on source and
-- params depend on the (source, datatype) pair.

CREATE TABLE IF NOT EXISTS datasource (
  source        text PRIMARY KEY,
  agency        text NOT NULL DEFAULT '',
  description   text NOT NULL DEFAULT '',
  variables     text[] NOT NULL DEFAULT '{}',
  regions       text[] NOT NULL DEFAULT '{}',
  quirks        text,
  executable    boolean NOT NULL DEFAULT false,  -- true ⇒ a native retrieval adapter exists
  active        boolean NOT NULL DEFAULT true,    -- false ⇒ fail closed even if present
  requires_key  boolean NOT NULL DEFAULT false,  -- true ⇒ needs an API key (server-side env, never in params/provenance)
  key_name      text,                             -- HydroLang's header/param name for the key (e.g. 'token', 'x-api-key')
  -- Provenance of the resolved description/variables: structured | jsdoc | derived | curated.
  desc_source   text,
  vars_source   text
);

CREATE TABLE IF NOT EXISTS datasource_datatype (
  source          text NOT NULL REFERENCES datasource(source) ON DELETE CASCADE,
  datatype        text NOT NULL,
  description     text NOT NULL DEFAULT '',
  temporal_res    text,
  coverage        text,
  quirks          text,
  endpoint        text,   -- real API endpoint (from HydroLang datasource def)
  http_method     text,   -- GET | POST
  response_format text,   -- json | soap | xml | csv | …
  doc_url         text,   -- endpoint-info.infoSource
  example         text,   -- endpoint-info.example (grounded usage)
  desc_source     text,   -- provenance of description: structured | jsdoc | synthesized | curated
  -- Capability facets + composition (curated in overlay.ts; the generator can't infer
  -- these from HydroLang placeholders). Let the agent discover spatial workflows.
  spatial_query   text,               -- how it's queried spatially: point | bbox | polygon | network
  granularity     text,               -- gridded | station | network | point
  produces        text[] NOT NULL DEFAULT '{}',  -- entity types emitted, e.g. {usgs.site_id}
  consumes        text[] NOT NULL DEFAULT '{}',  -- entity types needed,  e.g. {bbox} / {usgs.site_id}
  -- false ⇒ confirmed-dead endpoint (404/decommissioned) — hidden entirely from discovery
  -- (find/describe_datasource) and rejected as an unknown datatype by retrieve_data,
  -- same "doesn't exist" semantics as datasource.active. Distinct from "catalogued, source
  -- executable, but this datatype isn't wired into our retriever yet" (registry.ts's
  -- isDatatypeExecutable) — that's a real, alive, unimplemented gap; this is a dead one.
  active          boolean NOT NULL DEFAULT true,
  -- Either-or param groups a single param's `required` can't express, e.g. NWIS's
  -- "exactly one of sites | stateCd | huc | bBox | countyCd":
  -- [{"name": "...", "params": ["a","b"], "exclusive": true}]. Checked by validate().
  one_of          jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY (source, datatype)
);

CREATE TABLE IF NOT EXISTS datasource_param (
  source        text NOT NULL,
  datatype      text NOT NULL,
  name          text NOT NULL,
  required      boolean NOT NULL DEFAULT false,
  value_type    text NOT NULL DEFAULT 'string',
  allowed       text[],
  units         text,
  example       text,
  note          text,
  pattern       text,   -- optional regex (JS RegExp source); curated, e.g. nasapower's YYYYMMDD dates
  PRIMARY KEY (source, datatype, name),
  FOREIGN KEY (source, datatype) REFERENCES datasource_datatype(source, datatype) ON DELETE CASCADE
);

-- Idempotent column adds so applySchema migrates an existing catalog in place.
ALTER TABLE datasource ADD COLUMN IF NOT EXISTS requires_key boolean NOT NULL DEFAULT false;
ALTER TABLE datasource ADD COLUMN IF NOT EXISTS key_name     text;
ALTER TABLE datasource ADD COLUMN IF NOT EXISTS desc_source  text;
ALTER TABLE datasource ADD COLUMN IF NOT EXISTS vars_source  text;
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS endpoint        text;
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS http_method     text;
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS response_format text;
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS doc_url         text;
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS example         text;
-- 'verified': the example passed the last live sweep; 'unverified': not (yet) proven.
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS example_status  text;
-- When the data is (lib/period.ts): ISO dates or offsets from today ("-P5D", "+P16D", "now").
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS period_start    text;
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS period_end      text;
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS max_span        text;
-- station | grid | geometry (sources/types.ts Shape), or NULL for bulletins, alerts, tables.
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS shape           text;
-- queued | large: retrieve_data takes dry_run for it (lib/plan.ts).
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS dry_run         text;
-- The datatype's own regions, when narrower than its source's (DWD's station file: Germany).
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS regions         text[];
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS desc_source     text;
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS spatial_query   text;
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS granularity     text;
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS produces        text[] NOT NULL DEFAULT '{}';
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS consumes        text[] NOT NULL DEFAULT '{}';
ALTER TABLE datasource_param    ADD COLUMN IF NOT EXISTS pattern         text;
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS active          boolean NOT NULL DEFAULT true;
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS one_of          jsonb NOT NULL DEFAULT '[]';
-- Order of the datatype in its source's definition (main datatypes first): find lists a
-- source's first datatypes when none matches the query, and describe lists them in order.
ALTER TABLE datasource_datatype ADD COLUMN IF NOT EXISTS position        integer NOT NULL DEFAULT 0;

-- The one variable table, from lib/standard-names.ts: our short keys, how
-- they're named and searched, and the CF standard name where CF has one.
CREATE TABLE IF NOT EXISTS variable (
  key               text PRIMARY KEY,
  label             text NOT NULL,
  aliases           text[] NOT NULL DEFAULT '{}',
  cf_standard_name  text,
  units             text
);

-- Selector vocabularies: which variables a datatype serves, through which param and vendor
-- code. Defined in the source definitions (ParamDef.vocabulary); status comes from the live
-- sweep, which runs one case per entry (case_id): active once it passed, retired when it
-- failed for a lasting reason (a 4xx, an error body, a refused code), unverified otherwise.
-- find/describe_datasource search only active entries.
CREATE TABLE IF NOT EXISTS datatype_variable (
  source      text NOT NULL,
  datatype    text NOT NULL,
  param       text NOT NULL,
  variable    text NOT NULL REFERENCES variable(key),
  code        text NOT NULL,
  units       text,
  note        text,
  origin      text NOT NULL DEFAULT 'curated',   -- curated | harvested
  status      text NOT NULL DEFAULT 'unverified' CHECK (status IN ('active', 'unverified', 'retired')),
  case_id     text NOT NULL,
  PRIMARY KEY (source, datatype, param, code, variable),
  FOREIGN KEY (source, datatype) REFERENCES datasource_datatype(source, datatype) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS datatype_variable_variable_idx ON datatype_variable (variable) WHERE status = 'active';

CREATE INDEX IF NOT EXISTS datasource_variables_idx ON datasource USING gin (variables);
CREATE INDEX IF NOT EXISTS datasource_regions_idx ON datasource USING gin (regions);
