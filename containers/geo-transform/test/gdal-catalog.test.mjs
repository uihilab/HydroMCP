// GDAL's catalog: the committed src/gdal/catalog.json is what the image's GDAL
// describes, and every algorithm in it has a listing decision.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildCatalog } from "../src/gdal/catalog.mjs";
import { LISTING, proposed } from "../src/gdal/listing.mjs";

const committed = JSON.parse(readFileSync(new URL("../src/gdal/catalog.json", import.meta.url), "utf8"));

test("the committed GDAL catalog is what this image's GDAL describes", () => {
  const now = buildCatalog();
  assert.equal(committed.gdal, now.gdal, "a different GDAL: regenerate with scripts/gdal-catalog.mjs");
  assert.deepEqual(committed.algorithms.map((a) => a.id), now.algorithms.map((a) => a.id));
  assert.deepEqual(committed, now, "an algorithm's arguments changed: regenerate with scripts/gdal-catalog.mjs");
});

test("every GDAL algorithm has a listing decision, and every decision names one", () => {
  const ids = new Set(committed.algorithms.map((a) => a.id));
  const undecided = [...ids].filter((id) => !LISTING[id]);
  assert.deepEqual(undecided, [], `no listing decision (hidden until src/gdal/listing.mjs has one): ${undecided.join(", ")}`);
  const stale = Object.keys(LISTING).filter((id) => !ids.has(id));
  assert.deepEqual(stale, [], `decisions for algorithms GDAL no longer has: ${stale.join(", ")}`);
});

test("no listed algorithm is one the rules would hide, and each hidden one says why", () => {
  for (const alg of committed.algorithms) {
    const d = LISTING[alg.id];
    if (d.list) assert.equal(proposed(alg).list, true, `${alg.id} is listed but reads no dataset or gives nothing back`);
    else assert.match(d.why, /^(files|driver|in-place|many|empty|imagery|format|later|removed)$/, alg.id);
  }
});

test("every listed algorithm's datasets are a raster, a vector or a multidimensional dataset", () => {
  for (const alg of committed.algorithms.filter((a) => LISTING[a.id]?.list)) {
    for (const a of alg.args.filter((x) => x.dataset)) {
      assert.ok(a.dataset.kinds.length && a.dataset.kinds.every((k) => ["raster", "vector", "multidim_raster"].includes(k)), `${alg.id}.${a.name}: ${a.dataset.kinds}`);
    }
  }
});
