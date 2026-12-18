-- HydroMCP workspace store — PostgreSQL schema (Milestone 2).
-- Metadata and provenance live here; blob payloads live on the filesystem.
-- Safe to run repeatedly.

-- 2026-10-14: a handle became ws:// and an id of seven characters, with no session in it. The
-- tables of the handles before (ws://<session>/artifact-NNNN, an artifact keyed by its session
-- and number) are dropped where found: they held test data only, and nothing reads them.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'artifact' AND column_name = 'seq') THEN
    DROP TABLE IF EXISTS scope, invocation, artifact, session CASCADE;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS session (
  session_id  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- TTL/GC deferred: column present so future enhancement needs no migration.
  expires_at  timestamptz
);

-- One row per stored artifact (handle). Payload bytes are on disk; this is the
-- descriptor the agent reasons over.
CREATE TABLE IF NOT EXISTS artifact (
  id             text PRIMARY KEY,                 -- the handle's seven characters (handle.ts)
  session_id     uuid NOT NULL REFERENCES session(session_id) ON DELETE CASCADE,
  handle         text NOT NULL UNIQUE,             -- "ws://" and the id
  kind           text NOT NULL CHECK (kind IN ('timeseries','raster','vector','table','model','artifact')),
  encoding       text NOT NULL CHECK (encoding IN ('binary','json')),
  dtype          text,
  shape          integer[],
  units          text,
  crs            text,
  temporal       jsonb,
  summary        jsonb,
  preview        jsonb,
  byte_size      bigint NOT NULL,
  provenance_id  bigint,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS artifact_session_idx ON artifact (session_id, created_at);

-- Physical description of the values. Added after the original M2 schema; the
-- ALTERs below migrate an existing store in place (applySchema is idempotent).
-- standard_name is the short project vocabulary (discharge, gage_height, ...);
-- cf_standard_name carries the CF equivalent where one exists, so a NetCDF or
-- GRIB2 export can be written without re-deriving it.
ALTER TABLE artifact ADD COLUMN IF NOT EXISTS standard_name    text;
ALTER TABLE artifact ADD COLUMN IF NOT EXISTS cf_standard_name text;
ALTER TABLE artifact ADD COLUMN IF NOT EXISTS geometry         jsonb;
ALTER TABLE artifact ADD COLUMN IF NOT EXISTS vertical_datum   text;
ALTER TABLE artifact ADD COLUMN IF NOT EXISTS coverage         jsonb;
ALTER TABLE artifact ADD COLUMN IF NOT EXISTS quality          jsonb;
ALTER TABLE artifact ADD COLUMN IF NOT EXISTS nodata           jsonb;
ALTER TABLE artifact ADD COLUMN IF NOT EXISTS derived_from     text[] NOT NULL DEFAULT '{}';
ALTER TABLE artifact ADD COLUMN IF NOT EXISTS method           text;

-- Walk the lineage forward: "which artifacts came from this handle".
CREATE INDEX IF NOT EXISTS artifact_derived_from_idx ON artifact USING gin (derived_from);
CREATE INDEX IF NOT EXISTS artifact_standard_name_idx ON artifact (standard_name);

-- Provenance log. One row per tool invocation.
CREATE TABLE IF NOT EXISTS invocation (
  invocation_id  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id     uuid NOT NULL REFERENCES session(session_id) ON DELETE CASCADE,
  tool           text NOT NULL,
  params         jsonb NOT NULL DEFAULT '{}'::jsonb,
  input_handles  text[] NOT NULL DEFAULT '{}',
  output_handles text[] NOT NULL DEFAULT '{}',
  started_at     timestamptz NOT NULL DEFAULT now(),
  duration_ms    integer,
  status         text NOT NULL CHECK (status IN ('ok','error','verifier_fail'))
);

CREATE INDEX IF NOT EXISTS invocation_session_idx ON invocation (session_id, started_at);

-- A result the call gave inline (a mean, a flood quantile) is stored nowhere else: the log keeps
-- it, so a number reported to the user can be found again (2026-10-14).
ALTER TABLE invocation ADD COLUMN IF NOT EXISTS result jsonb;

-- One row per session: what this analysis is about. The agent re-reads it each
-- turn so a long run keeps track of which site, period and quantity it is working
-- on, and so the report can state the scope it was run under. Nullable throughout
-- because scope is filled in as the analysis is framed, not all at once.
CREATE TABLE IF NOT EXISTS scope (
  session_id     uuid PRIMARY KEY REFERENCES session(session_id) ON DELETE CASCADE,
  question       text,          -- the problem in the user's words
  site           text,          -- gauge/station identifier, e.g. "usgs:05454500"
  basin          jsonb,         -- GeoJSON geometry of the study area
  start_date     date,
  end_date       date,
  standard_name  text,          -- target quantity, e.g. "discharge"
  units          text,          -- units the answer should be reported in
  vertical_datum text,
  method         text,          -- chosen procedure, e.g. "usgs-b17c@1"
  notes          text,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
