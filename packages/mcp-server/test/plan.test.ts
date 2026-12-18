// Dry runs (lib/plan.ts): plan mode reaches the adapters without being passed to them, the
// container's chunk budget reads as a cost, and dry_run is refused where there's nothing to
// estimate. The live estimates (container, CDS) are the sweep's to check.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { asPlan, describeChunkPlan, isPlan } from "../src/lib/plan.ts";
import { startHarness, type Harness } from "../sweep/lib/harness.ts";

test("plan mode reaches nested async calls, and only inside asPlan", async () => {
  assert.equal(isPlan(), false);
  const inner = async () => {
    await new Promise((r) => setTimeout(r, 1));
    return isPlan();
  };
  assert.equal(await asPlan(inner), true);
  assert.equal(isPlan(), false);
});

test("a read with no chunk cap, one that may run as a job, says it runs and how much it reads", () => {
  const text = describeChunkPlan({ chunks: 610, maxChunks: null, decodedBytes: 5.7e9, maxDecodedBytes: null, over: false, steps: 87600, points: 1, variables: 1 });
  assert.match(text, /^Runs: 87600 time step\(s\), 1 point\(s\), 1 variable\(s\); it would read 610 chunk\(s\), decoding about 5\.7 GB\. It has no chunk cap: a read longer than the call's wait goes on as a job/);
});

test("a chunk budget in words: fits, or too large with how much fits", () => {
  const fits = describeChunkPlan({ chunks: 6, maxChunks: 64, decodedBytes: 56e6, maxDecodedBytes: 4.3e9, over: false, steps: 721, points: 1, variables: 1 });
  assert.match(fits, /^Fits: 721 time step\(s\), 1 point\(s\), 1 variable\(s\); it would read 6 chunk\(s\) \(cap 64 per call\)/);
  const over = describeChunkPlan({ chunks: 183, maxChunks: 64, decodedBytes: 1.7e9, maxDecodedBytes: 4.3e9, over: true, steps: 26281, points: 1, variables: 1 });
  assert.match(over, /^Too large: .*would be refused\. About 8272 time steps fit in one call/);
});

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

test("dry_run on a datatype fetched directly is refused, before anything is sent", async () => {
  const r = (await h.client.callTool({
    name: "retrieve_data",
    arguments: { source: "usgs", datatype: "daily", params: { monitoring_location_id: "USGS-05454500", time: "2024-01-01/2024-01-31" }, dry_run: true },
  })) as { content: { text: string }[]; isError?: boolean };
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /No dry-run estimate for usgs daily: dry_run covers queued or large-read datatypes only/);
});

test("describe says which datatypes take dry_run", async () => {
  const text = async (source: string, datatype: string) =>
    ((await h.client.callTool({ name: "describe_datasource", arguments: { source, datatype } })) as { content: { text: string }[] }).content[0].text;
  assert.match(await text("ecmwf", "era5"), /a queued job \(minutes\): retrieve_data\(\.\.\., dry_run=true\)/);
  assert.match(await text("aorc", "point-data"), /can be a large read: retrieve_data\(\.\.\., dry_run=true\)/);
  assert.doesNotMatch(await text("usgs", "daily"), /dry_run/);
});
