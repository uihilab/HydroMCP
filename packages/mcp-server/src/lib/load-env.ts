// Minimal .env loader for local/dev secret configuration (chiefly HYDRO_KEY_* API keys,
// see retrievers/keys.ts). Real environment variables always win: a value already present
// in process.env (from the shell or the Claude Desktop `env` block) is NOT overwritten, so
// .env only provides defaults. No dependency, predictable precedence — we don't use
// process.loadEnvFile() precisely because its override semantics are the opposite of what
// we want here.

import { readFileSync, existsSync } from "node:fs";

/**
 * Load KEY=VALUE lines from `path` into process.env WITHOUT overwriting existing vars.
 * Supports `#` comments, blank lines, optional `export ` prefix, and quoted values.
 * Returns the number of variables newly set (0 if the file is absent).
 */
export function loadEnvFile(path: string): number {
  if (!existsSync(path)) return 0;
  let set = 0;
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!key || key in process.env) continue; // real env wins
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
    set++;
  }
  return set;
}
