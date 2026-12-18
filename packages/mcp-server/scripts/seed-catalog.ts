// Seed the datasource catalog: apply the schema, introspect HydroLang's datasources,
// overlay the curated fields, and load Postgres. Idempotent (truncates + reloads).
// Run: npm run seed-catalog

import { createPool } from "@hydromcp/workspace-store";
import { Catalog } from "../src/catalog/catalog.ts";
import { buildCatalogRows } from "../src/catalog/build.ts";

const pool = createPool(process.env.DATABASE_URL);
const catalog = new Catalog(pool);

await catalog.applySchema();
const rows = await buildCatalogRows();
await catalog.seed(rows);

const executable = rows.sources.filter((s) => s.executable).map((s) => s.source);
console.log(
  `Seeded catalog: ${rows.sources.length} sources, ${rows.datatypes.length} datatypes, ` +
    `${rows.params.length} params. Executable: ${executable.join(", ") || "(none)"}.`
);
await pool.end();
