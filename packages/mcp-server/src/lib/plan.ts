// Dry runs for large or queued requests: retrieve_data's dry_run runs
// the retriever in plan mode, and the adapters that would read a lot (the transform
// container's chunked reads) or queue a job (CDS) stop at the point of commitment and throw
// PlanOnly with what the call would cost. Nothing is downloaded or submitted. Plan mode is
// carried by AsyncLocalStorage, so the adapters in between need no changes.

import { AsyncLocalStorage } from "node:async_hooks";

const planning = new AsyncLocalStorage<boolean>();

/** Run `fn` as a dry run. */
export const asPlan = <T>(fn: () => Promise<T>): Promise<T> => planning.run(true, fn);

/** Whether the current call is a dry run. */
export const isPlan = (): boolean => planning.getStore() === true;

/** A dry run's answer: what the real call would do, instead of doing it. */
export class PlanOnly extends Error {
  readonly estimate: string;
  constructor(estimate: string) {
    super(estimate);
    this.name = "PlanOnly";
    this.estimate = estimate;
  }
}

const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(0.1, n / 1e6).toFixed(1)} MB`);

/** The container's chunk budget for a read (ops/remote.mjs ChunkBudget.report), in words. */
export function describeChunkPlan(p: {
  chunks: number;
  /** null: no cap, a read that may run as a job. */
  maxChunks: number | null;
  decodedBytes: number;
  maxDecodedBytes: number | null;
  over: boolean;
  steps?: number;
  points?: number;
  features?: number;
  width?: number;
  height?: number;
  bands?: number;
  cells?: number;
  variables?: number;
}): string {
  const shape = [
    p.steps !== undefined ? `${p.steps} time step(s)` : "",
    p.points !== undefined ? `${p.points} point(s)` : "",
    p.features !== undefined ? `${p.features} feature(s)` : "",
    p.width !== undefined ? `${p.width}x${p.height} cells, ${p.bands} band(s)` : "",
    p.cells !== undefined ? `the mean of ${p.cells} cell(s)` : "",
    p.variables !== undefined ? `${p.variables} variable(s)` : "",
  ].filter(Boolean).join(", ");
  if (p.maxChunks === null || p.maxDecodedBytes === null) {
    return `Runs: ${shape}; it would read ${p.chunks} chunk(s), decoding about ${mb(p.decodedBytes)}. It has no chunk cap: a read longer than the call's wait goes on as a job, followed with check_job. Nothing was read.`;
  }
  const read = `would read ${p.chunks} chunk(s) (cap ${p.maxChunks} per call), decoding about ${mb(p.decodedBytes)} (budget ${mb(p.maxDecodedBytes)})`;
  // Chunks grow about linearly with the time range, so the steps that fit scale by the cap.
  const fit = p.steps && p.chunks ? Math.floor((p.steps * Math.min(p.maxChunks / p.chunks, p.maxDecodedBytes / Math.max(1, p.decodedBytes))) * 0.9) : 0;
  return p.over
    ? `Too large: ${shape}; it ${read}, so the call would be refused. ${fit ? `About ${fit} time steps fit in one call: split the range, or ` : ""}` +
        `use fewer points, features or variables, or a smaller area (or a stride / time bin where the datatype takes one).`
    : `Fits: ${shape}; it ${read}. Nothing was read.`;
}
