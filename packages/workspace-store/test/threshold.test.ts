import { test } from "node:test";
import assert from "node:assert/strict";
import {
  shouldInline,
  boundPreview,
  INLINE_MAX_ELEMENTS,
} from "../src/threshold.ts";
import { formatHandle, parseHandle, isHandle, newArtifactId } from "../src/handle.ts";
import { summarize } from "../src/summarize.ts";

/** Run `fn` with env vars temporarily set, restoring them after. */
function withEnv(vars: Record<string, string>, fn: () => void): void {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("small values inline", () => {
  assert.equal(shouldInline(0.87), true); // a Nash-Sutcliffe score
  assert.equal(shouldInline([1, 2, 3, 4, 5]), true);
  assert.equal(shouldInline({ nse: 0.87, kge: 0.9 }), true);
});

test("too many elements → handle", () => {
  const big = Array.from({ length: INLINE_MAX_ELEMENTS + 1 }, (_, i) => i);
  assert.equal(shouldInline(big), false);
});

test("over 2KB serialized → handle", () => {
  // 100 elements but each a long string ⇒ under element cap, over byte cap
  const wide = Array.from({ length: 100 }, () => "x".repeat(40));
  assert.equal(shouldInline(wide), false);
});

test("binary always → handle", () => {
  assert.equal(shouldInline(new Uint8Array(8)), false);
});

test("inline limits are overridable from the env", () => {
  const six = [1, 2, 3, 4, 5, 6];
  assert.equal(shouldInline(six), true); // under the default 200-element cap
  withEnv({ HYDRO_INLINE_MAX_ELEMENTS: "5" }, () => {
    assert.equal(shouldInline(six), false); // now over the (lowered) element cap
  });
  withEnv({ HYDRO_INLINE_MAX_BYTES: "4" }, () => {
    assert.equal(shouldInline(six), false); // serialized "[1,2,3,4,5,6]" > 4 bytes
  });
});

test("boundPreview slices arrays to the element cap (default 2)", () => {
  assert.deepEqual(boundPreview([1, 2, 3, 4, 5]), [1, 2]);
  withEnv({ HYDRO_PREVIEW_MAX_ELEMENTS: "3" }, () => {
    assert.deepEqual(boundPreview([1, 2, 3, 4, 5]), [1, 2, 3]);
  });
});

test("boundPreview enforces a byte backstop on fat array elements", () => {
  // Two elements, each well over the byte cap → drop to one; a record still over the cap is cut
  // to its fields, a long string shortened, and anything else collapses to a size marker.
  const fat = [{ blob: "x".repeat(2000) }, { blob: "y".repeat(2000) }];
  assert.deepEqual(boundPreview(fat), [{ blob: `${"x".repeat(80)}…` }]);
  const strings = ["x".repeat(2000), "y"];
  const bounded = boundPreview(strings) as Array<{ truncated?: boolean; bytes?: number }>;
  assert.equal(bounded.length, 1);
  assert.equal(bounded[0].truncated, true);
  assert.ok((bounded[0].bytes ?? 0) > 1024);
});

test("boundPreview keeps a long row's values: nulls left out, the fields that fit, and how many didn't", () => {
  // A gauge's site information: one row of 1.6 KB, mostly codes and nulls, used to come back as
  // { truncated: true } and was read with run_hydrolang_code (the evaluation of 2026-10-08).
  const row: Record<string, unknown> = { id: "USGS-05454000", monitoring_location_name: "Rapid Creek near Iowa City, IA", contributing_drainage_area: null, drainage_area: 25.3 };
  for (let i = 0; i < 60; i++) row[`field_${i}`] = `value number ${i} of a long record`;
  const [cut] = boundPreview([row]) as Array<Record<string, unknown>>;
  assert.equal(cut.drainage_area, 25.3);
  assert.equal(cut.monitoring_location_name, "Rapid Creek near Iowa City, IA");
  assert.ok(!("contributing_drainage_area" in cut));
  assert.match(String(cut["…"]), /^\d+ more field\(s\)$/);
  assert.ok(byteLenOf(cut) <= 1024);
});

test("boundPreview marks oversized objects/strings", () => {
  const bigObj = { data: "z".repeat(2000) };
  assert.deepEqual(boundPreview(bigObj), { truncated: true, bytes: byteLenOf(bigObj) });

  const bigStr = "s".repeat(2000);
  const bounded = boundPreview(bigStr) as string;
  assert.ok(bounded.endsWith("…"));
  assert.ok(bounded.length <= 1025);
});

function byteLenOf(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v), "utf8");
}

test("a handle is ws:// and seven characters, the last a check of the rest; it reads in either case", () => {
  const id = newArtifactId();
  assert.match(id, /^[0-9a-hjkmnp-tv-z]{7}$/);
  const h = formatHandle(id);
  assert.equal(h, `ws://${id}`);
  assert.equal(isHandle(h), true);
  assert.deepEqual(parseHandle(h), { artifactId: id });
  assert.deepEqual(parseHandle(h.toUpperCase().replace("WS://", "ws://")), { artifactId: id });
  // Drawn at random: a thousand are a thousand.
  assert.equal(new Set(Array.from({ length: 1000 }, () => newArtifactId())).size, 1000);
});

test("a handle mistyped by one character, or with two neighbours swapped, is refused, not looked up", () => {
  const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
  let missed = 0;
  let tried = 0;
  for (let n = 0; n < 200; n++) {
    const id = newArtifactId();
    for (let i = 0; i < 7; i++) {
      for (const c of ALPHABET) {
        if (c === id[i]) continue;
        tried++;
        try {
          parseHandle("ws://" + id.slice(0, i) + c + id.slice(i + 1));
          missed++;
        } catch {}
      }
      if (i < 6 && id[i] !== id[i + 1]) {
        tried++;
        try {
          parseHandle("ws://" + id.slice(0, i) + id[i + 1] + id[i] + id.slice(i + 2));
          missed++;
        } catch {}
      }
    }
  }
  // The check misses only a body character changed between 0 and z, 31 apart.
  assert.ok(missed / tried < 0.01, `${missed} of ${tried} mistypings passed`);
});

test("parseHandle refuses what is not a handle, the old form among them, in words", () => {
  assert.throws(() => parseHandle("not-a-handle"), /Not a workspace handle/);
  assert.throws(() => parseHandle("ws://only-session"), /Malformed handle: .* A handle is ws:\/\/ and seven letters and digits/);
  assert.throws(() => parseHandle("ws://0f3c2a1e-0000-4000-8000-000000000000/artifact-0001"), /Malformed handle/);
});

test("summarize flat numeric series", () => {
  const s = summarize([10, 12, 9, 15, 20], "timeseries");
  assert.equal(s.summary?.count, 5);
  assert.equal(s.summary?.min, 9);
  assert.equal(s.summary?.max, 20);
  assert.equal(s.summary?.mean, 13.2);
  assert.deepEqual(s.shape, [5]);
});

test("summarize timeseries pairs counts missing", () => {
  const series = [
    ["2020-01-01", 12.1],
    ["2020-01-02", null],
    ["2020-01-03", 12.3],
  ];
  const s = summarize(series, "timeseries");
  assert.equal(s.summary?.count, 2);
  assert.equal(s.summary?.missing, 1);
  assert.deepEqual(s.preview, series.slice(0, 2));
});
