// The geo ops added as files in the service's src/ops/added/ (containers/geo-transform): each of
// an op's searches lists it among the first five results of list_geo_ops's search, over the ops
// the service lists. Their cases are run by the service's own tests
// (containers/geo-transform/test/added-ops.test.mjs). With no op file added, there is nothing to run.

import { test } from "node:test";
import assert from "node:assert/strict";
import { findOps } from "../src/geo/find.ts";
import { listedOps, opChanges } from "./geo-ops.ts";

const ops = await listedOps();
const { ours, gdal } = await opChanges();

// An internal op (the work of a remote analysis function) is not listed, so it has no searches.
for (const op of [...ours.filter((o: any) => !o.internal), ...gdal]) {
  test(`${op.id}: each of its searches lists it among the first five`, () => {
    assert.ok(op.searches?.length, `${op.file}: give it searches, the words a user would search for it with.`);
    for (const q of op.searches!) {
      const ids = findOps(ops, q, 5).rows.map((r) => r.op.id);
      assert.ok(ids.includes(op.id), `${op.file}: the search '${q}' lists ${ids.join(", ") || "nothing"} first, not ${op.id}. Add the words of this search to its keywords, or change the search.`);
    }
  });
}
