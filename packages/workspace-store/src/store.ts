// WorkspaceStore — the handle contract facade.
// Blobs go to the filesystem; metadata and provenance go to PostgreSQL.
// The interface is service-shaped (async, handle-based) so it can later be
// extracted into a standalone HTTP service without changing callers.

import type { Pool } from "./db.ts";
import { createPool, migrate } from "./db.ts";
import { FilesystemBlobStore, encodePayload } from "./blob-fs.ts";
import type { BlobStore, Encoding } from "./blob-fs.ts";
import type {
  ArtifactKind,
  HandleDescriptor,
  TemporalMeta,
  CoverageMeta,
  QualityCounts,
  NodataMeta,
  GeometryMeta,
} from "./handle.ts";
import { formatHandle, newArtifactId, parseHandle } from "./handle.ts";
import { shouldInline, boundPreview } from "./threshold.ts";
import { summarize } from "./summarize.ts";

export interface WorkspaceStoreOptions {
  blobRoot: string;
  connectionString?: string;
  pool?: Pool;
  blobStore?: BlobStore;
  /**
   * An extra check run on every write, after the structural one.
   *
   * The store knows a timeseries needs units; it cannot know that discharge in
   * "1" is a contradiction, because the quantity vocabulary and unit table live
   * in the server that uses this package. The server passes its rule in here so
   * the check still happens at write time rather than wherever the bad number
   * eventually surfaces.
   */
  validateMeta?: (meta: PutMeta) => void;
}

/** Metadata a caller supplies when storing an artifact. */
export interface PutMeta {
  kind: ArtifactKind;
  dtype?: string;
  shape?: number[];
  units?: string;
  crs?: string;
  temporal?: TemporalMeta;
  summary?: Record<string, number>;
  /** Override the auto-computed preview (e.g. GeoJSON geometry types + bbox the store can't derive). */
  preview?: unknown;
  provenance_id?: number;
  /** What the values measure, short project vocabulary. Required for kind "timeseries". */
  standard_name?: string;
  cf_standard_name?: string;
  geometry?: GeometryMeta;
  vertical_datum?: string;
  coverage?: CoverageMeta;
  quality?: QualityCounts;
  nodata?: NodataMeta;
  derived_from?: string[];
  method?: string;
  /** Force a handle even if the payload is small enough to inline. */
  forceHandle?: boolean;
}

export type PutResult =
  | { kind: "inline"; value: unknown }
  | { kind: "handle"; descriptor: HandleDescriptor };

/** Raw bytes behind a handle + how to interpret them (host file bridge). */
export interface RawBlob {
  bytes: Buffer;
  encoding: Encoding;
  kind: ArtifactKind;
  byteSize: number;
}

export interface InvocationInput {
  tool: string;
  params?: unknown;
  inputHandles?: string[];
  outputHandles?: string[];
  durationMs?: number;
  status?: "ok" | "error" | "verifier_fail";
  /** A result given inline and stored nowhere else (a mean, a quantile): the log is its record. */
  result?: unknown;
}

/** What the current analysis is about. Every field is optional and filled in as
 *  the problem is framed. */
export interface Scope {
  question?: string;
  site?: string;
  basin?: unknown;
  start_date?: string;
  end_date?: string;
  standard_name?: string;
  units?: string;
  vertical_datum?: string;
  method?: string;
  notes?: string;
  updated_at?: string;
}

export interface InvocationRecord {
  invocation_id: string;
  session_id: string;
  tool: string;
  params: unknown;
  input_handles: string[];
  output_handles: string[];
  started_at: string;
  duration_ms: number | null;
  status: string;
  /** The result, when the call gave it inline. */
  result: unknown;
}

export interface GcOptions {
  /** Sessions with no activity at or after this instant are collected. */
  idleBefore: Date;
  /** Report what would be collected without deleting anything. */
  dryRun?: boolean;
}

export interface GcSession {
  session_id: string;
  /** Latest of: session creation, last artifact, last tool call, last scope edit. */
  last_active: Date;
  artifacts: number;
  /** Sum of recorded artifact sizes; files already missing from disk still count. */
  bytes: number;
  /** The scope's question, if the session had one — lets a report name it. */
  question: string | null;
}

export interface GcReport {
  dryRun: boolean;
  sessions: GcSession[];
  /** Blob directories whose session row no longer exists and that are also idle. */
  orphanDirs: string[];
}

/** A session id's shape: a UUID, as Postgres makes them. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Every column getDescriptor/listArtifacts read. One list, so the two queries
 *  can't drift apart when a field is added. */
const DESCRIPTOR_COLUMNS = `handle, kind, dtype, shape, units, crs, temporal, summary, preview,
       provenance_id, standard_name, cf_standard_name, geometry, vertical_datum,
       coverage, quality, nodata, derived_from, method`;

function rowToDescriptor(r: any): HandleDescriptor {
  return {
    handle: r.handle,
    kind: r.kind,
    dtype: r.dtype ?? undefined,
    shape: r.shape ?? undefined,
    units: r.units ?? undefined,
    crs: r.crs ?? undefined,
    temporal: r.temporal ?? undefined,
    summary: r.summary ?? undefined,
    preview: r.preview ?? undefined,
    provenance_id: r.provenance_id != null ? String(r.provenance_id) : undefined,
    standard_name: r.standard_name ?? undefined,
    cf_standard_name: r.cf_standard_name ?? undefined,
    geometry: r.geometry ?? undefined,
    vertical_datum: r.vertical_datum ?? undefined,
    coverage: r.coverage ?? undefined,
    quality: r.quality ?? undefined,
    nodata: r.nodata ?? undefined,
    derived_from: r.derived_from ?? undefined,
    method: r.method ?? undefined,
  };
}

/**
 * Refuse to store a timeseries nobody can interpret. A series without
 * standard_name can't be range-checked or matched to a procedure's inputs, one
 * without units can't be compared with another series, and one without temporal
 * can't be aligned or reduced by year. Failing here costs one call; failing
 * later costs a wrong number with no error.
 *
 * Only `timeseries` is gated. Rasters, vectors, tables and opaque artifacts
 * carry their own internal metadata and are described by the ops that read them.
 */
export function assertDescribed(meta: PutMeta): void {
  if (meta.kind !== "timeseries") return;
  const missing: string[] = [];
  if (!meta.standard_name) missing.push("standard_name");
  if (!meta.units) missing.push("units");
  if (!meta.temporal) missing.push("temporal");
  if (missing.length === 0) return;
  throw new Error(
    `Cannot store a timeseries without ${missing.join(", ")}. ` +
      `Pass them in PutMeta, or build the metadata with deriveMeta(parentDescriptor, {...}) ` +
      `so the input artifact's description carries forward.`
  );
}

/**
 * Build PutMeta for an artifact computed from one or more existing ones.
 *
 * Every tool that stored a result used to hand-write its metadata, so a
 * transform silently dropped the units, time axis and CRS of its input. Here the
 * inherited description is the default and a tool states only what its operation
 * changes — an annual reducer overrides `temporal.step`, a unit conversion
 * overrides `units`.
 *
 * `coverage` and `quality` are NOT inherited: both describe the payload that was
 * measured, so a derived artifact recomputes them or leaves them unset.
 * With several parents, a field carries only when all of them agree on it.
 */
export function deriveMeta(
  parents: HandleDescriptor | HandleDescriptor[],
  overrides: Partial<PutMeta> = {}
): PutMeta {
  const list = Array.isArray(parents) ? parents : [parents];
  if (list.length === 0) throw new Error("deriveMeta needs at least one parent descriptor.");

  /** The parents' shared value for one field, or undefined when they disagree. */
  const agree = <T,>(pick: (p: HandleDescriptor) => T): T | undefined => {
    const first = pick(list[0]);
    if (first === undefined) return undefined;
    const encoded = JSON.stringify(first);
    return list.every((p) => JSON.stringify(pick(p)) === encoded) ? first : undefined;
  };

  // Listed one per line on purpose: whether a new descriptor field should carry
  // into a derived artifact is a decision, not something to pick up by default.
  const meta: PutMeta = {
    kind: overrides.kind ?? list[0].kind,
    standard_name: agree((p) => p.standard_name),
    cf_standard_name: agree((p) => p.cf_standard_name),
    units: agree((p) => p.units),
    crs: agree((p) => p.crs),
    vertical_datum: agree((p) => p.vertical_datum),
    geometry: agree((p) => p.geometry),
    temporal: agree((p) => p.temporal),
    nodata: agree((p) => p.nodata),
    method: agree((p) => p.method),
    derived_from: list.map((p) => p.handle),
  };

  return { ...meta, ...overrides, derived_from: overrides.derived_from ?? meta.derived_from };
}

export class WorkspaceStore {
  readonly pool: Pool;
  private readonly blobs: BlobStore;
  private readonly ownsPool: boolean;
  private readonly validateMeta?: (meta: PutMeta) => void;

  constructor(opts: WorkspaceStoreOptions) {
    this.pool = opts.pool ?? createPool(opts.connectionString);
    this.ownsPool = !opts.pool;
    this.blobs = opts.blobStore ?? new FilesystemBlobStore(opts.blobRoot);
    this.validateMeta = opts.validateMeta;
  }

  /** Apply the schema. Idempotent. */
  async init(): Promise<void> {
    await migrate(this.pool);
  }

  async createSession(): Promise<string> {
    const { rows } = await this.pool.query<{ session_id: string }>(
      "INSERT INTO session DEFAULT VALUES RETURNING session_id"
    );
    return rows[0].session_id;
  }

  /**
   * Store a payload under a session. Small results return inline (no handle);
   * larger ones are written to the blob store and recorded, returning a handle
   * descriptor with summary + preview.
   */
  async put(sessionId: string, payload: unknown, meta: PutMeta): Promise<PutResult> {
    assertDescribed(meta);
    this.validateMeta?.(meta);
    if (!meta.forceHandle && shouldInline(payload)) {
      return { kind: "inline", value: payload };
    }

    const encoded = encodePayload(payload);
    const artifactId = await this.freshId(sessionId);
    const handle = formatHandle(artifactId);

    const byteSize = await this.blobs.put(sessionId, artifactId, encoded);
    const s = summarize(payload, meta.kind, meta);

    const descriptor: HandleDescriptor = {
      handle,
      kind: meta.kind,
      dtype: meta.dtype ?? s.dtype,
      shape: meta.shape ?? s.shape,
      units: meta.units,
      crs: meta.crs,
      temporal: meta.temporal,
      summary: s.summary, // summarize() already folds in meta.summary
      // Bound the preview (element- and byte-capped, type-aware) so it can never
      // itself carry a large payload into the descriptor the agent sees.
      preview: boundPreview(meta.preview !== undefined ? meta.preview : s.preview),
      provenance_id: meta.provenance_id !== undefined ? String(meta.provenance_id) : undefined,
      standard_name: meta.standard_name,
      cf_standard_name: meta.cf_standard_name,
      geometry: meta.geometry,
      vertical_datum: meta.vertical_datum,
      coverage: meta.coverage,
      quality: meta.quality,
      nodata: meta.nodata,
      derived_from: meta.derived_from ?? [],
      method: meta.method,
    };

    await this.pool.query(
      `INSERT INTO artifact
         (session_id, id, handle, kind, encoding, dtype, shape, units, crs,
          temporal, summary, preview, byte_size, provenance_id,
          standard_name, cf_standard_name, geometry, vertical_datum,
          coverage, quality, nodata, derived_from, method)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
               $15,$16,$17,$18,$19,$20,$21,$22,$23)`,
      [
        sessionId,
        artifactId,
        handle,
        meta.kind,
        encoded.encoding,
        descriptor.dtype ?? null,
        descriptor.shape ?? null,
        descriptor.units ?? null,
        descriptor.crs ?? null,
        descriptor.temporal ? JSON.stringify(descriptor.temporal) : null,
        descriptor.summary ? JSON.stringify(descriptor.summary) : null,
        descriptor.preview !== undefined ? JSON.stringify(descriptor.preview) : null,
        byteSize,
        meta.provenance_id ?? null,
        descriptor.standard_name ?? null,
        descriptor.cf_standard_name ?? null,
        descriptor.geometry ? JSON.stringify(descriptor.geometry) : null,
        descriptor.vertical_datum ?? null,
        descriptor.coverage ? JSON.stringify(descriptor.coverage) : null,
        descriptor.quality ? JSON.stringify(descriptor.quality) : null,
        descriptor.nodata ? JSON.stringify(descriptor.nodata) : null,
        descriptor.derived_from ?? [],
        descriptor.method ?? null,
      ]
    );

    return { kind: "handle", descriptor };
  }

  /** Fetch the full payload behind a handle. */
  async get(handle: string): Promise<unknown> {
    const { artifactId } = parseHandle(handle);
    const { rows } = await this.pool.query<{ session_id: string; encoding: Encoding }>(
      "SELECT session_id, encoding FROM artifact WHERE id = $1",
      [artifactId]
    );
    if (rows.length === 0) throw new Error(`Unknown handle: ${handle}`);
    return this.blobs.get(rows[0].session_id, artifactId, rows[0].encoding);
  }

  /** Fetch the descriptor (summary + metadata) without the payload. */
  async getDescriptor(handle: string): Promise<HandleDescriptor> {
    const { artifactId } = parseHandle(handle);
    const { rows } = await this.pool.query(
      `SELECT ${DESCRIPTOR_COLUMNS} FROM artifact WHERE id = $1`,
      [artifactId]
    );
    if (rows.length === 0) throw new Error(`Unknown handle: ${handle}`);
    return rowToDescriptor(rows[0]);
  }

  /** The session an artifact is stored in: where what is made from it goes. */
  async sessionOf(handle: string): Promise<string> {
    const { artifactId } = parseHandle(handle);
    const { rows } = await this.pool.query<{ session_id: string }>("SELECT session_id FROM artifact WHERE id = $1", [artifactId]);
    if (rows.length === 0) throw new Error(`Unknown handle: ${handle}`);
    return rows[0].session_id;
  }

  /** Raw stored bytes behind a handle + how to interpret them. For the host
   *  file bridge (download to a frontend) — undecoded, so a JSON artifact comes
   *  back as its serialized bytes, a binary artifact as-is. */
  async getBytes(handle: string): Promise<RawBlob> {
    const { artifactId } = parseHandle(handle);
    const { rows } = await this.pool.query<{ session_id: string; encoding: Encoding; kind: ArtifactKind; byte_size: number }>(
      "SELECT session_id, encoding, kind, byte_size FROM artifact WHERE id = $1",
      [artifactId]
    );
    if (rows.length === 0) throw new Error(`Unknown handle: ${handle}`);
    const bytes = await this.blobs.getBytes(rows[0].session_id, artifactId);
    return { bytes, encoding: rows[0].encoding, kind: rows[0].kind, byteSize: Number(rows[0].byte_size) };
  }

  /** All artifacts in a session (descriptors only, no payloads), oldest first —
   *  for a frontend file browser. */
  async listArtifacts(sessionId: string): Promise<HandleDescriptor[]> {
    const { rows } = await this.pool.query(
      `SELECT ${DESCRIPTOR_COLUMNS} FROM artifact WHERE session_id = $1 ORDER BY created_at, id`,
      [sessionId]
    );
    return rows.map(rowToDescriptor);
  }

  /**
   * Record a tool invocation in the provenance log; returns its id.
   *
   * Also stamps `artifact.provenance_id` on the handles this invocation reports
   * as outputs. Tools store their result and then log, so the artifact row is
   * written before the invocation id exists; the column was left NULL on every
   * row and the only way back from an artifact to the call that made it was an
   * unindexed scan of `invocation.output_handles`. Backfilling here keeps the
   * put-then-log order the tools already use.
   */
  async logInvocation(sessionId: string, inv: InvocationInput): Promise<string> {
    const { rows } = await this.pool.query<{ invocation_id: string }>(
      `INSERT INTO invocation
         (session_id, tool, params, input_handles, output_handles, duration_ms, status, result)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING invocation_id`,
      [
        sessionId,
        inv.tool,
        JSON.stringify(inv.params ?? {}),
        inv.inputHandles ?? [],
        inv.outputHandles ?? [],
        inv.durationMs ?? null,
        inv.status ?? "ok",
        inv.result === undefined ? null : JSON.stringify(inv.result),
      ]
    );
    const invocationId = rows[0].invocation_id;

    const outputs = inv.outputHandles ?? [];
    if (outputs.length > 0) {
      // Only fill a NULL: an artifact belongs to the call that created it, and a
      // later tool listing it as its own output must not steal the attribution.
      await this.pool.query(
        `UPDATE artifact SET provenance_id = $1
          WHERE handle = ANY($2) AND provenance_id IS NULL`,
        [invocationId, outputs]
      );
    }
    return invocationId;
  }

  /** Artifacts computed from a handle, nearest first. Walks derived_from forward. */
  async children(handle: string): Promise<HandleDescriptor[]> {
    const { rows } = await this.pool.query(
      `SELECT ${DESCRIPTOR_COLUMNS} FROM artifact WHERE $1 = ANY(derived_from) ORDER BY created_at, id`,
      [handle]
    );
    return rows.map(rowToDescriptor);
  }

  /** The session's scope, or null when nothing has been set yet. Its dates are read as text
   *  (YYYY-MM-DD): pg reads a date column as local midnight, so a server in US Central time gave
   *  2020-03-01 back as 2020-03-01T06:00:00Z. */
  async getScope(sessionId: string): Promise<Scope | null> {
    const { rows } = await this.pool.query<Scope>(
      `SELECT question, site, basin, to_char(start_date, 'YYYY-MM-DD') AS start_date,
              to_char(end_date, 'YYYY-MM-DD') AS end_date, standard_name, units,
              vertical_datum, method, notes, updated_at
         FROM scope WHERE session_id = $1`,
      [sessionId]
    );
    return rows[0] ?? null;
  }

  /** Merge fields into the session's scope, leaving unmentioned fields alone. */
  async setScope(sessionId: string, patch: Scope): Promise<Scope> {
    const fields = [
      "question",
      "site",
      "basin",
      "start_date",
      "end_date",
      "standard_name",
      "units",
      "vertical_datum",
      "method",
      "notes",
    ] as const;
    const values = fields.map((f) => {
      const v = (patch as Record<string, unknown>)[f];
      if (v === undefined) return null;
      return f === "basin" ? JSON.stringify(v) : v;
    });
    // COALESCE(EXCLUDED.x, scope.x) so a partial update doesn't blank the rest.
    const setList = fields.map((f) => `${f} = COALESCE(EXCLUDED.${f}, scope.${f})`).join(", ");
    await this.pool.query(
      `INSERT INTO scope (session_id, ${fields.join(", ")})
       VALUES ($1, ${fields.map((_, i) => `$${i + 2}`).join(", ")})
       ON CONFLICT (session_id) DO UPDATE SET ${setList}, updated_at = now()`,
      [sessionId, ...values]
    );
    return (await this.getScope(sessionId)) as Scope;
  }

  /** Full invocation history for a session, oldest first. */
  async lineage(sessionId: string): Promise<InvocationRecord[]> {
    const { rows } = await this.pool.query<InvocationRecord>(
      `SELECT invocation_id, session_id, tool, params, input_handles, output_handles,
              started_at, duration_ms, status, result
         FROM invocation WHERE session_id = $1 ORDER BY started_at, invocation_id`,
      [sessionId]
    );
    return rows;
  }

  /**
   * Delete idle sessions (rows cascade to artifacts, invocations and scope) and
   * their blob directories, plus blob directories left behind by sessions that
   * no longer exist. Rows go first: if a directory delete then fails, the next
   * run finds it as an orphan instead of leaving rows that point at nothing.
   */
  async gc(opts: GcOptions): Promise<GcReport> {
    const dryRun = opts.dryRun ?? false;
    const { rows } = await this.pool.query<GcSession>(
      `SELECT s.session_id, t.last_active,
              COALESCE(a.n, 0)::int AS artifacts, COALESCE(a.bytes, 0)::float8 AS bytes,
              sc.question
         FROM session s
         LEFT JOIN (SELECT session_id, max(created_at) AS last, count(*) AS n, sum(byte_size) AS bytes
                      FROM artifact GROUP BY session_id) a USING (session_id)
         LEFT JOIN (SELECT session_id, max(started_at) AS last FROM invocation GROUP BY session_id) i USING (session_id)
         LEFT JOIN scope sc USING (session_id)
         CROSS JOIN LATERAL (SELECT GREATEST(s.created_at, a.last, i.last, sc.updated_at) AS last_active) t
        WHERE t.last_active < $1
        ORDER BY t.last_active`,
      [opts.idleBefore]
    );

    const dirs = (await this.blobs.listSessions()).filter((d) => d.modified < opts.idleBefore);
    const known = new Set(
      dirs.length
        ? (await this.pool.query<{ session_id: string }>(
            "SELECT session_id FROM session WHERE session_id = ANY($1::uuid[])",
            [dirs.map((d) => d.sessionId)]
          )).rows.map((r) => r.session_id)
        : []
    );
    const orphanDirs = dirs.map((d) => d.sessionId).filter((id) => !known.has(id));

    if (!dryRun) {
      const ids = rows.map((r) => r.session_id);
      if (ids.length) await this.pool.query("DELETE FROM session WHERE session_id = ANY($1::uuid[])", [ids]);
      for (const id of [...ids, ...orphanDirs]) await this.blobs.deleteSession(id);
    }
    return { dryRun, sessions: rows, orphanDirs };
  }

  async close(): Promise<void> {
    if (this.ownsPool) await this.pool.end();
  }

  // An id no artifact has: drawn at random (handle.ts) and drawn again on the rare one taken,
  // before the blob is written, so no payload is written over another's. The session is
  // checked here too, so a write to one that does not exist is refused in words.
  private async freshId(sessionId: string): Promise<string> {
    // Not a session id at all: said in words, not in Postgres's (invalid input syntax for type uuid).
    if (!UUID.test(sessionId)) throw new Error(`Unknown session '${sessionId}'.`);
    const { rows } = await this.pool.query("SELECT 1 FROM session WHERE session_id = $1", [sessionId]);
    if (rows.length === 0) throw new Error(`Unknown session '${sessionId}'.`);
    for (let tries = 0; tries < 8; tries++) {
      const id = newArtifactId();
      const taken = await this.pool.query("SELECT 1 FROM artifact WHERE id = $1", [id]);
      if (taken.rows.length === 0) return id;
    }
    throw new Error("could not draw an artifact id no artifact has in 8 tries");
  }
}
