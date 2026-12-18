// Recorded checks (rubric item 18): what each listed function's example returns,
// as a client receives it through JSON, is recorded in src/gateway/recorded-examples.json and
// asserted here, so a change to any function's result shows as a failure naming it. A change
// that is meant is accepted with RECORD_EXAMPLES=1 npm test, and the diff of the recording is
// then the change to review. `describe_analysis_function` shows the recorded result after the
// example, so a caller sees what a call gives.
//
// A recording guards against change; it does not show a value is right. That is the reference
// tests' job.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../../src/context.ts";
import { createServer } from "../../src/server.ts";
import { HYDROLANG_NOTES } from "../../src/gateway/hydrolang-notes.ts";
import { OWN_FUNCTIONS } from "../../src/hydromcp/functions.ts";
import { RECORDED_PATH, type Recorded } from "../../src/gateway/recorded.ts";

const update = process.env.RECORD_EXAMPLES === "1";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "recorded-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "recorded-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

/** Where two results part, to 10 significant figures; null when they agree. */
function differ(want: unknown, got: unknown, path = "returns"): string | null {
  if (typeof want === "number" && typeof got === "number") {
    return Math.abs(want - got) <= 1e-10 * Math.max(1, Math.abs(want)) ? null : `${path}: recorded ${want}, now ${got}`;
  }
  if (Array.isArray(want) && Array.isArray(got)) {
    if (want.length !== got.length) return `${path}: recorded ${want.length} values, now ${got.length}`;
    for (let i = 0; i < want.length; i++) {
      const d = differ(want[i], got[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (want && got && typeof want === "object" && typeof got === "object") {
    for (const k of new Set([...Object.keys(want), ...Object.keys(got)])) {
      const d = differ((want as any)[k], (got as any)[k], `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return JSON.stringify(want) === JSON.stringify(got) ? null : `${path}: recorded ${JSON.stringify(want)}, now ${JSON.stringify(got)}`;
}

test("every listed function's example returns what is recorded for it", async () => {
  const listed: any = await client.callTool({ name: "list_analysis_functions", arguments: {} });
  const recorded: Record<string, Recorded> = JSON.parse(readFileSync(RECORDED_PATH, "utf8"));
  const now: Record<string, Recorded> = {};
  const wrong: string[] = [];
  for (const { id } of listed.structuredContent.functions as { id: string }[]) {
    const own = id.startsWith("hydromcp:");
    // A function the geo service runs has no service to run it here: test/noahmp.test.ts runs it
    // against a stand-in, and geo-specs/noahmp.ts against the model.
    if (own && OWN_FUNCTIONS.find((f) => `hydromcp:${f.name}` === id)?.remote) continue;
    const inputs = own ? OWN_FUNCTIONS.find((f) => `hydromcp:${f.name}` === id)?.example : HYDROLANG_NOTES[id.replace("hydrolang:analyze.", "")]?.example;
    const session = await ctx.store.createSession();
    const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs, session } });
    if (r.isError) {
      wrong.push(`${id}: its example fails: ${r.content[0].text}`);
      continue;
    }
    const sc = JSON.parse(JSON.stringify(r.structuredContent));
    const returns = sc.kind === "handle" ? await ctx.store.get(sc.descriptor.handle) : sc.value;
    now[id] = { inputs: inputs as Record<string, unknown>, returns: JSON.parse(JSON.stringify(returns)), ...(sc.kind === "handle" ? { stored: true } : {}), ...(sc.units !== undefined ? { units: sc.units } : {}) };
    const before = recorded[id];
    // A function added as a file declares cases with known results (test/added-functions.test.ts),
    // which take the place of a recording.
    const hasCases = !!OWN_FUNCTIONS.find((f) => `hydromcp:${f.name}` === id)?.cases?.length;
    if (!before) {
      if (!hasCases) wrong.push(`${id}: nothing is recorded for it (RECORD_EXAMPLES=1 npm test records it; a function in src/hydromcp/functions/ can give cases instead)`);
    }
    else if (JSON.stringify(before.inputs) !== JSON.stringify(now[id].inputs)) wrong.push(`${id}: its example changed since it was recorded`);
    else {
      const d = differ(before.returns, now[id].returns) ?? differ(before.units, now[id].units, "units") ?? (before.stored !== now[id].stored ? `stored: recorded ${!!before.stored}, now ${!!now[id].stored}` : null);
      if (d) wrong.push(`${id}: ${d}`);
    }
  }
  for (const id of Object.keys(recorded)) if (!now[id] && !wrong.some((w) => w.startsWith(id))) wrong.push(`${id}: recorded, and no longer listed`);
  if (update) {
    const sorted = Object.fromEntries(Object.keys(now).sort().map((k) => [k, now[k]]));
    writeFileSync(RECORDED_PATH, JSON.stringify(sorted, null, 1) + "\n");
    return;
  }
  assert.deepEqual(wrong, [], "RECORD_EXAMPLES=1 npm test records a change that is meant");
});
