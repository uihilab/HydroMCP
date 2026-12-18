// Scores the geo ops' descriptions on the items of the description rubric a script can score
//: the fields of the three tool definitions, the same facts in every view, the
// definitions' size, which ops a query asks for and whether search finds them, each param's
// type, need, meaning and example, physical params without units, closed sets left in prose,
// whether the example's params pass the server's checks, and params the op code reads that no
// descriptor names. The reader items are scored by reading the views and the code.
//
//   npm run geo-rubric                  the totals and the flags
//   npm run geo-rubric -- --json <file> also write every fact as JSON, for the readers

import { writeFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { validateParams } from "../src/lib/validate.ts";
import { searchOps } from "../src/geo/find.ts";
import { listedOps } from "../test/geo-ops.ts";
import { QUERIES } from "../test/geo-queries.ts";
import { HELD_OUT } from "../test/geo-queries-heldout.ts";
import { GDAL_HELD_OUT } from "../test/geo-queries-gdal.ts";

/** The recorded ceiling for the three geo tool definitions (G5), in bytes of tools/list JSON. */
export const SIZE_CEILING = 2_400;
/** Params whose names explain them (P2): no description needed. */
const SELF_EXPLAINED = new Set(["lat", "lon", "n", "by", "columns", "map"]);
/** Where each op's code is, for the scan of the params it reads (P1 flags). */
const OPS_DIR = new URL("../../../containers/geo-transform/src/ops/", import.meta.url);
function sourceOf(id: string): string {
  const [ns, op] = id.split(".");
  if (ns === "vector") return "vector.mjs";
  if (ns === "table") return "table.mjs";
  if (["info", "reproject", "clipToPolygon", "zonalStats"].includes(op)) return "raster.mjs";
  if (["extractPoint", "extractGrid", "aggregateGrid", "trim"].includes(op)) return "gridded.mjs";
  if (op === "render") return "picture.mjs";
  return "geoprocessor.mjs";
}

/** Param names a source file reads: params.x, params?.x, params[\"x\"], and names destructured from params. */
function namesRead(code: string): Set<string> {
  const names = new Set<string>();
  for (const m of code.matchAll(/params\??\.([A-Za-z_]\w*)/g)) names.add(m[1]);
  for (const m of code.matchAll(/params\??\.?\[\s*["']([A-Za-z_]\w*)["']\s*\]/g)) names.add(m[1]);
  for (const m of code.matchAll(/\{([^{}]*)\}\s*=\s*params\b/g)) {
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/[\s=:]/)[0];
      if (/^[A-Za-z_]\w*$/.test(name)) names.add(name);
    }
  }
  return names;
}

export interface OpFacts {
  id: string;
  /** G8 / L3: the queries whose `must` names this op, and whether search puts a right op in the top five. */
  queries: { query: string; set: string; found: boolean }[];
  /** P2: each param's gaps. */
  params: { name: string; type: string; gaps: string[] }[];
  /** P3 flags for a reader to decide. */
  flags: string[];
  /** E1: the example's params against the server's checks. */
  example: { present: boolean; problems: string[] };
  /** P1 flags: described params the op's source never names. */
  unread: string[];
}

export async function scoreGeo(): Promise<{ ops: OpFacts[]; global: Record<string, unknown> }> {
  const ops = await listedOps();
  const sets = [...QUERIES.map((q) => ({ ...q, set: "tuning" })), ...HELD_OUT.map((q) => ({ ...q, set: "held-out" })), ...GDAL_HELD_OUT.map((q) => ({ ...q, set: "gdal held-out" }))].filter((q) => !q.none);
  const facts: OpFacts[] = [];
  const read: Record<string, Set<string>> = {};
  for (const op of ops) {
    const file = sourceOf(op.id);
    const code = readFileSync(new URL(file, OPS_DIR), "utf8");
    read[file] ??= namesRead(code);
    const params = op.params.map((p: any) => {
      const gaps: string[] = [];
      if (!p.type) gaps.push("no type");
      if (!p.required && p.default === undefined) gaps.push("neither required nor a default");
      if (!p.description && !p.allowed?.length && !SELF_EXPLAINED.has(p.name)) gaps.push("no description or allowed list");
      const complex = /\[|\||object|\]/.test(String(p.type));
      if ((p.required || complex) && p.example === undefined) gaps.push("no example");
      return { name: p.name, type: String(p.type), gaps };
    });
    const flags: string[] = [];
    for (const p of op.params as any[]) {
      if ((p.type === "number" || p.type === "integer") && !p.units && !p.allowed) flags.push(`${p.name}: a number with no units`);
      if (p.type === "string" && !p.allowed?.length && /'[^']+'(,| or)\s*'[^']+'/.test(p.description ?? "")) flags.push(`${p.name}: values listed in prose, no allowed list`);
    }
    const ex = (op as any).example?.params;
    const problems = ex ? validateParams(op.params as any, ex, { what: op.id, describeCall: `describe_geo_op("${op.id}")`, strictTypes: true }) : [];
    const queries = sets.filter((q) => q.must.includes(op.id)).map((q) => {
      const found = searchOps(ops, q.query, 5);
      const top = [...found.keyword, ...found.group, ...found.other].slice(0, 5).map((h) => h.descriptor.id);
      return { query: q.query, set: q.set, found: q.must.some((m) => top.includes(m)) };
    });
    const unread = op.params.map((p: any) => p.name).filter((n: string) => !read[file].has(n) && !new RegExp(`\\b${n}\\b`).test(readFileSync(new URL(file, OPS_DIR), "utf8")));
    facts.push({ id: op.id, queries, params, flags, example: { present: !!ex, problems }, unread });
  }

  // The tool definitions, as a client lists them.
  const ctx = new ServerContext({ blobRoot: await mkdtemp(join(tmpdir(), "georubric-")) });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "geo-rubric", version: "0" });
  await Promise.all([client.connect(c), server.connect(s)]);
  const tools = (await client.listTools()).tools.filter((t) => /geo_op/.test(t.name));
  await client.close();
  await ctx.close();
  const undescribed = tools.flatMap((t) => Object.entries((t.inputSchema as any).properties ?? {}).filter(([, v]: any) => !v.description).map(([k]) => `${t.name}.${k}`));
  const bytes = Buffer.byteLength(JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }))), "utf8");
  const inline = ops.filter((o: any) => o.produces?.kind === "inline").map((o) => o.id);
  const runText = tools.find((t) => t.name === "run_geo_op")?.description ?? "";
  const inlineUnnamed = inline.filter((id) => !runText.includes(id));
  return {
    ops: facts,
    global: {
      G3_undescribedFields: undescribed,
      G4_inlineOps: inline,
      G4_inlineOpsNotNamedInRunGeoOp: inlineUnnamed,
      G5_bytes: bytes,
      G5_ceiling: SIZE_CEILING,
      G8_opsNoQueryAsksFor: facts.filter((f) => !f.queries.length).map((f) => f.id),
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { ops, global } = await scoreGeo();
  const json = process.argv.indexOf("--json");
  if (json > 0) writeFileSync(process.argv[json + 1], JSON.stringify({ global, ops }, null, 1));
  const params = ops.flatMap((o) => o.params);
  const count = (xs: unknown[], n: number) => `${n} of ${xs.length}`;
  console.log(`ops: ${ops.length}, params: ${params.length}`);
  console.log(`G3 tool input fields with no description: ${(global.G3_undescribedFields as string[]).join(", ") || "none"}`);
  console.log(`G4 inline ops: ${(global.G4_inlineOps as string[]).join(", ")}; not named in run_geo_op's text: ${(global.G4_inlineOpsNotNamedInRunGeoOp as string[]).join(", ") || "none"}`);
  console.log(`G5 the three definitions: ${global.G5_bytes} bytes (ceiling ${global.G5_ceiling})`);
  console.log(`G8 ops no query asks for: ${count(ops, (global.G8_opsNoQueryAsksFor as string[]).length)}: ${(global.G8_opsNoQueryAsksFor as string[]).join(", ")}`);
  const asked = ops.flatMap((o) => o.queries);
  console.log(`L3 queries naming an op where search puts a right op in the top five: ${count(asked, asked.filter((q) => q.found).length)}`);
  console.log(`P2 params with no gaps: ${count(params, params.filter((p) => !p.gaps.length).length)}`);
  for (const o of ops) for (const p of o.params) if (p.gaps.length) console.log(`    ${o.id}.${p.name}: ${p.gaps.join("; ")}`);
  console.log(`P3 flags (a reader decides): ${ops.reduce((n, o) => n + o.flags.length, 0)}`);
  for (const o of ops) for (const f of o.flags) console.log(`    ${o.id}.${f}`);
  console.log(`E1 ops with an example whose params pass the checks: ${count(ops, ops.filter((o) => o.example.present && !o.example.problems.length).length)}`);
  for (const o of ops) if (!o.example.present || o.example.problems.length) console.log(`    ${o.id}: ${o.example.present ? o.example.problems.join(" ") : "no example"}`);
  console.log(`P1 described params the op's source file never names: ${ops.reduce((n, o) => n + o.unread.length, 0)}`);
  for (const o of ops) if (o.unread.length) console.log(`    ${o.id}: ${o.unread.join(", ")}`);
}
