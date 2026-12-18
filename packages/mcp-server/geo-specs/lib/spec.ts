// The geo spec format. One spec per op, written from what the op must do
// (its implementation, its library, the hydrology), not from containers/geo-transform's
// meta.mjs, which a test holds to these specs. The runner generates the standard cases from
// `params` and adds each spec's own; expected outcomes describe the correct behaviour, and a
// case the code doesn't meet yet carries `known` (reported as a todo, not a failure).

export type ParamType = "number" | "integer" | "string" | "boolean" | "object" | "array";

export interface GeoParamSpec {
  name: string;
  type: ParamType;
  required?: boolean;
  default?: unknown;
  /** Closed set of legal values. */
  allowed?: string[];
  units?: string;
  /** A valid value, used for the "optional param" case. */
  example: unknown;
  /** A plausible wrong value (wrong type, out of range, not allowed): must be refused. */
  wrongValue?: unknown;
  /** A plausible misspelling of the name: must be refused naming the right one. */
  misspelling?: string;
  /** Baseline params this one is an alternative to: left out of its "optional" case. */
  replaces?: string[];
  /** No value of it runs on its own (it needs another param, or a value only a task gives): no "optional" case. */
  noOptionalCase?: boolean;
  note?: string;
}

/** What an op runs on: a fixture file in geo-specs/data, another op's output, or a non-raster
 *  handle (for the wrong-kind cases). */
export type GeoInput =
  | string
  | { op: string; params?: Record<string, unknown>; input: GeoInput; inputB?: GeoInput }
  // A GeoJSON, a table (rows, or any layout a table is stored in), CSV text, or a timeseries of
  // [time, value] pairs named for what it measures: stored and given by handle like every
  // other input.
  | { vector: unknown }
  | { table: unknown }
  | { csv: string }
  // A gridded file (GRIB, NetCDF, Zarr) from the service's fixtures, containers/geo-transform/test/data.
  | { grid: string }
  | { series: [string, number | null][]; name: string; units: string }
  | { kind: "vector" | "table" };

/** A param value that is a handle (a GDAL algorithm's zones, like, mask): stored and given by handle. */
export type HandleParam = { handle: GeoInput };

/** What the test can see of an op's result. */
export interface Output {
  kind: string;
  /** The stored result's dtype. */
  dtype?: string;
  /** GeoTIFF outputs: decoded band 1, row-major. */
  raster?: { width: number; height: number; values: Float32Array | number[]; epsg?: number; /** The value the file tags as no-data. */ nodata?: number | null };
  /** Vector outputs: the GeoJSON. */
  geojson?: any;
  /** Table outputs: the rows. A timeseries output is read as the table it is, time and its value column. */
  rows?: any[];
  /** Timeseries outputs: what the stored series says of itself. */
  series?: { standard_name?: string; units?: string; step?: string; start?: string; end?: string; derivedFrom?: string[] };
  /** Inline replies (raster.info, raster.zonalStats): the value. */
  inline?: any;
  /** The reply's text (errors included). */
  text: string;
  /** Images the reply shows (raster.render's picture): their type and size, from the PNG header. */
  images?: { mimeType: string; width: number; height: number }[];
}

export interface GeoCase {
  id: string;
  desc: string;
  input?: GeoInput;
  /** The second input (handleB) of a two-input op; the baseline's unless given. */
  inputB?: GeoInput;
  params?: Record<string, unknown>;
  /** A `session` to pass instead of the suite's own (for the not-a-session case). */
  session?: string;
  expect: "ok" | "reject";
  /** For a reject: the message must match (e.g. name the param, or the right kind). */
  mentions?: RegExp;
  /** For an ok: what must hold of the result; returns a problem, or null. */
  check?: (out: Output) => string | null;
  /** Why the code doesn't meet this yet. */
  known?: string;
}

export interface GeoOpSpec {
  id: string;
  /** The kind of handle it reads, when its id doesn't start with it (gdal.raster.slope). */
  kind?: "raster" | "vector" | "table";
  /** Where it's implemented, for whoever fixes a failure. */
  source: string;
  /** What the input must be, in words a model can act on. */
  consumes: string;
  /** What the output is: kind, units or encoding. */
  produces: string;
  params: GeoParamSpec[];
  baseline: { input: GeoInput; inputB?: GeoInput; params: Record<string, unknown>; check?: (out: Output) => string | null };
  cases?: GeoCase[];
}

/** Reason for a case that asks for standard hydrology where HydroLang's algorithm does otherwise.
 *  These stay as HydroLang has them by decision: the case records
 *  the limitation and is expected to stay a todo. */
export const HYDROLANG_KEPT = "HydroLang behaviour, kept by decision";
