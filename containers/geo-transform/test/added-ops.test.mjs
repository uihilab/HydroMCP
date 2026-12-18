// The geo ops added as files in src/ops/added/ (src/ops/added.mjs): each one's group is a listed
// group, it has keywords and searches, and each of its cases gives its known result when the op
// is run as run_geo_op runs it. The two templates are checked too, so a copy of either starts out
// right. With no op file added, only the templates are checked.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { getOp } from "../src/ops/index.mjs";
import { ADDED_OPS, ADDED_GDAL } from "../src/ops/added.mjs";
import { GROUP_ORDER } from "../src/ops/meta.mjs";
import { LISTING, proposed } from "../src/gdal/listing.mjs";

const DATA = new URL("./data/", import.meta.url);
const CATALOG = JSON.parse(readFileSync(new URL("../src/gdal/catalog.json", import.meta.url), "utf8"));

/** A case's input as the op is given it: JSON for records and GeoJSON, a file's bytes for { file }. */
async function bytesOf(input) {
  if (input && typeof input === "object" && !Array.isArray(input) && typeof input.file === "string") return readFile(new URL(input.file, DATA));
  return Buffer.from(JSON.stringify(input), "utf8");
}

/** Where `got` differs from `want`, numbers within `tol`; null when it doesn't. */
function differ(want, got, tol, path = "result") {
  if (typeof want === "number" && typeof got === "number") return Math.abs(want - got) <= tol ? null : `${path}: expected ${want}, got ${got}`;
  if (Array.isArray(want)) {
    if (!Array.isArray(got)) return `${path}: expected an array, got ${JSON.stringify(got)}`;
    if (want.length !== got.length) return `${path}: expected ${want.length} items, got ${got.length}`;
    for (let i = 0; i < want.length; i++) {
      const d = differ(want[i], got[i], tol, `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (want && typeof want === "object") {
    if (!got || typeof got !== "object") return `${path}: expected an object, got ${JSON.stringify(got)}`;
    for (const k of Object.keys(want)) {
      const d = differ(want[k], got[k], tol, `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return JSON.stringify(want) === JSON.stringify(got) ? null : `${path}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`;
}

/** Run each of an op's cases with `run`, and say what differs. */
async function checkCases(op, run) {
  for (const [i, c] of (op.cases ?? []).entries()) {
    // An internal op takes its series in params, so a case may give no input.
    const inputs = { ...(c.input !== undefined ? { data: await bytesOf(c.input) } : {}), ...(c.other !== undefined ? { other: await bytesOf(c.other) } : {}) };
    const res = await run({ params: c.params ?? {}, inputs });
    const tol = c.tolerance ?? 1e-9;
    if (c.returns !== undefined) {
      const out = JSON.parse(Buffer.from(res.bytes).toString("utf8"));
      const d = differ(c.returns, out, tol);
      assert.equal(d, null, `${op.file}: case ${i + 1}: ${d}`);
    }
    if (c.summary !== undefined) {
      const d = differ(c.summary, res.summary, tol, "summary");
      assert.equal(d, null, `${op.file}: case ${i + 1}: ${d}`);
    }
  }
}

function checkListing(op) {
  assert.ok(GROUP_ORDER.includes(op.group), `${op.file}: group must be one of: ${GROUP_ORDER.join("; ")}. It is ${JSON.stringify(op.group)}.`);
  assert.ok(Array.isArray(op.keywords) && op.keywords.length > 0, `${op.file}: give it keywords, the phrases a user would search for it by.`);
  assert.ok(Array.isArray(op.searches) && op.searches.length > 0, `${op.file}: give it searches, the words a user would search for it with.`);
}

for (const op of ADDED_OPS) {
  // An internal op (the work of a remote analysis function) is not listed; its cases are optional.
  if (op.internal) {
    if (op.cases?.length) test(`${op.id}: each of its cases gives its known result`, async () => checkCases(op, (args) => getOp(op.id)(args)));
    continue;
  }
  test(`${op.id}: listed under a group, with keywords and searches`, () => checkListing(op));
  test(`${op.id}: each of its cases gives its known result`, async () => {
    assert.ok(op.cases?.length, `${op.file}: give it cases, calls with results worked out by hand or by another program.`);
    await checkCases(op, (args) => getOp(op.id)(args));
  });
}

for (const op of ADDED_GDAL) {
  test(`${op.id}: listed under a group, with keywords and searches`, () => checkListing(op));
  // A GDAL algorithm can read a dataset and give one back and still fail to run (gdal.raster.pipeline,
  // whose output the service reads as a report): a case is what runs it.
  test(`${op.id}: each of its cases gives its known result`, async () => {
    assert.ok(op.cases?.length, `${op.file}: give it a case, a call with its known result: it is what runs the algorithm here.`);
    await checkCases(op, (args) => getOp(op.id)(args));
  });
}

test("the template for an op of our own is a working op", async () => {
  const { TABLE_TAIL: op } = await import("../src/ops/added/_template.mjs");
  const t = { ...op, file: "src/ops/added/_template.mjs" };
  checkListing(t);
  await checkCases(t, (args) => op.run(args));
});

test("the template for a GDAL algorithm names one that may be offered and is not yet", async () => {
  const { GDAL_VECTOR_SORT: op } = await import("../src/ops/added/_template-gdal.mjs");
  checkListing({ ...op, file: "src/ops/added/_template-gdal.mjs" });
  assert.ok(op.cases?.length, "the GDAL template gives a case, as an added algorithm must");
  const alg = CATALOG.algorithms.find((a) => a.id === op.gdal);
  assert.ok(alg, `GDAL has no algorithm ${op.gdal}`);
  assert.equal(proposed(alg).list, true, `${op.gdal} reads no dataset or gives nothing back`);
  // Unless a file in added/ offers it: the template copied into use.
  if (!ADDED_GDAL.some((o) => o.gdal === op.gdal)) assert.equal(LISTING[op.gdal].list, false, `${op.gdal} is offered already: the template should name one that is not`);
  for (const p of Object.keys(op.example.params)) assert.ok(alg.args.some((a) => a.name === p), `${op.gdal} has no param ${p}`);
});
