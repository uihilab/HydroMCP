// Handle descriptor and the ws:// handle scheme.

export type ArtifactKind =
  | "timeseries"
  | "raster"
  | "vector"
  | "table"
  | "model"
  | "artifact";

export interface TemporalMeta {
  start: string;
  end: string;
  step: string;
}

/** Record completeness over the artifact's own temporal range. */
export interface CoverageMeta {
  /** Points the timestep implies over [start, end]. */
  expected: number;
  /** Points actually present and finite. */
  present: number;
  /** present / expected, 0-1. */
  fraction: number;
  /** Optional per-period breakdown, e.g. { "2008": 366, "2009": 41 }. */
  byPeriod?: Record<string, number>;
}

/** Counts of source quality/qualifier codes, e.g. USGS { A: 3400, P: 120, Ice: 12 }. */
export type QualityCounts = Record<string, number>;

/** How missing values are encoded in the payload. Explicit so a consumer never
 *  has to guess whether 0, null or NaN means "no observation". */
export interface NodataMeta {
  /** The sentinel written into the payload; null means a JSON null is used. */
  sentinel: number | null;
  /** How many entries were missing at write time. */
  count?: number;
}

/** GeoJSON geometry the artifact refers to (a gauge point, a basin polygon). */
export interface GeometryMeta {
  type: string;
  coordinates: unknown;
}

/** The descriptor the agent reasons over — a handle plus summary, never the payload. */
export interface HandleDescriptor {
  handle: string;
  kind: ArtifactKind;
  dtype?: string;
  shape?: number[];
  units?: string;
  crs?: string;
  temporal?: TemporalMeta;
  summary?: Record<string, number>;
  preview?: unknown;
  provenance_id?: string;
  /** What the values measure, in the short project vocabulary (see STANDARD_NAMES). */
  standard_name?: string;
  /** The CF standard name for the same quantity, where one exists. */
  cf_standard_name?: string;
  /** Where the values were observed or computed. */
  geometry?: GeometryMeta;
  /** Vertical reference for elevation/stage values, e.g. "NAVD88". */
  vertical_datum?: string;
  coverage?: CoverageMeta;
  quality?: QualityCounts;
  nodata?: NodataMeta;
  /** Handles this artifact was computed from. */
  derived_from?: string[];
  /** Identifier of the published procedure that produced it, e.g. "usgs-b17c@1". */
  method?: string;
}

export const HANDLE_SCHEME = "ws://";

// A handle names an artifact and nothing else: ws:// and seven characters, six drawn at random
// and one that checks them (2026-10-14). The session is the store's to know, not the handle's:
// the old ws://<session uuid>/artifact-NNNN cost a model some 25 tokens each time it wrote one.
// At random and not counted, so a handle from a store that was wiped names nothing in the new
// one, rather than whatever came to have its number.

/** Crockford's base 32, lower case: no i, l, o or u, which are read as 1, 1, 0 and v. */
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const BODY = 6;

/** The check character: the body's symbols weighted by place, modulo 31, a prime. A changed
 *  character, or two neighbours swapped, changes it (but for 0 and z, 31 apart). */
function checkOf(body: string): string {
  let sum = 0;
  for (let i = 0; i < body.length; i++) sum += (i + 1) * ALPHABET.indexOf(body[i]);
  return ALPHABET[sum % 31];
}

/** A new artifact id: six random characters and their check. */
export function newArtifactId(random: (n: number) => number = (n) => Math.floor(Math.random() * n)): string {
  let body = "";
  for (let i = 0; i < BODY; i++) body += ALPHABET[random(ALPHABET.length)];
  return body + checkOf(body);
}

export function formatHandle(artifactId: string): string {
  return `${HANDLE_SCHEME}${artifactId}`;
}

export interface ParsedHandle {
  /** The handle's seven characters, lower case. */
  artifactId: string;
}

/** The id a handle names, read without regard to case. A handle of another shape, or one whose
 *  check character does not fit the rest (one mistyped), is refused and not looked up: a
 *  mistyped handle must not name another artifact. */
export function parseHandle(handle: string): ParsedHandle {
  if (typeof handle !== "string" || !handle.startsWith(HANDLE_SCHEME)) {
    throw new Error(`Not a workspace handle: ${handle}`);
  }
  const id = handle.slice(HANDLE_SCHEME.length).trim().toLowerCase();
  if (id.length !== BODY + 1 || [...id].some((c) => !ALPHABET.includes(c))) {
    throw new Error(`Malformed handle: ${handle}. A handle is ws:// and seven letters and digits, as the tools return them (e.g. ws://k3f9x2q).`);
  }
  if (checkOf(id.slice(0, BODY)) !== id[BODY]) {
    throw new Error(`Malformed handle: ${handle}. Its last character does not fit the rest, so one was mistyped; copy the handle as a tool returned it.`);
  }
  return { artifactId: id };
}

export function isHandle(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(HANDLE_SCHEME);
}
