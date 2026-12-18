// Apply the workspace-store schema. Usage: npm run migrate
import { createPool, migrate } from "../src/db.ts";

const pool = createPool();
try {
  await migrate(pool);
  console.log("schema applied to", process.env.DATABASE_URL ?? "default (hydromcp)");
} finally {
  await pool.end();
}
