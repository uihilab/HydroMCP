// Random numbers that can be repeated. Every function that draws them takes a seed, and one
// that was not given a seed picks one and says which, so a result can be had again and a call
// in the provenance log still describes how its number was produced.

/** A generator of numbers in [0, 1) from a seed (mulberry32): the same seed, the same numbers. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A seed for a call that named none. */
export const pickSeed = (): number => Math.floor(Math.random() * 2147483647);

/** The seed a caller sent, or a fresh one. Refuses what is not a whole number. */
export function seedFrom(sent: unknown): number {
  if (sent === undefined || sent === null) return pickSeed();
  const seed = Number(sent);
  if (!Number.isInteger(seed) || seed < 0) throw new Error("seed must be a whole number, 0 or more.");
  return seed;
}

/** Runs code that calls Math.random, such as HydroLang's, on a seeded generator, and counts
 *  the draws it made. The code must not wait for anything: Math.random is put back when it
 *  returns, and a draw made later would not be seeded. */
export function withSeed<T>(seed: number, run: () => T): { result: T; draws: number } {
  const original = Math.random;
  const next = seeded(seed);
  let draws = 0;
  Math.random = () => {
    draws++;
    return next();
  };
  try {
    return { result: run(), draws };
  } finally {
    Math.random = original;
  }
}
