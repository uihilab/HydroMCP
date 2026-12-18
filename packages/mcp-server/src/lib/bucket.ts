// The bucket rainfall-runoff model the gateway runs as hydro.bucketmodel
// (../hydrolang-fixes/hydro.ts). Same equations as HydroLang's
// analyze.hydro.bucketmodel (one soil bucket per land use with a field capacity; the excess over
// capacity runs off as overflow, a fraction of the storage leaves each step as interflow), with
// the three faults the reference tests found in it corrected:
//   - each land use's soil starts at its field capacity (HydroLang scaled it by the land-use
//     fraction, then weighted the output by the fraction again);
//   - evaporation takes at most the water there is (HydroLang let storage go negative, and the
//     deficit then shrank by itself, so the water balance didn't close);
//   - baseflow is mm per step added once (HydroLang divided m3/s by 86400 and called it mm/s,
//     which needs a catchment area, then weighted it by the fraction twice).
// All quantities are mm per time step, area-weighted over the land uses.

/** Field capacity (mm) per land use, as in HydroLang. */
export const FIELD_CAPACITY = { agriculture: 25, barerock: 5, grassland: 25, forest: 50, urban: 5 } as const;
export type LandUse = keyof typeof FIELD_CAPACITY;
export const LAND_USES = Object.keys(FIELD_CAPACITY) as LandUse[];

export interface BucketInput {
  rainfall: number[];
  evaporation: number[];
  /** Fraction of the catchment in each land use; must sum to 1. */
  landuse: Partial<Record<LandUse, number>>;
  /** Fraction of the soil water that leaves as interflow each step, 0–1. */
  infiltration: number;
  /** Baseflow added to the runoff each step (mm per step). */
  baseflow: number;
}

export interface BucketResult {
  /** Total runoff each step: overflow + interflow (area-weighted) + baseflow (mm). */
  runoff: number[];
  /** Water balance over the run, area-weighted (mm). */
  balance: { rain: number; evaporation: number; runoff: number; baseflow: number; startStorage: number; endStorage: number };
}

/** Problems with the input, or null when the model can run. */
export function bucketProblem(input: BucketInput): string | null {
  const n = input.rainfall.length;
  if (n < 2) return "Need a rainfall series of at least 2 steps.";
  if (input.evaporation.length !== n) return `evaporation has ${input.evaporation.length} steps; rainfall has ${n}.`;
  if ([...input.rainfall, ...input.evaporation].some((v) => !Number.isFinite(v) || v < 0)) {
    return "rainfall and evaporation must be finite and non-negative (fill gaps first, with hydrolang:analyze.stats.gapremoval).";
  }
  const fractions = LAND_USES.map((k) => input.landuse[k] ?? 0);
  if (fractions.some((f) => f < 0 || f > 1)) return "Each land-use fraction must be between 0 and 1.";
  const total = fractions.reduce((s, f) => s + f, 0);
  if (Math.abs(total - 1) > 0.01) {
    return `Land-use fractions sum to ${total.toFixed(3)}; they must sum to 1 (the catchment's whole area).`;
  }
  if (!(input.infiltration >= 0 && input.infiltration <= 1)) return "infiltration must be between 0 and 1.";
  if (!(input.baseflow >= 0)) return "baseflow must be zero or positive (mm per step).";
  return null;
}

export function runBucket(input: BucketInput): BucketResult {
  const { rainfall, evaporation, infiltration: f, baseflow } = input;
  const n = rainfall.length;
  const runoff = new Array<number>(n).fill(baseflow);
  const balance = { rain: 0, evaporation: 0, runoff: 0, baseflow: baseflow * n, startStorage: 0, endStorage: 0 };
  for (const use of LAND_USES) {
    const share = input.landuse[use] ?? 0;
    if (share === 0) continue;
    const capacity = FIELD_CAPACITY[use];
    let storage = capacity; // soil at field capacity at the start
    balance.startStorage += share * capacity;
    for (let t = 0; t < n; t++) {
      const leftover = t === 0 ? storage : storage * (1 - f); // interflow left last step
      const available = leftover + rainfall[t];
      const evaporated = Math.min(evaporation[t], available);
      storage = available - evaporated;
      const overflow = Math.max(0, storage - capacity);
      storage -= overflow;
      const interflow = storage * f;
      runoff[t] += share * (overflow + interflow);
      balance.rain += share * rainfall[t];
      balance.evaporation += share * evaporated;
      balance.runoff += share * (overflow + interflow);
    }
    balance.endStorage += share * storage * (1 - f);
  }
  return { runoff, balance };
}
