// The geo service's jobs, as the host keeps them: a row each in Postgres, with what
// the function needs to store its result when the run is done (its plan), so a restart of this
// process loses no job. Where a run is comes from the service each time it is asked; the first
// check_job to see it ended takes its reply, has the function's finisher make the result, and
// stores it as the call would have. A second check at the same moment finds it taken.

import type { ArtifactKind, Pool } from "@hydromcp/workspace-store";
import type { ServerContext } from "../context.ts";
import { finisherOf, type Completed } from "./finishers.ts";
import { newId, type JobStateName, type JobView } from "./jobs.ts";
import { cancelServiceJob, serviceJob, serviceJobResult, type ServiceJob } from "./service.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS job (
  id          text PRIMARY KEY,
  session     text NOT NULL,
  fn          text NOT NULL,
  label       text NOT NULL,
  unit        text NOT NULL,
  total       integer NOT NULL,
  done        integer NOT NULL DEFAULT 0,
  service_job text NOT NULL,
  plan        jsonb NOT NULL,
  call        jsonb NOT NULL,
  state       text NOT NULL,
  result      jsonb,
  error       text,
  started_at  timestamptz NOT NULL DEFAULT now(),
  ended_at    timestamptz,
  -- A job run in a server process: when that process last said it still has it.
  beat        timestamptz
);
CREATE INDEX IF NOT EXISTS job_started ON job (started_at DESC);`;

/** A table made before 2026-10-23 lacks the heartbeat: added only then, as an ALTER TABLE takes
 *  the table's strongest lock even when it changes nothing, and several servers starting at once
 *  (the test files, Desktop's processes) deadlocked on it. */
const MIGRATE = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'job' AND column_name = 'beat') THEN
    ALTER TABLE job ADD COLUMN beat timestamptz;
  END IF;
END $$;`;

/** How often a process says it still has its jobs, and how long one may go unsaid before the job
 *  is taken for lost: Claude Desktop runs more than one process on the same jobs. */
const BEAT_MS = 5_000;
const BEAT_LOST_MS = 30_000;

/** A job whose run may still be under way; `storing`: its result is being stored. */
const LIVE = new Set(["waiting", "running"]);

interface Row {
  id: string;
  session: string;
  fn: string;
  label: string;
  unit: string;
  total: number;
  done: number;
  service_job: string;
  plan: unknown;
  call: { logged: unknown; inputHandles: string[]; kind: ArtifactKind };
  state: JobStateName | "storing";
  result: { brief: string; note?: string; handle?: string; structured?: Record<string, unknown> } | null;
  error: string | null;
  beat: Date | null;
  started_at: Date;
  ended_at: Date | null;
}

export interface NewJob {
  session: string;
  fn: string;
  label: string;
  unit: string;
  total: number;
  serviceJob: string;
  plan: unknown;
  call: Row["call"];
  /** When the call that started it began, in ms: its time counts from there, the call's wait in it. */
  began: number;
}

const GONE = "The geo service no longer knows the run: it was restarted, and the run ended with it. Start it again.";
/** A job run in this process (a retrieval) that this process does not have: it was restarted. */
const HERE_GONE = "The server ran it in its own process, which ended before it finished (the server was restarted). Run it again.";

export class StoredJobs {
  private readonly pool: Pool;
  /** The jobs run in this process (service_job ''), until they end. */
  private readonly here = new Map<string, Promise<void>>();
  private beating?: ReturnType<typeof setInterval>;
  private watching?: ReturnType<typeof setInterval>;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  /** The table, made or brought up to date, by one starting server at a time. */
  async init(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('hydromcp job schema'))");
      await client.query(SCHEMA);
      await client.query(MIGRATE);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  /** Finishes the runs that end while this process lives, whether or not anyone asks after
   *  them: every few seconds the jobs not yet ended are asked after, and one whose run has ended
   *  is stored (by this process or another, once: ./stored.ts's claim). Until 2026-10-23 a run
   *  nobody checked was never stored, and the service dropped it a day later. */
  watch(ctx: ServerContext, everyMs = BEAT_MS): void {
    if (this.watching) return;
    this.watching = setInterval(() => void this.running(ctx).catch(() => undefined), everyMs);
    this.watching.unref();
  }

  /** Resolves when the jobs this process runs itself have ended and been stored, or after `ms`,
   *  whichever is first: a process whose client has gone waits on it before it exits. */
  async settle(ms: number): Promise<void> {
    if (!this.here.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...this.here.values()]),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); }),
    ]);
    clearTimeout(timer);
  }

  /** Stops the watch and the heartbeat, as the process ends. */
  stop(): void {
    clearInterval(this.watching);
    clearInterval(this.beating);
    this.watching = this.beating = undefined;
  }

  /** Says, while this process runs jobs of its own, that it still has them. */
  private beat(): void {
    if (this.beating) return;
    this.beating = setInterval(() => {
      if (!this.here.size) {
        clearInterval(this.beating);
        this.beating = undefined;
        return;
      }
      void this.pool.query("UPDATE job SET beat = now() WHERE id = ANY($1)", [[...this.here.keys()]]).catch(() => undefined);
    }, BEAT_MS);
    this.beating.unref();
  }

  private async row(id: string): Promise<Row | undefined> {
    const r = await this.pool.query<Row>("SELECT * FROM job WHERE id = $1", [id]);
    return r.rows[0];
  }

  async create(ctx: ServerContext, j: NewJob): Promise<JobView> {
    let id = newId();
    while (await this.row(id)) id = newId();
    await this.pool.query(
      "INSERT INTO job (id, session, fn, label, unit, total, service_job, plan, call, state, started_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'running', to_timestamp($10 / 1000.0))",
      [id, j.session, j.fn, j.label, j.unit, j.total, j.serviceJob, JSON.stringify(j.plan), JSON.stringify(j.call), j.began]
    );
    return (await this.view(ctx, id))!;
  }

  /** A job run in this process, not the service's: `work` stores its result, as the call would
   *  have, and says what came of it. It has no count of its steps, and cannot be stopped. */
  async createHere(ctx: ServerContext, j: Omit<NewJob, "serviceJob">, work: Promise<Completed>): Promise<JobView> {
    let id = newId();
    while (await this.row(id)) id = newId();
    await this.pool.query(
      "INSERT INTO job (id, session, fn, label, unit, total, service_job, plan, call, state, started_at, beat) VALUES ($1, $2, $3, $4, $5, $6, '', $7, $8, 'running', to_timestamp($9 / 1000.0), now())",
      [id, j.session, j.fn, j.label, j.unit, j.total, JSON.stringify(j.plan ?? null), JSON.stringify(j.call), j.began]
    );
    const settled = work
      .then(
        (c) => (c.failed ? this.end(id, "failed", c.failed) : this.end(id, "done", null, { brief: c.brief ?? "Done.", ...(c.note ? { note: c.note } : {}), ...(c.handle ? { handle: c.handle } : {}), ...(c.structured ? { structured: c.structured } : {}) }, c.done ?? 0)),
        (e) => this.end(id, "failed", (e as Error).message)
      )
      .finally(() => this.here.delete(id));
    this.here.set(id, settled);
    this.beat();
    return (await this.view(ctx, id))!;
  }

  /** Where a job is, its result stored if its run has ended; undefined for a job not known. */
  async view(ctx: ServerContext, id: string): Promise<JobView | undefined> {
    const row = await this.row(id);
    return row ? this.refresh(ctx, row) : undefined;
  }

  /** The jobs not yet ended, each brought up to date: one that has just ended is given once, ended.
   *  With `sessions`, the jobs of those sessions (check_job's list); without, the jobs of every
   *  session (the watch, which stores the result of a run whichever process started it). */
  async running(ctx: ServerContext, sessions?: readonly string[]): Promise<JobView[]> {
    const r = sessions
      ? await this.pool.query<Row>("SELECT * FROM job WHERE state IN ('waiting', 'running', 'storing') AND session = ANY($1) ORDER BY started_at DESC", [sessions])
      : await this.pool.query<Row>("SELECT * FROM job WHERE state IN ('waiting', 'running', 'storing') ORDER BY started_at DESC");
    return Promise.all(r.rows.map((row) => this.refresh(ctx, row)));
  }

  /** The jobs of `sessions` that have ended, newest first, at most `limit`; and how many of
   *  them have ended in all. */
  async ended(limit: number, sessions: readonly string[]): Promise<{ views: JobView[]; total: number }> {
    const r = await this.pool.query<Row>("SELECT * FROM job WHERE state NOT IN ('waiting', 'running', 'storing') AND session = ANY($2) ORDER BY COALESCE(ended_at, started_at) DESC LIMIT $1", [limit, sessions]);
    const n = await this.pool.query<{ n: string }>("SELECT count(*) AS n FROM job WHERE state NOT IN ('waiting', 'running', 'storing') AND session = ANY($1)", [sessions]);
    return { views: r.rows.map((row) => this.toView(row)), total: Number(n.rows[0].n) };
  }

  /** The session a job was started in; undefined for a job not known. */
  async sessionOf(id: string): Promise<string | undefined> {
    return (await this.row(id))?.session;
  }

  /** Asks the run to stop; it keeps what it has learned, and the result is stored as any other. */
  async cancel(ctx: ServerContext, id: string): Promise<JobView | undefined> {
    const row = await this.row(id);
    if (!row) return undefined;
    // A job run in this process cannot be stopped: the view says so.
    if (LIVE.has(row.state) && row.service_job !== "") {
      const s = await cancelServiceJob(row.service_job).catch(() => undefined);
      if (s === null) await this.lose(ctx, row);
    }
    return this.view(ctx, id);
  }

  /** The service no longer knows the run. */
  private async lose(ctx: ServerContext, row: Row): Promise<void> {
    await this.end(row.id, "lost", GONE);
    await finisherOf(row.fn)?.ended?.(ctx, row.plan).catch(() => undefined);
  }

  private async end(id: string, state: JobStateName, error: string | null, result?: Row["result"], done?: number): Promise<void> {
    await this.pool.query("UPDATE job SET state = $2, error = $3, result = $4, done = COALESCE($5, done), ended_at = now() WHERE id = $1", [
      id,
      state,
      error,
      result ? JSON.stringify(result) : null,
      done ?? null,
    ]);
  }

  private async refresh(ctx: ServerContext, row: Row): Promise<JobView> {
    if (!LIVE.has(row.state)) return this.toView(row);
    // Run in a server process: running while that process says it has it, lost when none has
    // for a while (it ended: a restart).
    if (row.service_job === "") {
      if (this.here.has(row.id) || (row.beat && Date.now() - row.beat.getTime() < BEAT_LOST_MS)) return this.toView(row);
      await this.end(row.id, "lost", HERE_GONE);
      return this.toView((await this.row(row.id))!);
    }
    let s: ServiceJob | null;
    try {
      s = await serviceJob(row.service_job);
    } catch (e) {
      return this.toView(row, undefined, `the geo service did not answer (${(e as Error).message}); it is asked again at the next check`);
    }
    if (s === null) {
      await this.lose(ctx, row);
      return this.toView((await this.row(row.id))!);
    }
    if (s.state === "waiting" || s.state === "running") {
      const done = finisherOf(row.fn)?.progress(s.progress, row.total)?.done;
      if (s.state !== row.state || (done !== undefined && done !== row.done)) {
        await this.pool.query("UPDATE job SET state = $2, done = COALESCE($3, done) WHERE id = $1 AND state IN ('waiting', 'running')", [row.id, s.state, done ?? null]);
      }
      return this.toView({ ...row, state: s.state, done: done ?? row.done }, s);
    }
    return this.finish(ctx, row, s);
  }

  /** The run has ended: its reply taken and its result stored, by this check alone. */
  private async finish(ctx: ServerContext, row: Row, s: ServiceJob): Promise<JobView> {
    const claimed = await this.pool.query("UPDATE job SET state = 'storing' WHERE id = $1 AND state IN ('waiting', 'running')", [row.id]);
    if (!claimed.rowCount) return this.toView((await this.row(row.id))!);
    const finisher = finisherOf(row.fn);
    try {
      const reply = await serviceJobResult(row.service_job);
      if (reply.error) {
        await this.end(row.id, s.state === "cancelled" ? "cancelled" : "failed", finisher ? finisher.refused(row.plan, reply.error) : reply.error.message);
      } else if (!finisher) {
        await this.end(row.id, "failed", `this server has no way to store the result of ${row.fn}: it was started by another version of the server`);
      } else {
        const c = await finisher.complete(ctx, { id: row.id, session: row.session, plan: row.plan, call: row.call, began: row.started_at.getTime(), total: row.total }, reply);
        if (c.failed) await this.end(row.id, "failed", c.failed);
        else await this.end(row.id, c.stoppedByUser ? "cancelled" : "done", null, { brief: c.brief ?? "Done.", ...(c.note ? { note: c.note } : {}), ...(c.handle ? { handle: c.handle } : {}), ...(c.structured ? { structured: c.structured } : {}) }, c.done ?? row.total);
      }
    } catch (e) {
      await this.end(row.id, "failed", `the run ended, and its result could not be stored: ${(e as Error).message}`);
    }
    await finisher?.ended?.(ctx, row.plan).catch(() => undefined);
    return this.toView((await this.row(row.id))!);
  }

  private toView(row: Row, s?: ServiceJob, trouble?: string): JobView {
    const ended = row.ended_at?.getTime();
    const seconds = Math.round(((ended ?? Date.now()) - row.started_at.getTime()) / 1000);
    const p = s?.progress ? finisherOf(row.fn)?.progress(s.progress, row.total) : undefined;
    const state: JobStateName = row.state === "storing" ? "running" : row.state;
    // Until the run's own steps give a rate (or for a run that counts none): the estimate from the
    // runs before it on this machine, less the time it has run.
    const fromEstimate = state === "running" && (p?.secondsLeft ?? null) === null && s?.estimate && s.ranSeconds !== undefined;
    const secondsLeft = state === "running" ? (fromEstimate ? Math.max(0, Math.round(s!.estimate!.seconds - s!.ranSeconds!)) : (p?.secondsLeft ?? null)) : state === "waiting" ? null : 0;
    return {
      job: row.id,
      function: row.fn,
      label: row.label,
      state,
      done: p?.done ?? row.done,
      // A job that did not know its count at the start (0) takes the run's, when it gives one.
      total: p?.total ?? row.total,
      unit: p?.unit ?? row.unit,
      startedAt: row.started_at.toISOString(),
      seconds,
      secondsLeft,
      ...(s?.estimate ? { estimate: s.estimate } : {}),
      ...(fromEstimate ? { estimated: true } : {}),
      ...(s?.state === "waiting" && s.ahead ? { ahead: s.ahead } : {}),
      ...(s?.cancelling ? { cancelling: true } : {}),
      ...(row.state === "storing" ? { detail: "storing the result" } : p?.detail || trouble ? { detail: trouble ?? p!.detail } : {}),
      ...(row.result ? { result: { text: row.result.brief, ...(row.result.handle ? { handle: row.result.handle } : {}), ...(row.result.note ? { note: row.result.note } : {}), ...(row.result.structured ? { structured: row.result.structured } : {}) } } : {}),
      ...(row.error ? { error: row.error } : {}),
      ...(row.service_job === "" ? { stoppable: false } : {}),
    };
  }
}
