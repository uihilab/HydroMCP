// The analysis functions added as files in src/hydromcp/functions/ (src/hydromcp/added.ts):
// each one's group is a listed group, each of its searches lists it among the first five
// results, and each of its cases gives its known result through invoke_analysis_function,
// the way a client calls it. A remote function's cases need the geo service, rebuilt with its op:
// they run when HYDRO_TEST_REMOTE=1. With no such file, there is nothing to run.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { ADDED_FUNCTIONS, FILE_OF } from "../src/hydromcp/added.ts";
import { GROUP_ORDER } from "../src/gateway/keywords.ts";
import { parseOutType, mismatch } from "../src/gateway/output-type.ts";
import { CONTAINERS, fieldsRead, functionBody } from "../src/gateway/hydrolang-reads.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "added-fn-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "added-functions-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  await client?.close();
  await ctx?.close();
  await rm(blobRoot, { recursive: true, force: true });
});

/** Where `got` differs from `want`, numbers within `tol`; null when it doesn't. */
function differ(want: unknown, got: unknown, tol: number, path = "result"): string | null {
  if (typeof want === "number" && typeof got === "number") {
    return Math.abs(want - got) <= tol || (Number.isNaN(want) && Number.isNaN(got)) ? null : `${path}: expected ${want}, got ${got}`;
  }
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
    for (const k of new Set([...Object.keys(want), ...Object.keys(got as object)])) {
      const d = differ((want as any)[k], (got as any)[k], tol, `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return JSON.stringify(want) === JSON.stringify(got) ? null : `${path}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`;
}

for (const fn of ADDED_FUNCTIONS) {
  const id = `hydromcp:${fn.name}`;
  const file = FILE_OF.get(fn.name) ?? `src/hydromcp/functions/ (${fn.name})`;

  test(`${id}: its output kind is one the gateway reads, its example gives that, and its fields are the ones its code reads`, async () => {
    let type;
    try {
      type = parseOutType(fn.output.kind);
    } catch (e) {
      assert.fail(`${file}: output.kind ${JSON.stringify(fn.output.kind)} is not a type the gateway reads (${(e as Error).message}). Write it as the template does: number, [time, value][] | stored series, { key: number, … }.`);
    }
    // A remote function reads its fields where its work is, and runs in the geo service.
    if (fn.remote) return;
    const session = await ctx.store.createSession();
    const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs: fn.example, session } });
    assert.ok(!r.isError, `${file}: its example fails: ${r.content?.[0]?.text}`);
    const got = r.structuredContent?.kind === "handle" ? { stored: true as const } : { stored: false as const, value: r.structuredContent?.value };
    const off = mismatch(type!, got);
    assert.equal(off, null, `${file}: its example gives what output.kind (${fn.output.kind}) does not allow: ${off}`);
    const read = fieldsRead("", functionBody(fn.run.toString()));
    for (const c of CONTAINERS) {
      if (c === "data") continue;
      const named = (fn.inputs.find((i) => i.name === c)?.fields ?? []).map((f) => f.name).sort();
      assert.deepEqual([...read[c]].sort(), named, `${file}: the fields run reads from ${c} (${[...read[c]].sort().join(", ") || "none"}) must be the ones its inputs list (${named.join(", ") || "none"}); read each as ${c}.<name>, not through another name, so this can see it.`);
    }
  });

  test(`${id}: its group is one of the listed groups`, () => {
    assert.ok(fn.group && GROUP_ORDER.includes(fn.group), `${file}: group must be one of: ${GROUP_ORDER.join("; ")}. It is ${JSON.stringify(fn.group)}.`);
  });

  test(`${id}: each of its searches lists it among the first five`, async () => {
    assert.ok(fn.searches?.length, `${file}: give it searches, the words a user would search for it with.`);
    for (const filter of fn.searches!) {
      const r: any = await client.callTool({ name: "list_analysis_functions", arguments: { filter } });
      const ids: string[] = (r.structuredContent?.functions ?? []).map((f: any) => f.id).slice(0, 5);
      assert.ok(ids.includes(id), `${file}: the search '${filter}' lists ${ids.join(", ") || "nothing"} first, not ${id}. Add the words of this search to its keywords, or change the search.`);
    }
  });

  test(`${id}: each of its cases gives its known result`, { skip: fn.remote && process.env.HYDRO_TEST_REMOTE !== "1" ? "it runs in the geo service: with the service running and rebuilt, set HYDRO_TEST_REMOTE=1 to run its cases" : false }, async () => {
    assert.ok(fn.cases?.length, `${file}: give it cases, calls with results worked out by hand or by another program.`);
    for (const [i, c] of fn.cases!.entries()) {
      const session = await ctx.store.createSession();
      const r: any = await client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs: c.inputs, session } });
      assert.ok(!r.isError, `${file}: case ${i + 1} fails: ${r.content?.[0]?.text}`);
      const sc = r.structuredContent;
      const got = sc.kind === "handle" ? await ctx.store.get(sc.descriptor.handle) : sc.value;
      const d = differ(c.returns, JSON.parse(JSON.stringify(got)), c.tolerance ?? 1e-9);
      assert.equal(d, null, `${file}: case ${i + 1}: ${d}`);
    }
  });
}
