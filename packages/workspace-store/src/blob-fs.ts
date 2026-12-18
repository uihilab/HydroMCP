// Filesystem blob backend. Stores payload bytes on disk under <root>/<session>/.
// Behind an interface so a MinIO/object-store backend can replace it later
// without touching callers.

import { mkdir, writeFile, readFile, rm, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export type Encoding = "binary" | "json";

export interface EncodedPayload {
  bytes: Buffer;
  encoding: Encoding;
}

/** Serialize a payload to bytes, recording how to decode it. */
export function encodePayload(payload: unknown): EncodedPayload {
  if (Buffer.isBuffer(payload)) return { bytes: payload, encoding: "binary" };
  if (payload instanceof Uint8Array) {
    return { bytes: Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength), encoding: "binary" };
  }
  return { bytes: Buffer.from(JSON.stringify(payload), "utf8"), encoding: "json" };
}

function decodePayload(bytes: Buffer, encoding: Encoding): unknown {
  return encoding === "binary" ? new Uint8Array(bytes) : JSON.parse(bytes.toString("utf8"));
}

export interface BlobStore {
  put(sessionId: string, artifactId: string, encoded: EncodedPayload): Promise<number>;
  get(sessionId: string, artifactId: string, encoding: Encoding): Promise<unknown>;
  /** Raw on-disk bytes, undecoded — for the host file bridge (download). */
  getBytes(sessionId: string, artifactId: string): Promise<Buffer>;
  deleteSession(sessionId: string): Promise<void>;
  /** Every session that has blobs, with when its blobs last changed — for gc. */
  listSessions(): Promise<{ sessionId: string; modified: Date }[]>;
}

const SESSION_DIR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class FilesystemBlobStore implements BlobStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private path(sessionId: string, artifactId: string): string {
    return join(this.root, sessionId, `${artifactId}.payload`);
  }

  async put(sessionId: string, artifactId: string, encoded: EncodedPayload): Promise<number> {
    await mkdir(join(this.root, sessionId), { recursive: true });
    await writeFile(this.path(sessionId, artifactId), encoded.bytes);
    return encoded.bytes.byteLength;
  }

  async get(sessionId: string, artifactId: string, encoding: Encoding): Promise<unknown> {
    const bytes = await readFile(this.path(sessionId, artifactId));
    return decodePayload(bytes, encoding);
  }

  async getBytes(sessionId: string, artifactId: string): Promise<Buffer> {
    return readFile(this.path(sessionId, artifactId));
  }

  async deleteSession(sessionId: string): Promise<void> {
    await rm(join(this.root, sessionId), { recursive: true, force: true });
  }

  // Only UUID-named directories are sessions; anything else under the root
  // (the geo container's _geo_in/_geo_out scratch, say) belongs to someone else.
  async listSessions(): Promise<{ sessionId: string; modified: Date }[]> {
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const out: { sessionId: string; modified: Date }[] = [];
    for (const e of entries) {
      if (!e.isDirectory() || !SESSION_DIR.test(e.name)) continue;
      out.push({ sessionId: e.name, modified: (await stat(join(this.root, e.name))).mtime });
    }
    return out;
  }
}
