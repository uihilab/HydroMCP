// Fetches + caches the transform container's op metadata (GET /ops) — the single
// source of truth for list_geo_ops / describe_geo_op, instead of hand-duplicating
// per-op docs on the host. Metadata is
// static for a given running container image, so a process-lifetime cache is
// enough; call resetOpsCache() in tests that swap containers mid-run.

const containerUrl = (): string => process.env.GEO_CONTAINER_URL ?? "http://localhost:8808";

export interface OpParam {
  name: string;
  type: string;
  required?: boolean;
  default?: unknown;
  example?: unknown;
  description?: string;
  /** Closed set of legal values. */
  allowed?: string[];
  units?: string;
  /** Inclusive numeric bounds. */
  min?: number;
  max?: number;
  /** An object param's key sets, e.g. [["x","y"],["lon","lat"]]. */
  keys?: string[][];
  /** For a "handle" or "handle[]" param (a dataset a GDAL algorithm reads): the kinds of handle it takes. */
  kinds?: string[];
  /** Other names the param is taken under (another op's name for the same idea, a former name):
   *  run_geo_op renames them before checking. Not shown to callers. */
  aliases?: string[];
  /** Other spellings a value is taken under, each with the allowed value it means ('near' for
   *  GDAL's 'nearest'). Not shown to callers. */
  valueAliases?: Record<string, string>;
}

/** What an op takes as its input handle: the kind, in words a model can act on, and
 *  the ops whose output it refuses (e.g. a flow direction raster where a DEM is needed). */
export interface OpConsumes {
  kind: string;
  description: string;
  notFrom?: string[];
}

export interface OpDescriptor {
  /** The op may run as a job: run_geo_op starts it in the background, waits, and
   *  hands back a job when it outlasts the wait. */
  background?: boolean;
  id: string; // "<namespace>.<op>"
  summary: string;
  returns: string;
  params: OpParam[];
  handleB?: string;
  /** The kind of handle `handleB` must be. */
  handleBKind?: string;
  /** Where the op sits in the unfiltered list, and the words it is searched by. */
  group?: string;
  keywords?: string[];
  /** Its place in the keyword table's order: the order of the unfiltered list, and of ties in a search. */
  rank?: number;
  /** Former ids that still resolve (renamed). */
  aliases?: string[];
  consumes?: OpConsumes;
  /** A gridded-file op: what does its job for a GeoTIFF, which it refuses. */
  forGeotiff?: string;
  /** `unitsBy`: the output's unit chosen by a param, as a GDAL algorithm's is (its default the
   *  param's default): ops/gdal-relay.mjs in the service. */
  produces?: { kind: string; description: string; units?: string; unitsBy?: { param: string; by: Record<string, string>; default: string } };
  /** What a caller should know: limitations and how to work around them. */
  notes?: string;
  /** A call that works, with what its input is. */
  example?: { params: Record<string, unknown>; input: string };
  /** "gdal" for GDAL's own algorithms (`gdal.<group>.<name>`). */
  source?: string;
  /** For one of those: GDAL's own line for it. `summary` is ours (the service's ops/gdal-relay.mjs). */
  gdalSummary?: string;
  /** Left out of the listing and search: the op that replaces it, and why. The id still runs. */
  delisted?: { by: string; why: string };
}

let cache: OpDescriptor[] | null = null;

/** All ops the container currently exposes, with full docs. Throws if unreachable
 *  (callers should surface the same "is the transform container running?" framing
 *  runTransform already uses). */
export async function listOps(): Promise<OpDescriptor[]> {
  if (cache) return cache;
  const res = await fetch(`${containerUrl()}/ops`);
  if (!res.ok) throw new Error(`GET /ops -> ${res.status}`);
  const body = (await res.json()) as { ops: OpDescriptor[] };
  cache = body.ops;
  return cache;
}

/** One op's full descriptor, by its id or a former one, or undefined if neither is registered. */
export async function describeOp(id: string): Promise<OpDescriptor | undefined> {
  const ops = await listOps();
  return ops.find((o) => o.id === id) ?? ops.find((o) => o.aliases?.includes(id));
}

export function resetOpsCache(): void {
  cache = null;
}
