// Endpoint specs: what each vendor endpoint supports, written from the vendor's own
// documentation (HydroLang's definition corrected against the vendor docs), NOT from
// our catalog. The catalog is what's under test, so a spec derived from it would agree
// with it by construction. Specs are pure data: `npm test` checks the catalog against
// them (test/datasource-catalog.test.ts), and `npm run sweep` expands them into live
// cases (lib/cases.ts) and runs each through retrieve_data.

export type ParamValue = string | number | boolean | (string | number | boolean)[];

export interface ParamSpec {
  /** The name the tool takes. Where our catalog already has an equivalent param under
   *  a different name than the vendor's (usgs `site` for NWIS `sites`), use ours so the
   *  sweep exercises the capability, and put the vendor's name in `vendorName`. */
  name: string;
  vendorName?: string;
  /** The vendor rejects a request without it (after either-or groups are satisfied). */
  required?: boolean;
  /** Closed set of legal values, per the vendor docs. Each value becomes an enum case. */
  enum?: string[];
  /** Representative legal values for an open or very large value set (e.g. USGS
   *  parameter codes). Each becomes a case, like an enum value, but the catalog is not
   *  expected to list them as `allowed`. */
  samples?: ParamValue[];
  /** A known-good value, used when the param is added as an optional case. */
  example?: ParamValue;
  /** Companion params a particular enum/sample value needs to return data (e.g. a DWD
   *  run hour only exists for the date it was last published). Merged into that case; a
   *  null drops that baseline param (EPA HMS takes one location, so ncei swaps the point
   *  for a station). */
  with?: Record<string, Record<string, ParamValue | null>>;
  /** false: the adapter legitimately rewrites this value (date reformat, code mapping),
   *  so don't require it to appear verbatim in the upstream request. Say why in `note`. */
  echo?: false;
  /** When the tool legitimately translates a value, the token each value must show up
   *  as in the upstream request instead (e.g. WaterOneFlow network label "USGS Daily
   *  Values" → URL path "nwisdv"). Keeps the "reached upstream" check meaningful. */
  sentAs?: Record<string, string>;
  note?: string;
}

/** What a case should do. `data`: return a non-empty result. `reject`: be refused
 *  cleanly (by the catalog, the adapter, or a surfaced upstream 4xx). */
export type Expect = "data" | "reject";

export interface ExtraCase {
  /** Stable id within the endpoint; the baseline is keyed on it. */
  id: string;
  desc: string;
  params: Record<string, ParamValue>;
  expect?: Expect;
  /** Replace the baseline params instead of merging onto them. */
  replace?: boolean;
}

export interface EndpointSpec {
  datatype: string;
  /** Vendor's current URL for this endpoint (may differ from HydroLang's). */
  endpoint: string;
  docs: string[];
  /** `retired`: the vendor has decommissioned it. `not-retrieval`: it writes or
   *  mutates vendor state (e.g. creating a resource), so a retrieval tool must never
   *  call it. `unsupported`: the vendor still lists it, but this server doesn't offer it
   *  (licensed-only access like ECMWF MARS, or broken upstream for every request we
   *  tried, like WaterOneFlow GetValuesForASiteObject). In each case the catalog should hide it and
   *  retrieve_data refuse it. */
  status?: "live" | "retired" | "not-retrieval" | "unsupported";
  /** Why it's retired / what replaced it, or any other vendor-level caveat. */
  note?: string;
  params: ParamSpec[];
  /** Minimal known-good request. Every generated case starts from it. */
  baseline: Record<string, ParamValue>;
  /** Mutually exclusive alternatives, e.g. NWIS's major filters. Each inner array is
   *  one alternative (one or more params used together). Each alternative becomes a
   *  case: the baseline with the group's params removed and that alternative added. */
  oneOf?: { name: string; alternatives: Record<string, ParamValue>[] }[];
  /** Pairs of enum/sample params to cross (capped per pair). */
  pairwise?: [string, string][];
  extra?: ExtraCase[];
  /** Per-case timeout override (ms). */
  timeoutMs?: number;
}

export interface HostLimit {
  /** Hostname the limit applies to. */
  host: string;
  /** Max requests in flight to this host at once. */
  concurrency: number;
  /** Min gap between request starts to this host (ms). */
  minIntervalMs: number;
  /** Where the limit comes from (doc quote/URL), or "default politeness". */
  basis: string;
}

export interface SourceSpec {
  source: string;
  /** API key env var needed, if any (HYDRO_KEY_<SOURCE>). */
  requiresKey?: boolean;
  /** Discovery checks for find_datasource: this source should appear in the top
   *  `within` results for the query. */
  find?: { variable: string; region?: string; within?: number }[];
  hosts?: HostLimit[];
  endpoints: EndpointSpec[];
}

export interface DomainSpec {
  /** Short id, used as the report's `group` column and in baseline keys' context. */
  domain: string;
  sources: SourceSpec[];
}
