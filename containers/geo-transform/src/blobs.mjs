// Shared-blob-volume I/O. The host bind-mounts HYDRO_BLOB_ROOT; refs are paths
// relative to that root. Inputs are read by ref; outputs are written under
// `_geo_out/<uuid>` and returned as a ref the host ingests into the workspace
// store. Payloads therefore cross via the volume, never the HTTP wire
//.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";

const ROOT = resolve(process.env.HYDRO_BLOB_ROOT ?? "/data/blobs");

/** Resolve a ref to an absolute path, refusing traversal outside the blob root. */
export function resolveRef(ref) {
  if (typeof ref !== "string" || ref.length === 0) throw new Error("blob ref must be a non-empty string");
  const abs = resolve(ROOT, ref);
  if (abs !== ROOT && !abs.startsWith(ROOT + sep)) throw new Error(`blob ref escapes the blob root: ${ref}`);
  return abs;
}

/** Read one input blob's raw bytes by ref. */
export async function readBlob(ref) {
  return readFile(resolveRef(ref));
}

/** Resolve a `{ name: ref }` map to `{ name: Buffer }`. */
export async function readInputs(inputRefs = {}) {
  const out = {};
  for (const [name, ref] of Object.entries(inputRefs)) out[name] = await readBlob(ref);
  return out;
}

/** Write output bytes under `_geo_out/`, returning the ref (relative to root). */
export async function writeOutput(bytes) {
  const ref = join("_geo_out", `${randomUUID()}.bin`);
  const abs = resolve(ROOT, ref);
  await mkdir(join(ROOT, "_geo_out"), { recursive: true });
  await writeFile(abs, bytes);
  return ref.split(sep).join("/");
}

export { ROOT as BLOB_ROOT };
