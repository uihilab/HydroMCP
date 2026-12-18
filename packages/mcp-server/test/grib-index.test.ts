// GRIB2 inventory parsing (gridded/grib-index.ts). Pure — no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseNoaaIdx, parseEcmwfIndex, findMessages } from "../src/gridded/grib-index.ts";

test("NOAA .idx: byte ranges run to the next message; the last is open-ended", () => {
  const idx = [
    "70:35000000:d=2026092412:UGRD:10 m above ground:anl:",
    "71:36553032:d=2026092412:TMP:2 m above ground:anl:",
    "72:37769206:d=2026092412:TMP:2 m above ground:1 hour fcst:",
  ].join("\n");
  const msgs = parseNoaaIdx(idx);
  assert.deepEqual(msgs[1], {
    offset: 36553032,
    end: 37769205,
    fields: { variable: "TMP", level: "2 m above ground", forecast: "anl", date: "2026092412" },
  });
  assert.equal(msgs[2].end, undefined);
  const hits = findMessages(msgs, { variable: "tmp", level: "2 m above ground" });
  assert.deepEqual(hits.map((m) => m.fields.forecast), ["anl", "1 hour fcst"]);
});

test("ECMWF .index: JSON lines with offset and length", () => {
  const idx = [
    '{"domain": "g", "date": "20260924", "time": "0000", "step": "24", "param": "2t", "levtype": "sfc", "_offset": 1000, "_length": 500}',
    '{"domain": "g", "date": "20260924", "time": "0000", "step": "24", "param": "tp", "levtype": "sfc", "_offset": 1500, "_length": 700}',
  ].join("\n");
  const [t2m] = findMessages(parseEcmwfIndex(idx), { param: "2t" });
  assert.equal(t2m.offset, 1000);
  assert.equal(t2m.end, 1499);
  assert.equal(t2m.fields.step, "24");
  assert.ok(!("_offset" in t2m.fields));
});
