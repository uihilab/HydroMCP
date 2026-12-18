// lib/guard.ts and lib/body.ts: what a careless or weaker client sends — a configured key in
// an ordinary param, the same failing request in a loop, a source's allowance already spent,
// params in a slightly wrong form — and a vendor response too big to hold.

import { test } from "node:test";
import assert from "node:assert/strict";
import { allowanceHold, forgetAllowances, keyInParams, normalizeParams, noteAllowance, recordFailure, recordSuccess, repeatedFailure, requestKey } from "../src/lib/guard.ts";
import { readCapped } from "../src/lib/body.ts";

test("a configured key in any param is found, and only the env var is named", () => {
  process.env.HYDRO_KEY_GUARDTEST = "abcdefgh12345678";
  assert.deepEqual(keyInParams({ stationid: "GHCND:X", siteName: "abcdefgh12345678" }), { param: "siteName", envVar: "HYDRO_KEY_GUARDTEST" });
  assert.equal(keyInParams({ stationid: "GHCND:USW00014933" }), null);
  delete process.env.HYDRO_KEY_GUARDTEST;
});

test("the same failing request is stopped after 3 failures; success clears it", () => {
  const k = requestKey("s1", "usgs", "daily", { b: 1, a: 2 });
  assert.equal(k, requestKey("s1", "usgs", "daily", { a: 2, b: 1 }), "key order doesn't matter");
  for (let i = 0; i < 3; i++) {
    assert.equal(repeatedFailure(k), null);
    recordFailure(k, "Unknown param 'bogus'");
  }
  assert.match(repeatedFailure(k)!, /failed 3 times \(last: Unknown param 'bogus'\)/);
  recordSuccess(k);
  assert.equal(repeatedFailure(k), null);
});

test("requests stop when the source says none are left, for the wait it names", () => {
  forgetAllowances();
  const t = Date.parse("2026-11-23T12:00:00Z");
  const reply = (h: Record<string, string>) => new Headers(h);
  // Replies that state what is left: sent while any are.
  assert.equal(allowanceHold("src", 1000, t), null);
  noteAllowance("src", 200, reply({ "x-ratelimit-limit": "1000", "x-ratelimit-remaining": "1" }), t);
  assert.equal(allowanceHold("src", 1000, t + 1), null);
  // None left, no wait named: held 60 s, then the next one goes out.
  noteAllowance("src", 200, reply({ "x-ratelimit-limit": "1000", "x-ratelimit-remaining": "0" }), t + 2);
  assert.match(allowanceHold("src", 1000, t + 1002)!, /allows this server 1000 requests per hour and none are left.*another 59 s/);
  assert.equal(allowanceHold("src", 1000, t + 2 + 60_000), null);
  // A 429 with Retry-After: held for that long.
  noteAllowance("src", 429, reply({ "retry-after": "300", "x-ratelimit-remaining": "0" }), t);
  assert.match(allowanceHold("src", 1000, t + 299_000)!, /another 1 s/);
  assert.equal(allowanceHold("src", 1000, t + 300_000), null);
  // Another source is not held by this one.
  noteAllowance("src", 429, reply({ "retry-after": "300" }), t);
  assert.equal(allowanceHold("other", 1000, t + 1), null);
});

test("a source that states no allowance is counted against the assumed hourly limit", () => {
  forgetAllowances();
  const t = Date.parse("2026-11-23T12:00:00Z");
  for (let i = 0; i < 3; i++) {
    assert.equal(allowanceHold("quiet", 3, t + i * 1000), null);
    noteAllowance("quiet", 200, new Headers(), t + i * 1000);
  }
  assert.match(allowanceHold("quiet", 3, t + 10_000)!, /stated no allowance.*sent 3 requests in the last hour.*\(3\).*in 3590 s/);
  assert.equal(allowanceHold("quiet", 3, t + 60 * 60_000), null, "the first request is over an hour old");
  // Once a reply states what is left, that count is the source's.
  noteAllowance("quiet", 200, new Headers({ "x-ratelimit-remaining": "40" }), t + 60 * 60_000);
  for (let i = 0; i < 10; i++) assert.equal(allowanceHold("quiet", 3, t + 60 * 60_000 + i), null);
});

test("params in a readable wrong form are read as meant", () => {
  assert.deepEqual(normalizeParams({ params: { site: "05454500" } }), { params: { site: "05454500" }, changes: ["unwrapped params nested inside params"] });
  assert.deepEqual(normalizeParams({ area: "[42,-6,39,-3]" }).params, { area: [42, -6, 39, -3] });
  assert.deepEqual(normalizeParams({ location: { longitude: 1, latitude: 2 } }).params, { location: '{"longitude":1,"latitude":2}' });
  // Text that merely looks like a list stays text.
  assert.deepEqual(normalizeParams({ q: "[not json" }).params, { q: "[not json" });
  // A bracketed value its param takes as text (CMA's timeRange) keeps its brackets.
  const range = "[20260926000000,20260926030000]";
  assert.deepEqual(normalizeParams({ timeRange: range }, (k) => k === "timeRange").params, { timeRange: range });
});

test("a response over the cap is refused while streaming", async () => {
  const body = new Response(new Uint8Array(2048));
  await assert.rejects(readCapped(body, "the test response", 1024), /the test response is over 0 MB/);
  const ok = await readCapped(new Response("hello"), "x", 1024);
  assert.equal(ok.toString(), "hello");
});
