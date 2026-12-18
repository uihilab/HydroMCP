// Domain rules for artifact metadata, handed to the workspace store at startup.
//
// The store enforces structure — a timeseries must carry standard_name, units and
// temporal. It cannot enforce meaning, because the quantity vocabulary and the
// unit table live here, next to the retrievers that populate them. So the server
// injects this check and the store calls it on every write.
//
// What it catches, from probes that got through before it existed: discharge
// stored with units "1" (a false claim of dimensionless, produced by a fallback
// that existed only to satisfy the presence check), and discharge stored as
// "bananas per fortnight" (a string nobody could act on).

import type { PutMeta } from "@hydromcp/workspace-store";
import { parseUnits } from "./units.ts";
import { quantity } from "./standard-names.ts";

/**
 * What `units` says when the source did not report any.
 *
 * A placeholder is needed because the store requires the field, and every
 * candidate that looks like a unit makes a claim the data does not support —
 * "1" asserts dimensionless, "" asserts nothing but reads as a bug. This one
 * fails `parseUnits`, so no conversion or dimension check ever trusts it, and it
 * is visible in the descriptor as something to map.
 */
export const UNKNOWN_UNITS = "unknown";

/** Throw when the stored units contradict what the quantity is. */
export function validateArtifactMeta(meta: PutMeta): void {
  if (meta.kind !== "timeseries") return;

  const name = meta.standard_name;
  const units = meta.units;
  // Presence is the store's check; this one only runs when both are given.
  if (!name || !units) return;
  if (units === UNKNOWN_UNITS) return;

  // undefined for an `unknown:<slug>` name, or one not yet in the vocabulary.
  const q = quantity(name);
  if (!q) return;

  const canonical = parseUnits(q.canonicalUnits);
  // Some quantities (pH, turbidity, conductance) have no dimensional anchor in
  // the unit table yet; they are recorded as "1" and cannot be checked.
  if (!canonical || canonical.dim === "1") return;

  const given = parseUnits(units);
  if (!given) {
    throw new Error(
      `'${units}' is not a unit this server can interpret, and ${name} is measured in ` +
        `${q.canonicalUnits}. Use a unit from lib/units.ts, add the one you need there, ` +
        `or pass '${UNKNOWN_UNITS}' if the source genuinely does not report units.`
    );
  }
  if (given.dim !== canonical.dim) {
    throw new Error(
      `${name} is measured in ${q.canonicalUnits} (${canonical.dim}), but the artifact ` +
        `claims '${units}' (${given.dim}). One of the two is wrong.`
    );
  }
}
