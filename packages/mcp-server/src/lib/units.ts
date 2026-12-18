// Unit parsing, comparison and conversion for artifact `units` strings.
//
// The store records whatever a source reported (NWIS `unitCode`, NASA POWER's
// header, a curated catalog value). Nothing downstream could compare two of
// those strings, so a ft3/s series and a m3/s series were interchangeable. This
// module gives the tools one place to ask "are these the same quantity?" and
// "convert this series".
//
// Scope: a lookup table over the units these sources actually emit, not a full
// UDUNITS parser. `parseUnits` returns null for anything unlisted, and callers
// treat null as "unknown", never as "incompatible" — a new source must not fail
// retrieval just because its unit string isn't in the table yet. Add entries as
// sources are added.

/** Canonical dimension signature. One canonical unit per signature. */
export type Dimension = "L" | "T" | "L3/T" | "L/T" | "K" | "1" | "M/LT2" | "M/T3";

export interface UnitDef {
  dim: Dimension;
  /** Multiply a value in this unit by `factor` (then add `offset`) to get the canonical unit. */
  factor: number;
  offset?: number;
}

/** Canonical unit per dimension, for reporting. */
export const CANONICAL: Record<Dimension, string> = {
  L: "m",
  T: "s",
  "L3/T": "m3/s",
  "L/T": "m/s",
  K: "K",
  "1": "1",
  "M/LT2": "Pa",
  "M/T3": "W/m2",
};

const S_PER_DAY = 86400;
const S_PER_HOUR = 3600;
const M_PER_FT = 0.3048;
const M_PER_IN = 0.0254;

/** Keyed by the normalized form produced by `normalize()`. */
const UNITS: Record<string, UnitDef> = {
  // length / depth
  m: { dim: "L", factor: 1 },
  km: { dim: "L", factor: 1000 },
  cm: { dim: "L", factor: 0.01 },
  mm: { dim: "L", factor: 0.001 },
  ft: { dim: "L", factor: M_PER_FT },
  in: { dim: "L", factor: M_PER_IN },

  // time
  s: { dim: "T", factor: 1 },
  min: { dim: "T", factor: 60 },
  h: { dim: "T", factor: S_PER_HOUR },
  d: { dim: "T", factor: S_PER_DAY },

  // volumetric flow
  "m3/s": { dim: "L3/T", factor: 1 },
  "ft3/s": { dim: "L3/T", factor: M_PER_FT ** 3 },
  "l/s": { dim: "L3/T", factor: 0.001 },
  "m3/d": { dim: "L3/T", factor: 1 / S_PER_DAY },

  // depth per time (precipitation and evaporation rates, velocity)
  "m/s": { dim: "L/T", factor: 1 },
  "mm/s": { dim: "L/T", factor: 0.001 },
  "mm/h": { dim: "L/T", factor: 0.001 / S_PER_HOUR },
  "mm/d": { dim: "L/T", factor: 0.001 / S_PER_DAY },
  "cm/d": { dim: "L/T", factor: 0.01 / S_PER_DAY },
  "in/h": { dim: "L/T", factor: M_PER_IN / S_PER_HOUR },
  "in/d": { dim: "L/T", factor: M_PER_IN / S_PER_DAY },
  "ft/s": { dim: "L/T", factor: M_PER_FT },
  // wind speed
  "km/h": { dim: "L/T", factor: 1000 / S_PER_HOUR },
  mph: { dim: "L/T", factor: 0.44704 },
  kn: { dim: "L/T", factor: 1852 / S_PER_HOUR },

  // temperature
  k: { dim: "K", factor: 1 },
  degc: { dim: "K", factor: 1, offset: 273.15 },
  degf: { dim: "K", factor: 5 / 9, offset: 273.15 - (32 * 5) / 9 },

  // pressure (2026-10-14: the forcing the models take, AORC's and NWM's among it)
  pa: { dim: "M/LT2", factor: 1 },
  hpa: { dim: "M/LT2", factor: 100 },
  kpa: { dim: "M/LT2", factor: 1000 },

  // radiation flux
  "w/m2": { dim: "M/T3", factor: 1 },

  // dimensionless
  "1": { dim: "1", factor: 1 },
  "%": { dim: "1", factor: 0.01 },
  // specific humidity, a mass of water vapour in a mass of air
  "kg/kg": { dim: "1", factor: 1 },
  "g/kg": { dim: "1", factor: 0.001 },
  // plane angle (wind direction), dimensionless in SI
  degree: { dim: "1", factor: 1 },
};

/** Spellings that map onto a table key. Lowercased, whitespace already stripped. */
const ALIASES: Record<string, string> = {
  "m^3/s": "m3/s",
  cms: "m3/s",
  cumecs: "m3/s",
  "cubicmeterspersecond": "m3/s",
  "ft^3/s": "ft3/s",
  cfs: "ft3/s",
  "cubicfeetpersecond": "ft3/s",
  "cu.ft/s": "ft3/s",
  "m^3/d": "m3/d",
  liter: "l",
  "l/sec": "l/s",
  meters: "m",
  meter: "m",
  metre: "m",
  feet: "ft",
  foot: "ft",
  inch: "in",
  inches: "in",
  millimeter: "mm",
  millimeters: "mm",
  centimeter: "cm",
  centimeters: "cm",
  sec: "s",
  second: "s",
  seconds: "s",
  minute: "min",
  minutes: "min",
  hour: "h",
  hours: "h",
  hr: "h",
  day: "d",
  days: "d",
  "mm/hr": "mm/h",
  "mm/hour": "mm/h",
  "mm/day": "mm/d",
  "cm/day": "cm/d",
  "in/hr": "in/h",
  "in/day": "in/d",
  c: "degc",
  degreec: "degc",
  degreesc: "degc",
  celsius: "degc",
  "deg_c": "degc",
  f: "degf",
  degreef: "degf",
  fahrenheit: "degf",
  kelvin: "k",
  // Open-Meteo and most JSON APIs write the degree sign.
  "°c": "degc",
  "ºc": "degc",
  "°f": "degf",
  "ºf": "degf",
  "°": "degree",
  "°k": "k",
  kmh: "km/h",
  "km/hr": "km/h",
  "m/sec": "m/s",
  knots: "kn",
  kt: "kn",
  dimensionless: "1",
  none: "1",
  percent: "%",
  degk: "k",
  pascal: "pa",
  pascals: "pa",
  mb: "hpa",
  mbar: "hpa",
  millibar: "hpa",
  millibars: "hpa",
  "w/m^2": "w/m2",
  "watt/m2": "w/m2",
  "watts/m2": "w/m2",
  // Water as mass on an area is its depth: a kilogram on a square metre is a millimetre deep.
  // CF writes precipitation so (kg m-2, kg m-2 s-1), as AORC, NLDAS and ERA5 store it.
  "kg/m2": "mm",
  "kg/m2/s": "mm/s",
  "kg/m2/h": "mm/h",
  "kg/m2/d": "mm/d",
};

/**
 * CF's way of writing units, a product of powers ("W m-2", "kg m-2 s-1", "mm h-1"), as the
 * slashed form the table keys: "W/m2", "kg/m2/s", "mm/h". Text with no negative power is left
 * as it is. Until 2026-10-14 such units were read as unknown, and a series in them was never
 * found to be in the wrong one.
 */
function fromPowers(raw: string): string {
  const tokens = raw.trim().replace(/\^/g, "").split(/[\s.·*]+/).filter(Boolean);
  if (!tokens.some((t) => /[a-z%°]-\d+$/i.test(t))) return raw;
  const above: string[] = [];
  const below: string[] = [];
  for (const t of tokens) {
    const m = /^(.*?[a-z%°])(-?\d+)$/i.exec(t);
    if (!m) {
      above.push(t);
      continue;
    }
    const power = Number(m[2]);
    const part = Math.abs(power) === 1 ? m[1] : m[1] + Math.abs(power);
    (power < 0 ? below : above).push(part);
  }
  return `${above.join("") || "1"}/${below.join("/")}`;
}

/** Lowercase, drop whitespace and a trailing period, resolve aliases. */
function normalize(raw: string): string {
  let u = fromPowers(raw.replace(/³/g, "3").replace(/²/g, "2")).trim().toLowerCase().replace(/\s+/g, "").replace(/\.$/, "").replace(/\^/g, "");
  // "deg c" / "deg-c" collapse to "degc" via the whitespace strip; handle the hyphen too.
  u = u.replace(/^deg-?/, "deg");
  return ALIASES[u] ?? u;
}

/** The unit definition, or null when the string isn't in the table. */
export function parseUnits(raw: string | undefined | null): UnitDef | null {
  if (!raw) return null;
  return UNITS[normalize(raw)] ?? null;
}

/** True when the table recognizes the string. */
export function isKnownUnit(raw: string | undefined | null): boolean {
  return parseUnits(raw) !== null;
}

/**
 * Do two unit strings measure the same dimension?
 * Returns null when either string is unrecognized, so a caller can tell
 * "different quantities" apart from "I don't know".
 */
export function sameDimension(a: string | undefined, b: string | undefined): boolean | null {
  const ua = parseUnits(a);
  const ub = parseUnits(b);
  if (!ua || !ub) return null;
  return ua.dim === ub.dim;
}

/** Convert one value. Throws when either unit is unknown or the dimensions differ. */
export function convertValue(value: number, from: string, to: string): number {
  const uf = parseUnits(from);
  const ut = parseUnits(to);
  if (!uf) throw new Error(`Unknown unit '${from}'. Add it to lib/units.ts if the source is real.`);
  if (!ut) throw new Error(`Unknown unit '${to}'. Add it to lib/units.ts if the source is real.`);
  if (uf.dim !== ut.dim) {
    throw new Error(`Cannot convert ${from} (${uf.dim}) to ${to} (${ut.dim}) — different dimensions.`);
  }
  if (!Number.isFinite(value)) return value;
  const canonical = value * uf.factor + (uf.offset ?? 0);
  return (canonical - (ut.offset ?? 0)) / ut.factor;
}

/** Convert a numeric array, leaving non-finite entries untouched. */
export function convertSeries(values: number[], from: string, to: string): number[] {
  if (normalize(from) === normalize(to)) return values.slice();
  return values.map((v) => convertValue(v, from, to));
}

/** Convert [timestamp, value] pairs, keeping timestamps. */
export function convertPoints<T extends [string, number]>(points: T[], from: string, to: string): [string, number][] {
  if (normalize(from) === normalize(to)) return points.map((p) => [p[0], p[1]]);
  return points.map((p) => [p[0], convertValue(p[1], from, to)]);
}
