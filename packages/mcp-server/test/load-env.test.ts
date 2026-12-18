// Unit tests for the .env loader (lib/load-env.ts). Pure — writes a temp file.

import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadEnvFile } from "../src/lib/load-env.ts";

test("loadEnvFile: parses KEY=VALUE, comments, quotes, export; real env wins", () => {
  const path = join(tmpdir(), `hydro-env-${process.pid}.env`);
  writeFileSync(
    path,
    [
      "# a comment",
      "",
      "HYDRO_KEY_FOO=plainvalue",
      'HYDRO_KEY_BAR="quoted value"',
      "export HYDRO_KEY_BAZ=exported",
      "HYDRO_KEY_EXISTING=from-file",
    ].join("\n")
  );
  process.env.HYDRO_KEY_EXISTING = "from-real-env";
  try {
    const n = loadEnvFile(path);
    assert.equal(n, 3, "3 new vars set (EXISTING already present, so skipped)");
    assert.equal(process.env.HYDRO_KEY_FOO, "plainvalue");
    assert.equal(process.env.HYDRO_KEY_BAR, "quoted value");
    assert.equal(process.env.HYDRO_KEY_BAZ, "exported");
    assert.equal(process.env.HYDRO_KEY_EXISTING, "from-real-env", "real env not overridden");
  } finally {
    for (const k of ["FOO", "BAR", "BAZ", "EXISTING"]) delete process.env[`HYDRO_KEY_${k}`];
    rmSync(path, { force: true });
  }
});

test("loadEnvFile: absent file → 0, no throw", () => {
  assert.equal(loadEnvFile(join(tmpdir(), "definitely-not-here.env")), 0);
});
