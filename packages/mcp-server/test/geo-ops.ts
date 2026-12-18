// The listed geo ops as GET /ops gives them and list_geo_ops lists them, read from the service's
// own descriptor tables (containers/geo-transform/src/ops/meta.mjs for ours, src/gdal/describe.mjs
// for GDAL's under the summaries of src/ops/gdal-relay.mjs, none of which loads GDAL), so the
// tests of finding and describing an op need no service. A delisted op is left out, and its keywords are its replacement's.

import type { OpDescriptor } from "../src/geo/ops-registry.ts";

type Meta = Record<string, Omit<OpDescriptor, "id"> & { internal?: boolean }>;
const SERVICE = new URL("../../../containers/geo-transform/src/", import.meta.url);

/** Every op GET /ops serves (internal ones aside), delisted ones included. */
export async function servedOps(): Promise<OpDescriptor[]> {
  const { OP_META } = (await import(new URL("ops/meta.mjs", SERVICE).href)) as { OP_META: Meta };
  const { GDAL_META, withReplacements } = (await import(new URL("gdal/describe.mjs", SERVICE).href)) as { GDAL_META: Meta; withReplacements: (ops: OpDescriptor[]) => OpDescriptor[] };
  const { relayed } = (await import(new URL("ops/gdal-relay.mjs", SERVICE).href)) as { relayed: (ops: OpDescriptor[]) => OpDescriptor[] };
  const all = Object.entries({ ...OP_META, ...GDAL_META }).filter(([, m]) => !m.internal).map(([id, m]) => ({ id, ...m }));
  return relayed(withReplacements(all));
}

/** The ops list_geo_ops lists. */
export async function listedOps(): Promise<OpDescriptor[]> {
  return (await servedOps()).filter((o) => !o.delisted);
}

/** The service's ops added as files (ops/added/) and taken out (ops/removed.mjs). */
export async function opChanges(): Promise<{ ours: { id: string; file: string; searches?: string[] }[]; gdal: { id: string; file: string; searches?: string[] }[]; removed: Record<string, string> }> {
  const m = (await import(new URL("ops/added.mjs", SERVICE).href)) as { ADDED_OPS: any[]; ADDED_GDAL: any[]; REMOVED: Record<string, string> };
  return { ours: m.ADDED_OPS, gdal: m.ADDED_GDAL, removed: m.REMOVED };
}

/** A search query without the ops taken out in ops/removed.mjs among the ones it expects: skip
 *  when it expected only those, and touched when it expected some of them, so it is not held to
 *  the result recorded before they were taken out. */
export function withoutRemoved<Q extends { must: string[]; none?: boolean }>(q: Q, removed: Record<string, string>): { q: Q; skip: boolean; touched: boolean } {
  const must = q.must.filter((id) => !(id in removed));
  const touched = must.length !== q.must.length;
  return { q: touched ? { ...q, must } : q, skip: touched && !must.length && !q.none, touched };
}
