// Inline threshold: small results return inline rather than as a
// handle. The limit is 2 KB serialized OR 200 elements, whichever is hit first —
// so a value inlines only if it is under BOTH limits. Both limits, plus the
// preview bounds below, are overridable from the environment (read at call time
// so a host can tune them without a rebuild).
//
//   HYDRO_INLINE_MAX_BYTES      (default 2048)  inline serialized-byte ceiling
//   HYDRO_INLINE_MAX_ELEMENTS   (default 200)   inline leaf-element ceiling
//   HYDRO_PREVIEW_MAX_ELEMENTS  (default 2)     preview array-slice length
//   HYDRO_PREVIEW_MAX_BYTES     (default 1024)  preview serialized-byte ceiling

/** Defaults; the env vars above win when set to a positive integer. */
export const INLINE_MAX_BYTES = 2 * 1024;
export const INLINE_MAX_ELEMENTS = 200;
export const PREVIEW_MAX_ELEMENTS = 2;
export const PREVIEW_MAX_BYTES = 1024;

/** Parse a positive-integer env var, falling back to `fallback` if unset/invalid. */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export const inlineMaxBytes = (): number => envInt("HYDRO_INLINE_MAX_BYTES", INLINE_MAX_BYTES);
export const inlineMaxElements = (): number => envInt("HYDRO_INLINE_MAX_ELEMENTS", INLINE_MAX_ELEMENTS);
export const previewMaxElements = (): number => envInt("HYDRO_PREVIEW_MAX_ELEMENTS", PREVIEW_MAX_ELEMENTS);
export const previewMaxBytes = (): number => envInt("HYDRO_PREVIEW_MAX_BYTES", PREVIEW_MAX_BYTES);

function isBinary(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array || Buffer.isBuffer(value);
}

/** Leaf-element count: rows for an array, byteLength for binary, 1 otherwise. */
export function countElements(value: unknown): number {
  if (isBinary(value)) return (value as Uint8Array).byteLength;
  if (Array.isArray(value)) return value.length;
  return 1;
}

/** Serialized byte size used for the threshold check. */
export function byteSize(value: unknown): number {
  if (isBinary(value)) return (value as Uint8Array).byteLength;
  return Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
}

/** True when the value is small enough to return inline instead of as a handle. */
export function shouldInline(value: unknown): boolean {
  if (isBinary(value)) return false; // binary payloads always get a handle
  return (
    countElements(value) <= inlineMaxElements() &&
    byteSize(value) <= inlineMaxBytes()
  );
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v) && !isBinary(v);

/** Longest string value a cut record keeps whole, and largest nested value it keeps at all. */
const RECORD_STRING = 80;
const RECORD_NESTED = 200;

/**
 * A record cut to fit `maxBytes`: empty (null) fields left out, long strings shortened, large
 * nested values dropped, and the fields kept in order while they fit. `…` says how many fields
 * with a value were left out.
 */
function shrinkRecord(rec: Record<string, unknown>, maxBytes: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const room = maxBytes - 32; // for the field that says what was left out
  let left = 0;
  for (const [k, v] of Object.entries(rec)) {
    if (v === null || v === undefined) continue;
    const kept = typeof v === "string" && v.length > RECORD_STRING ? `${v.slice(0, RECORD_STRING)}…` : v;
    if (typeof kept === "object" && byteSize(kept) > RECORD_NESTED) { left++; continue; }
    out[k] = kept;
    if (byteSize(out) > room) { delete out[k]; left++; }
  }
  if (left) out["…"] = `${left} more field(s)`;
  return out;
}

/**
 * Bound a preview so it can never itself leak a large payload into context.
 * The bound is *type-aware*: arrays are capped by element count first (a slice),
 * then by serialized bytes as a backstop; strings and objects are capped by bytes.
 * A value too big even at one element collapses to a `{ truncated, bytes }` marker.
 * Both caps come from the env (previewMaxElements / previewMaxBytes).
 */
export function boundPreview(value: unknown): unknown {
  if (value === undefined || value === null) return value;
  const maxBytes = previewMaxBytes();

  if (typeof value === "string") {
    return Buffer.byteLength(value, "utf8") > maxBytes ? value.slice(0, maxBytes) + "…" : value;
  }

  if (Array.isArray(value)) {
    let arr = value.slice(0, previewMaxElements());
    // Byte backstop: drop trailing elements until the slice fits.
    while (arr.length > 1 && byteSize(arr) > maxBytes) arr = arr.slice(0, arr.length - 1);
    // A single element still over the cap: a record is cut to the fields that fit, so a table of
    // one long row (a gauge's site information) still shows its values; anything else becomes a
    // size marker.
    if (arr.length === 1 && byteSize(arr) > maxBytes) {
      const [only] = arr;
      return [isRecord(only) ? shrinkRecord(only, maxBytes) : { truncated: true, bytes: byteSize(only) }];
    }
    return arr;
  }

  // Scalars / plain objects: keep if small, else a size marker.
  const size = byteSize(value);
  return size > maxBytes ? { truncated: true, bytes: size } : value;
}
