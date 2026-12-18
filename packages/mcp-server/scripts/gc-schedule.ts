// Scheduled cleanup (docs/guides/removing-old-sessions.md): runs scripts/gc.ts --apply once a day,
// the first run a day after the container starts, deleting the sessions idle for HYDRO_GC_IDLE_DAYS days
// (default 30) with their blobs. A cutoff under one day is checked every hour instead, so that a
// session is deleted close to when it passes the cutoff. A value of 0 or below, or one that is not
// a number, turns scheduled cleanup off. containers/start.sh starts this beside the geo service.
//
// Each run is its own process, started when the one before has ended, so a slow run never
// overlaps the next, and a run that fails is reported and leaves the schedule going.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const GC = fileURLToPath(new URL("./gc.ts", import.meta.url));

/** The idle cutoff in days from the setting's text, 30 when unset, NaN when it is not a number. */
export function idleDaysOf(value: string | undefined): number {
  return value === undefined || value.trim() === "" ? 30 : Number(value);
}

/** Milliseconds between runs for an idle cutoff: a day, an hour under one day, 0 for off. */
export function intervalFor(idleDays: number): number {
  if (!Number.isFinite(idleDays) || idleDays <= 0) return 0;
  return idleDays < 1 ? HOUR_MS : DAY_MS;
}

function runGc(idleDays: number): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [GC, "--idle-days", String(idleDays), "--apply"], { stdio: "inherit" });
    child.on("error", (e) => {
      console.error(`[hydromcp] gc could not start: ${e.message}`);
      resolve(1);
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

/** Run gc every `every` milliseconds, the first run one interval after the start, until `signal` aborts. */
export async function runSchedule(idleDays: number, every: number, signal?: AbortSignal): Promise<void> {
  for (;;) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, every);
      signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
    });
    if (signal?.aborted) return;
    const code = await runGc(idleDays);
    if (code !== 0) console.error(`[hydromcp] gc exited with code ${code}; it runs again at the next interval`);
  }
}

if (import.meta.main) {
  const setting = process.env.HYDRO_GC_IDLE_DAYS;
  const idleDays = idleDaysOf(setting);
  const every = intervalFor(idleDays);
  if (every === 0) {
    console.log(`[hydromcp] scheduled cleanup is off (HYDRO_GC_IDLE_DAYS=${setting})`);
  } else {
    console.log(`[hydromcp] removing sessions idle for ${idleDays} days, with their blobs, every ${every === HOUR_MS ? "hour" : "day"} (first run in one ${every === HOUR_MS ? "hour" : "day"})`);
    await runSchedule(idleDays, every);
  }
}
