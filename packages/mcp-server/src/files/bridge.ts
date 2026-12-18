// Host-facing file bridge — the surface a future frontend uses to move whole
// files in and out of the workspace store, WITHOUT any of it becoming an MCP tool.
//
// IMPORTANT: nothing here is registered via server.registerTool. The model never
// sees these methods and cannot invoke them. This is the direct, out-of-band
// channel a frontend transport calls to:
//   • upload a file the user picked  → importFile() → a handle the LLM can later
//     reference (by handle) through the normal tools; and
//   • download an artifact the LLM produced → exportFile() → raw bytes the frontend
//     streams to the user.
// Payload bytes flow through this bridge, never through model context — the LLM
// only ever gets the handle + bounded descriptor.

import type { ServerContext } from "../context.ts";
import type { ArtifactKind, GeometryMeta, HandleDescriptor, TemporalMeta } from "@hydromcp/workspace-store";
import { parseHandle } from "@hydromcp/workspace-store";

export interface ImportFileInput {
  /** File contents. */
  bytes: Uint8Array | Buffer;
  /** Workspace kind to tag it with (drives downstream tool dispatch). Default "artifact". */
  kind?: ArtifactKind;
  /** Target session; defaults to the context's current session. */
  session?: string;
  /** Original filename, recorded so a later download can suggest it. */
  filename?: string;
  /** Content-type / dtype hint (e.g. "image/tiff", "text/csv"). */
  dtype?: string;
  /** Description of the values, required by the store when kind is "timeseries". */
  standard_name?: string;
  units?: string;
  temporal?: TemporalMeta;
  geometry?: GeometryMeta;
  vertical_datum?: string;
  crs?: string;
}

export interface DownloadResult {
  bytes: Buffer;
  kind: ArtifactKind;
  encoding: "binary" | "json";
  byteSize: number;
  descriptor: HandleDescriptor;
  /** A filename to offer the user (original if recorded, else derived from handle+kind). */
  suggestedFilename: string;
}

/** Fallback download extensions by artifact kind (when no filename was recorded). */
const EXT_BY_KIND: Record<ArtifactKind, string> = {
  raster: "tif",
  vector: "geojson",
  table: "json",
  timeseries: "json",
  model: "json",
  artifact: "bin",
};

export class FileBridge {
  private readonly ctx: ServerContext;

  constructor(ctx: ServerContext) {
    this.ctx = ctx;
  }

  /**
   * Ingest a file's bytes as a workspace artifact and return its handle descriptor.
   * Always stored as a handle (never inlined), so the LLM only ever sees the handle.
   */
  async importFile(input: ImportFileInput): Promise<HandleDescriptor> {
    const session = await this.ctx.session(input.session);
    const buf = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes);
    const res = await this.ctx.store.put(session, buf, {
      kind: input.kind ?? "artifact",
      dtype: input.dtype,
      preview: input.filename ? { filename: input.filename } : undefined,
      forceHandle: true,
      // An uploaded file is described by whoever uploads it. The store rejects a
      // timeseries with no standard_name/units/temporal, so a host importing one
      // has to say what it holds.
      standard_name: input.standard_name,
      units: input.units,
      temporal: input.temporal,
      geometry: input.geometry,
      vertical_datum: input.vertical_datum,
      crs: input.crs,
    });
    if (res.kind !== "handle") {
      // Unreachable (forceHandle), but keep the contract explicit.
      throw new Error("importFile expected a handle");
    }
    await this.ctx.log(session, {
      tool: "file_bridge.import",
      params: { kind: input.kind ?? "artifact", filename: input.filename, bytes: buf.byteLength },
      outputHandles: [res.descriptor.handle],
      status: "ok",
    });
    return res.descriptor;
  }

  /** Fetch the raw bytes behind a handle for download to the user. */
  async exportFile(handle: string): Promise<DownloadResult> {
    const [raw, descriptor] = await Promise.all([
      this.ctx.store.getBytes(handle),
      this.ctx.store.getDescriptor(handle),
    ]);
    return {
      bytes: raw.bytes,
      kind: raw.kind,
      encoding: raw.encoding,
      byteSize: raw.byteSize,
      descriptor,
      suggestedFilename: this.suggestedFilename(handle, descriptor, raw.encoding),
    };
  }

  /** List a session's artifacts (descriptors only) for a frontend file browser. */
  listFiles(session?: string): Promise<HandleDescriptor[]> {
    return this.resolveSession(session).then((s) => this.ctx.store.listArtifacts(s));
  }

  private async resolveSession(session?: string): Promise<string> {
    return this.ctx.session(session);
  }

  private suggestedFilename(handle: string, d: HandleDescriptor, encoding: "binary" | "json"): string {
    const recorded = (d.preview as { filename?: string } | undefined)?.filename;
    if (recorded) return recorded;
    const { artifactId } = parseHandle(handle);
    const ext = encoding === "json" ? "json" : EXT_BY_KIND[d.kind] ?? "bin";
    return `${artifactId}.${ext}`;
  }
}
