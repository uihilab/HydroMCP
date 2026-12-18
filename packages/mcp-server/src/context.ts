// Server context: the single WorkspaceStore every tool writes through, and which session a
// call's results go to. A handle names its artifact alone (ws://k3f9x2q); the store knows the
// session. What is made from stored artifacts goes to their session, so work carried on from
// a chat's handles stays together, after a restart and beside other chats sharing this
// process (one process serves every chat in Claude Desktop). What has no input handle, a new
// retrieval, goes to the process's current session. A `session` argument overrides both.
//
// The context keeps the sessions this process has used (sessions()). check_job lists the jobs of
// those sessions (tools/jobs.ts): the job table holds the jobs of every process on the database.

import { fileURLToPath } from "node:url";
import { WorkspaceStore, isHandle } from "@hydromcp/workspace-store";
import type { PutMeta, PutResult, InvocationInput } from "@hydromcp/workspace-store";
import { Catalog } from "./catalog/catalog.ts";
import { validateArtifactMeta } from "./lib/describe.ts";
import { FileBridge } from "./files/bridge.ts";
import { StoredJobs } from "./jobs/stored.ts";

const DEFAULT_BLOB_ROOT = fileURLToPath(new URL("../_blobs/", import.meta.url));

/** The blob root the transform container mounts (docker-compose.yml): HYDRO_BLOB_ROOT or
 *  the package default. Retrievers that hand files to the container write under it,
 *  whatever root a given ServerContext uses (tests use throwaway ones). */
export const sharedBlobRoot = (): string => process.env.HYDRO_BLOB_ROOT ?? DEFAULT_BLOB_ROOT;

export class ServerContext {
  readonly store: WorkspaceStore;
  readonly catalog: Catalog;
  /** The geo service's jobs: runs past the call that started them. */
  readonly jobs: StoredJobs;
  /** The filesystem blob root — shared (bind-mounted) with the transform container. */
  readonly blobRoot: string;
  private current: string | null = null;
  /** The sessions this process has made, been given by name, or reached through a handle. */
  private readonly used = new Set<string>();
  private _files: FileBridge | null = null;

  constructor(opts: { blobRoot?: string; connectionString?: string } = {}) {
    this.blobRoot = opts.blobRoot ?? process.env.HYDRO_BLOB_ROOT ?? DEFAULT_BLOB_ROOT;
    this.store = new WorkspaceStore({
      blobRoot: this.blobRoot,
      connectionString: opts.connectionString ?? process.env.DATABASE_URL,
      validateMeta: validateArtifactMeta,
    });
    this.catalog = new Catalog(this.store.pool);
    this.jobs = new StoredJobs(this.store.pool);
  }

  async init(): Promise<void> {
    await this.store.init();
    await this.jobs.init();
    this.current = this.use(await this.store.createSession());
  }

  /** The session a call's results go to: the one named, else that of its first input handle,
   *  else the process's current one (made when first needed). */
  async session(explicit?: string, inputs: readonly unknown[] = []): Promise<string> {
    if (explicit) return this.use(explicit);
    for (const h of inputs) {
      if (!isHandle(h)) continue;
      try {
        return this.use(await this.store.sessionOf(h));
      } catch {
        // A handle the store does not know: the call refuses it where it reads it.
      }
    }
    if (!this.current) this.current = await this.store.createSession();
    return this.use(this.current);
  }

  setCurrent(sessionId: string): void {
    this.current = this.use(sessionId);
  }

  /** The sessions this process has used: the one made at its start, those create_session made,
   *  and those a call named or reached through an input handle. */
  sessions(): string[] {
    return [...this.used];
  }

  private use(sessionId: string): string {
    this.used.add(sessionId);
    return sessionId;
  }

  /** Host-facing file bridge (upload/download whole files). Deliberately NOT an
   *  MCP tool — a frontend transport calls it directly; the model never sees it. */
  get files(): FileBridge {
    if (!this._files) this._files = new FileBridge(this);
    return this._files;
  }

  put(sessionId: string, payload: unknown, meta: PutMeta): Promise<PutResult> {
    return this.store.put(sessionId, payload, meta);
  }

  get(handle: string): Promise<unknown> {
    return this.store.get(handle);
  }

  log(sessionId: string, inv: InvocationInput): Promise<string> {
    return this.store.logInvocation(sessionId, inv);
  }

  async close(): Promise<void> {
    this.jobs.stop();
    await this.store.close();
  }
}
