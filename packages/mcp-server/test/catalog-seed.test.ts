// Catalog.seed while the catalog is being read (catalog.ts). Servers seed the catalog as they
// start, and seeding with TRUNCATE deadlocked against a search reading two of the tables
// (2026-11-11). Seeds from two pools, as from two processes, run here against readers of the
// same tables. Every read succeeds and finds the full catalog: the old one until a seed
// commits, the new one after. The test runs in a database of its own, created before and
// dropped after, so its seeds are the only writers and no other test file reads mid-seed.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createPool, migrate, type Pool } from "@hydromcp/workspace-store";
import { Catalog } from "../src/catalog/catalog.ts";
import { buildCatalogRows } from "../src/catalog/build.ts";
import type { CatalogRows } from "../src/catalog/generate.ts";
import { createOwnTestDatabase, type OwnTestDatabase } from "../../workspace-store/scripts/own-test-db.ts";

let db: OwnTestDatabase;
let pools: Pool[] = [];
let rows: CatalogRows;

before(async () => {
  db = await createOwnTestDatabase("catalog_seed");
  pools = [createPool(db.url), createPool(db.url), createPool(db.url)];
  rows = await buildCatalogRows();
  await migrate(pools[0]);
  const catalog = new Catalog(pools[0]);
  await catalog.applySchema();
  await catalog.seed(rows);
});

after(async () => {
  await Promise.all(pools.map((p) => p.end()));
  await db?.drop();
});

test("seeds run at once from two processes and searches run beside them, with no deadlock and no empty catalog", async () => {
  const [seedA, seedB, reads] = pools.map((p) => new Catalog(p));
  // params lists only an active datatype's params.
  const active = new Set(rows.datatypes.filter((d) => d.active).map((d) => `${d.source}/${d.datatype}`));
  const { source, datatype } = rows.params.find((p) => active.has(`${p.source}/${p.datatype}`))!;
  const wanted = rows.params.filter((p) => p.source === source && p.datatype === datatype).length;

  // A source with no rows at all would mean a read between a seed's DELETE and its INSERTs.
  let seeding = true;
  let rounds = 0;
  const reader = async () => {
    while (seeding) {
      // The search that deadlocked: params joins datasource_param to datasource_datatype.
      const [params, datatypes, overview] = await Promise.all([
        reads.params(source, datatype),
        reads.datatypes(source),
        reads.overview(),
        reads.vocabulary(),
      ]);
      assert.equal(params.length, wanted, "a search found the catalog half-replaced");
      assert.ok(datatypes.length > 0, "a search found no datatypes for a catalogued source");
      assert.ok(overview.length > 0, "a search found an empty catalog");
      rounds++;
    }
  };
  const seeds = async (catalog: Catalog) => {
    for (let i = 0; i < 2; i++) await catalog.seed(rows);
  };

  const readers = [reader(), reader(), reader()];
  try {
    await Promise.all([seeds(seedA), seeds(seedB)]);
  } finally {
    seeding = false;
  }
  await Promise.all(readers);
  assert.ok(rounds > 0, "the readers ran while the seeds did");
  assert.equal((await reads.params(source, datatype)).length, wanted);
});
