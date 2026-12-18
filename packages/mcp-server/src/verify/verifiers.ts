// Deterministic verifiers: cheap, trustworthy checks that run outside
// the model. Sandbox (Tier 3) outputs are routed through the applicable ones so the
// escape hatch cannot silently bypass verification. This is the seed of the
// fuller verifier library in Milestone 7; it starts with the checks the sandbox needs.

export interface VerifierCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface VerifierReport {
  applicable: boolean; // were any checks relevant to this value/meta?
  ok: boolean; // all applicable checks passed
  checks: VerifierCheck[];
}

const DISCHARGE_UNITS = /m3\/s|m\^3\/s|ft3\/s|ft\^3\/s|cfs|cms|cubic/i;

/** Pull a flat numeric array out of the common output shapes, or null. */
function extractNumbers(value: unknown): number[] | null {
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    if (Array.isArray(value[0])) {
      const col = (value[0] as unknown[]).length - 1;
      return (value as unknown[][]).map((r) => Number(r[col]));
    }
    if (typeof value[0] === "number") return value as number[];
    return null;
  }
  if (value && typeof value === "object" && "data" in value) {
    return extractNumbers((value as { data: unknown }).data);
  }
  return null;
}

/** Run the checks applicable to a value + its metadata. */
export function verifyOutput(value: unknown, meta: { units?: string } = {}): VerifierReport {
  const checks: VerifierCheck[] = [];
  const nums = extractNumbers(value);

  if (nums && nums.length > 0) {
    const nonFinite = nums.filter((v) => !Number.isFinite(v)).length;
    checks.push({
      name: "finite-values",
      ok: nonFinite === 0,
      detail: nonFinite ? `${nonFinite} non-finite value(s)` : undefined,
    });

    if (DISCHARGE_UNITS.test(meta.units ?? "")) {
      const neg = nums.filter((v) => Number.isFinite(v) && v < 0).length;
      checks.push({
        name: "non-negative-discharge",
        ok: neg === 0,
        detail: neg ? `${neg} negative discharge value(s)` : undefined,
      });
    }
  }

  return { applicable: checks.length > 0, ok: checks.every((c) => c.ok), checks };
}
