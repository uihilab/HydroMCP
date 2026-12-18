// Clean up the workspace: sessions idle for --idle-days (default 30) with their
// blobs, blob dirs whose session is gone, _geo_in/_geo_out scratch files a
// crashed transform left behind (older than a day), and the records of jobs
// that ended before the cutoff or whose session is gone. Reports only, unless --apply.
//
//   npm run gc -w @hydromcp/mcp-server                          # what would go
//   npm run gc -w @hydromcp/mcp-server -- --idle-days 60 --apply
//
// Reads DATABASE_URL / HYDRO_BLOB_ROOT from the environment or the repository's .env,
// the same way the server does, so it cleans the store the server actually uses.

import { parseArgs } from "node:util";
import { readdir, stat, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "../src/lib/load-env.ts";
import { ServerContext } from "../src/context.ts";
import { retryTransient } from "@hydromcp/workspace-store";

const DAY_MS = 86_400_000;
const SCRATCH_DIRS = ["_geo_in", "_geo_out"];
const SCRATCH_MAX_AGE_MS = DAY_MS;

const { values } = parseArgs({
  options: {
    "idle-days": { type: "string", default: "30" },
    apply: { type: "boolean", default: false },
  },
});
const idleDays = Number(values["idle-days"]);
if (!Number.isFinite(idleDays) || idleDays <= 0) throw new Error("--idle-days must be a number of days above 0 (fractions such as 0.5 are accepted)");
const apply = values.apply;

loadEnvFile(process.env.HYDRO_ENV_FILE ?? fileURLToPath(new URL("../../../.env", import.meta.url)));

/** Scratch files older than the cutoff; deleted too when apply is set. */
async function sweepScratch(blobRoot: string, before: number): Promise<{ files: number; bytes: number }> {
  let files = 0, bytes = 0;
  for (const dir of SCRATCH_DIRS) {
    let names: string[];
    try {
      names = await readdir(join(blobRoot, dir));
    } catch {
      continue;
    }
    for (const name of names) {
      const p = join(blobRoot, dir, name);
      const s = await stat(p);
      if (!s.isFile() || s.mtimeMs >= before) continue;
      files++;
      bytes += s.size;
      if (apply) await rm(p, { force: true });
    }
  }
  return { files, bytes };
}

const mb = (n: number) => `${(n / 1_048_576).toFixed(1)} MB`;
const day = (d: Date) => d.toISOString().slice(0, 10);

// Each database step runs again after a deadlock or another transient lock error: the server
// may be writing to the same sessions while gc deletes them. A step ended that way was rolled
// back whole by Postgres, and each one is safe to repeat. A session deleted before its blob
// folder was removed is found again as a folder with no session.
const retried = <T>(step: string, fn: () => Promise<T>): Promise<T> =>
  retryTransient(fn, {
    onRetry: (e, attempt) => console.error(`[gc] ${step}: ${(e as Error).message} (attempt ${attempt}); trying again`),
  });

const ctx = new ServerContext();
try {
  const idleBefore = new Date(Date.now() - idleDays * DAY_MS);
  const report = await retried("sessions", () => ctx.store.gc({ idleBefore, dryRun: !apply }));
  const scratch = await sweepScratch(ctx.blobRoot, Date.now() - SCRATCH_MAX_AGE_MS);
  // Jobs: what they stored stays (it is an artifact of its session); the record of the run goes.
  await retried("job table", () => ctx.jobs.init());
  const jobsGone = "FROM job WHERE (ended_at IS NOT NULL AND ended_at < $1) OR session::uuid NOT IN (SELECT session_id FROM session)";
  const jobs = Number((await retried("job count", () => ctx.store.pool.query(`SELECT count(*) AS n ${jobsGone}`, [idleBefore]))).rows[0].n);
  if (apply) await retried("job records", () => ctx.store.pool.query(`DELETE ${jobsGone}`, [idleBefore]));

  const verb = apply ? "Deleted" : "Would delete";
  const artifacts = report.sessions.reduce((n, s) => n + s.artifacts, 0);
  const bytes = report.sessions.reduce((n, s) => n + s.bytes, 0);
  console.log(`Blob root: ${ctx.blobRoot}`);
  console.log(`Idle cutoff: no activity since ${day(idleBefore)} (${idleDays} days)\n`);
  console.log(`${verb} ${report.sessions.length} idle sessions: ${artifacts} artifacts, ${mb(bytes)} on record`);
  for (const s of report.sessions.filter((s) => s.question)) {
    console.log(`  - ${day(s.last_active)}  ${s.session_id}  "${s.question}"`);
  }
  console.log(`${verb} ${report.orphanDirs.length} blob folders with no session`);
  console.log(`${verb} ${scratch.files} leftover transform scratch files (${mb(scratch.bytes)})`);
  console.log(`${verb} ${jobs} job records: ended before the cutoff, or of a session that is gone`);
  if (!apply) console.log("\nNothing was deleted. Re-run with --apply to delete.");
} finally {
  await ctx.store.close();
}
