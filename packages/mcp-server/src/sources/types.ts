// Endpoint definitions: our corrected description of how each datatype of a generic
// source is requested, replacing HydroLang's data.retrieve as the executor (HydroLang's
// datasource files stay the reference for what each vendor offers). One definition
// drives both halves of the tools: the catalog rows find/describe_datasource read and
// validate against (catalog/definitions.ts), and the request the engine sends
// (sources/engine.ts). So what the agent is told it can pass is exactly what gets sent.

import type { RetrievedSeries } from "../retrievers/usgs.ts";
import type { RetrievalAuth } from "../retrievers/registry.ts";
import type { StandardName } from "../lib/standard-names.ts";
import type { Period } from "../lib/period.ts";

/** One entry of a selector param's vocabulary: the vendor code that asks for a variable. */
export interface VocabEntry {
  /** The variable, as a key of the one variable table (lib/standard-names.ts). */
  variable: StandardName;
  /** The value to pass for this param, e.g. "dewpoint_2m". */
  code: string;
  /** Units the vendor returns it in, e.g. "°C". */
  units?: string;
  /** Anything that qualifies the code ("at 2 m", "daily maximum"). */
  note?: string;
  /** Params the live sweep changes from the datatype's baseline to check this code where it
   *  has data (a statewide query for a sensor few gauges carry); "" removes a param. */
  sweep?: Record<string, string | number>;
}

/** Where a param goes in the request. */
export type ParamIn = "query" | "path" | "header" | "body";

export interface ParamDef {
  /** The name the tool takes. */
  name: string;
  /** The vendor's wire name, when it differs (e.g. we take `lon`, the vendor wants `long`).
   *  For JSON bodies a dotted name nests: `dateTimeSpan.startDate`. */
  as?: string;
  /** Default: `path` when the URL has a `{name}` (or optional `{name?}`) slot, else
   *  `query`. An optional slot left empty is removed along with the `/` before it. */
  in?: ParamIn;
  /** Sent when the caller leaves the param out (the catalog shows it in the note). A body
   *  param with default "" is sent as an empty value/element rather than left out. */
  default?: string;
  required?: boolean;
  /** Catalog value type: string | number | boolean | date | array | enum | object
   *  (an object param is passed as JSON text and sent as the object in a JSON body). */
  type?: string;
  /** The value is the handle of a stored artifact of this kind (a basin's polygon is a
   *  "vector"): retrieve_data reads it and hands the retriever what it holds in the handle's
   *  place, since a retriever has no store. The handle is what the provenance log records. */
  artifact?: "vector" | "raster" | "table" | "timeseries";
  /** Closed set of legal values; the catalog rejects anything else. */
  allowed?: string[];
  /** Regex (JS source, no delimiters) every value must match. */
  pattern?: string;
  example?: string;
  note?: string;
  units?: string;
  /** For a selector param (a datatype serving many variables through one param): the
   *  variables it serves and the code for each. find_datasource and describe_datasource
   *  search them, and the live sweep checks each code. */
  vocabulary?: VocabEntry[];
  /** What part of the request's time this param carries, when its name doesn't say
   *  (lib/period.ts knows the usual names); "none" for a date-like name that isn't one. */
  time?: "start" | "end" | "instant" | "duration" | "none";
  /** How an array value is sent: `comma` joins (a,b), `repeat` sends the param once per
   *  element (subset=X(..)&subset=Y(..)). Default comma. */
  array?: "comma" | "repeat";
  /** Rewrite a value before it's sent (date formats, code mappings). Gets all the
   *  request's params too, for values built from several (DWD file names). */
  encode?: (v: unknown, params: Record<string, unknown>) => string;
}

/** How a source's API key is sent. The key itself comes from HYDRO_KEY_<SOURCE>. */
export interface AuthDef {
  /** header: `name: key`; query: `?name=key`; bearer: `Authorization: Bearer key`;
   *  basic: HTTP Basic, with the key set as `user:password`. */
  in: "header" | "query" | "bearer" | "basic";
  /** Header or query param name (not needed for bearer). */
  name?: string;
  /** The only hosts the key is sent to (always over https). */
  hosts: string[];
  /** Headers sent alongside the key (e.g. RapidAPI's x-rapidapi-host). */
  headers?: Record<string, string>;
  /** Datatypes of this source that are public and must go out without the key. */
  publicDatatypes?: string[];
  /** Datatypes that need a different key from the rest of the source, by the env var
   *  that holds it (KNMI's EDR API issues its own key; the Open Data key gets a 403). */
  keyEnv?: Record<string, string>;
  /** The API also works without a key (at a lower rate limit): send the key when one is
   *  configured, go without it otherwise instead of refusing. */
  optional?: boolean;
}

export interface ResponseDef {
  /** Always return the body as bytes, whatever content type it claims (KMZ, NetCDF
   *  served as application/text). */
  binary?: boolean;
  /** Decode a text body yourself (e.g. strip a `var x = ` prefix before the JSON). Not
   *  called for binary content types. */
  parse?: (text: string) => unknown;
  /** A URL in the first response to fetch the real data from (AEMET's `datos`). */
  follow?: (body: unknown) => string | null | undefined;
  /** When `follow` finds no URL, keep the first body as the data instead of failing. */
  followOptional?: boolean;
  /** The records in the body. When it returns an empty array the retrieval fails as
   *  "no data" instead of storing an empty envelope as a result. */
  records?: (body: unknown) => unknown[] | null | undefined;
  /** A vendor-specific error carried in a 2xx body. Return its message, or null. */
  error?: (body: unknown) => string | null | undefined;
}

export interface DatatypeDef {
  datatype: string;
  description: string;
  method?: "GET" | "POST";
  /** URL template; `{name}` slots are filled from `path` params. */
  url: string;
  params: ParamDef[];
  /** Query params always sent (the tool doesn't expose them). */
  fixed?: Record<string, string>;
  /** Request headers (e.g. Accept). */
  headers?: Record<string, string>;
  /** How `body` params are encoded on a POST. `soap` wraps them in a SOAP 1.1 envelope
   *  (see `soap`); array values become ArrayOfString (<name><string>…</string></name>). */
  body?: "json" | "form" | "soap";
  /** SOAP 1.1 operation: namespace, and the operation name when it isn't the datatype. */
  soap?: { namespace: string; operation?: string };
  /** Groups of alternatives: exactly one member of each group must be given (or at
   *  least one, with `exclusive: false`). A member may be several params that go
   *  together, written `lat+lon`: it counts as given only when all of them are. */
  oneOf?: { name: string; params: string[]; exclusive?: boolean }[];
  /** A rule across params the catalog can't express (one needed only with a certain value
   *  of another, two that go together): the reason to refuse, or null. Runs before any
   *  request, after defaults are filled. */
  check?: (params: Record<string, unknown>) => string | null;
  response?: ResponseDef;
  timeoutMs?: number;
  /** A hand-written adapter for this datatype alone (overrides the source's `native`). */
  native?: NativeRetriever;
  /** After a request fails or comes back empty (not for outages or rate limits): one small
   *  lookup that says why, e.g. what a gauge actually records. Null when it has nothing. */
  diagnose?: (datatype: string, params: Record<string, unknown>, auth?: RetrievalAuth) => Promise<string | null>;
  /** When the data is: its record or forecast span, and the most one request may cover
   *  (lib/period.ts). find_datasource filters on it; retrieve_data checks a request's
   *  dates against it before sending. */
  period?: Period;
  /** What the data is, for find_datasource's shape filter, when granularity doesn't say
   *  (catalog/definitions.ts shapeOf). */
  shape?: Shape;
  /** retrieve_data takes dry_run for it (lib/plan.ts): "queued" a job that waits in a
   *  vendor queue (CDS), "large" a read that can run to hundreds of MB (chunked stores). */
  dryRun?: "queued" | "large";
  /** Where this datatype's data is, when narrower than its source's regions (a national
   *  station file of a source whose model is global). find_datasource's region filter
   *  judges the datatype by these. */
  regions?: string[];
  // Catalog facets (see schema.sql).
  doc_url?: string;
  temporal_res?: string;
  coverage?: string;
  quirks?: string;
  spatial_query?: string;
  granularity?: string;
  produces?: string[];
  consumes?: string[];
}

/** station: observations at gauges, stations or sampling sites (and their site lists);
 *  grid: gridded or modelled fields (reanalysis, forecasts, radar, satellite, model output,
 *  including values taken from them at a point); geometry: boundaries, stream networks and
 *  other features. Bulletins, alerts and tables of statistics have none. */
export type Shape = "station" | "grid" | "geometry";

export interface SourceDef {
  source: string;
  /** The shape of datatypes that neither set one nor have a granularity that says. */
  shape?: Shape;
  agency?: string;
  description?: string;
  /** What the source measures, primary measures first: find_datasource ranks a source
   *  whose list has the asked term earlier above one that has it later (or only via a
   *  synonym). */
  variables?: string[];
  regions?: string[];
  quirks?: string;
  auth?: AuthDef;
  /** Every datatype the source offers. A HydroLang datatype left out is hidden from the
   *  catalog (retired upstream, or never real). */
  datatypes: DatatypeDef[];
  /** A hand-written adapter that executes this source instead of the engine (formats the
   *  engine can't do: WaterML normalization, byte-range GRIB, Zarr). The definition still
   *  supplies the catalog rows; the adapter must honour the params it declares. */
  native?: NativeRetriever;
  /** The source's live checks, kept with it, so a source is one file: the searches it must be
   *  found by and a known-good request per datatype, run by the sweep (sweep/specs/index.ts builds
   *  its spec from them and the datatypes' params) and by the catalog test. A source that comes
   *  with HydroMCP has its spec in sweep/specs/ instead. */
  sweep?: SourceSweep;
}

/** A value of a request the sweep makes. */
export type SweepValue = string | number | boolean | (string | number | boolean)[];

export interface SourceSweep {
  /** find_datasource searches that must rank this source among the first `within` (default 5). */
  find?: { variable: string; region?: string; within?: number }[];
  /** By datatype: `baseline`, a request that must return data, which describe_datasource also shows
   *  as the datatype's example; `reject`, requests that must be refused (an invalid date, a station
   *  that doesn't exist), each merged onto the baseline unless `replace`. A datatype without an
   *  entry is not checked live. */
  datatypes: Record<string, {
    baseline: Record<string, SweepValue>;
    reject?: { id: string; desc: string; params: Record<string, SweepValue>; replace?: boolean }[];
    timeoutMs?: number;
  }>;
  /** Requests at once and the gap between them, per host, where the provider asks for less than
   *  the sweep's default (its terms, quoted in `basis`). */
  hosts?: { host: string; concurrency: number; minIntervalMs: number; basis: string }[];
}

export type NativeRetriever = (datatype: string, params: Record<string, unknown>, auth?: RetrievalAuth) => Promise<RetrievedSeries>;
