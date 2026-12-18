// find_datasource's overview (variable '*'): a source listed under each kind of data it has, and
// shape narrowing it as it narrows a search. Found in the model evaluation of 2026-10-08: shape
// was ignored, and NHDPlus, whose flowlines are a network, showed only under station data.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startHarness, type Harness } from "../sweep/lib/harness.ts";

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h?.close();
});

const overview = async (args: Record<string, unknown>) => {
  const r = (await h.client.callTool({ name: "find_datasource", arguments: { variable: "*", region: "Iowa", ...args } })) as unknown as { content: { text: string }[]; structuredContent: { sources: { source: string; shapes: string[] }[] } };
  return { text: r.content[0].text, sources: r.structuredContent.sources };
};

/** The sources listed under one group's heading. */
const under = (text: string, heading: string): string[] => {
  const block = text.split(`${heading}:\n`)[1]?.split(/\n(?=\S)/)[0] ?? "";
  return block.split("\n").map((l) => l.trim().split(" — ")[0]).filter(Boolean);
};

test("a source with gauges and a network is listed under both", async () => {
  const { text } = await overview({});
  assert.ok(under(text, "Station and gauge data").includes("nhdplus"), text);
  assert.ok(under(text, "Boundaries and networks").includes("nhdplus"), text);
});

test("shape narrows the overview to that kind of data", async () => {
  const { text, sources } = await overview({ shape: "geometry" });
  assert.match(text, /^What covers Iowa with geometry data: /);
  assert.ok(sources.length > 0 && sources.every((s) => s.shapes.includes("geometry")), JSON.stringify(sources.map((s) => s.source)));
  assert.doesNotMatch(text, /Grids and models:/);
  assert.ok(sources.some((s) => s.source === "nldi"));
});
