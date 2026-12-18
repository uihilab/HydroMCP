// The memory a call computed in this process can have, read at run time (no caps on caller
// settings: a setting is the caller's, and what a run can have comes from the machine). The
// gateway's own functions hold their numbers in JavaScript arrays, so the limit is Node's heap,
// which Node sizes from the memory the machine or the container gives it.

import { getHeapStatistics } from "node:v8";
import { freemem } from "node:os";

/** Bytes the heap can still take. */
export function heapFree(): number {
  const { heap_size_limit, used_heap_size } = getHeapStatistics();
  return Math.max(0, heap_size_limit - used_heap_size);
}

/** Bytes a typed array (outside the heap) can take: the machine's free memory, or what the
 *  container may still use when that is less. */
export function bufferFree(): number {
  const constrained = process.constrainedMemory?.() || Infinity;
  const used = process.memoryUsage().rss;
  return Math.max(0, Math.min(freemem(), constrained - used));
}

const gb = (bytes: number): string => `${(bytes / 2 ** 30).toFixed(bytes < 2 ** 30 ? 2 : 1)} GB`;

/** Refuses work whose arrays would take more than half the heap left (the rest is for the
 *  server and its other calls), saying how much it needs and how much there is. */
export function fitsInMemory(bytes: number, what: string, smaller: string): void {
  const free = heapFree();
  if (bytes > free / 2) {
    throw new Error(`${what} needs about ${gb(bytes)} of memory, and this server has ${gb(free)} free (Node's heap, sized from the machine's memory): ${smaller}.`);
  }
}
