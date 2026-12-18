// Scores the gateway's function descriptions on the items of the description rubric a script
// can score: whether each field the code reads is named, typed and said to be
// required or not, whether the output is described and typed in the vocabulary of
// output-type.ts, and whether there is an example of inputs that runs. The items that need a
// reader (is the listing line clear, are the units right, is every statement true) were judged
// once, by reading each function's code; what failed is recorded per function in
// src/gateway/hydrolang-notes.ts and counted here.
//
//   npm run gateway-rubric                 the totals, with our notes applied
//   npm run gateway-rubric -- --upstream   the totals for HydroLang's JSDoc alone
//   npm run gateway-rubric -- --all        one line per function
//   npm run gateway-rubric -- stats.quantile   one function in full

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { HYDROLANG_PATHS } from "@hydromcp/hydrolang-core";
import { buildHydrolangIndex, effectiveCode, parseMethods } from "../src/gateway/hydrolang-index.ts";
import { CONTAINERS, fieldsRead, type Container } from "../src/gateway/hydrolang-reads.ts";
import { HYDROLANG_NOTES } from "../src/gateway/hydrolang-notes.ts";
import { renderDescriptor } from "../src/gateway/render.ts";
import { parseOutType } from "../src/gateway/output-type.ts";
import type { FnDescriptor } from "../src/gateway/types.ts";

export interface FieldScore {
  container: Container;
  field: string;
  named: boolean;
  typed: boolean;
  /** Says whether it is required, or gives its default. */
  need: boolean;
}

export interface FnScore {
  id: string;
  fields: FieldScore[];
  output: boolean;
  /** The output's type is in the vocabulary of output-type.ts (test/gateway.test.ts holds the
   *  listed functions' examples to it). */
  outputTyped: boolean;
  /** The example is `inputs` to send, not HydroLang's JavaScript. */
  example: boolean;
}

const word = (name: string): RegExp => new RegExp("(?<![\\w$])" + name.replace(/[$]/g, "\\$") + "(?![\\w$])");

export function score(d: FnDescriptor, read: Record<Container, string[]>): FnScore {
  const fields: FieldScore[] = [];
  for (const container of CONTAINERS) {
    const input = d.inputs.find((i) => i.name === container);
    for (const field of read[container]) {
      const f = input?.fields?.find((x) => x.name === field);
      fields.push({
        container,
        field,
        named: !!f || word(field).test(input?.description ?? ""),
        typed: !!f?.type,
        need: !!f && (f.required !== undefined || f.default !== undefined),
      });
    }
  }
  return { id: d.id, fields, output: !!d.output.description, outputTyped: parses(d.output.kind), example: !!d.examples?.some((e) => e.startsWith("inputs:")) };
}

function parses(kind: string): boolean {
  try {
    parseOutType(kind);
    return true;
  } catch {
    return false;
  }
}

/** The fields each function's code reads, by function id. */
export async function fieldsReadByCode(): Promise<Map<string, Record<Container, string[]>>> {
  const read = new Map<string, Record<Container, string[]>>();
  for (const component of ["stats", "hydro"]) {
    const source = await readFile(fileURLToPath(new URL(`${component}.js`, HYDROLANG_PATHS.analyzeComponents)), "utf8");
    for (const m of parseMethods(source, component)) {
      const code = effectiveCode(m);
      read.set(`hydrolang:analyze.${component}.${m.name}`, fieldsRead(code.signature, code.body));
    }
  }
  return read;
}

export async function scoreAll(opts: { notes?: boolean } = {}): Promise<FnScore[]> {
  const { descriptors } = await buildHydrolangIndex(opts);
  const read = await fieldsReadByCode();
  return descriptors.filter((d) => d.invokable).map((d) => score(d, read.get(d.id)!));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const notes = !args.includes("--upstream");
  const one = args.find((a) => !a.startsWith("--"));
  const scores = await scoreAll({ notes });
  const fields = scores.flatMap((s) => s.fields);
  const count = (xs: unknown[], n: number): string => `${n} of ${xs.length}`;
  if (one) {
    const { descriptors } = await buildHydrolangIndex({ notes });
    const d = descriptors.find((x) => x.id.endsWith(one));
    console.log(d ? renderDescriptor(d) : `No function ends in '${one}'.`);
    console.log(JSON.stringify(HYDROLANG_NOTES[one]?.upstream ?? [], null, 2));
  } else {
    if (args.includes("--all")) {
      for (const s of scores) {
        const missing = s.fields.filter((f) => !f.named).map((f) => `${f.container}.${f.field}`);
        console.log(
          `${s.id.replace("hydrolang:analyze.", "").padEnd(42)} named ${s.fields.filter((f) => f.named).length}/${s.fields.length}` +
            ` typed ${s.fields.filter((f) => f.typed).length}/${s.fields.length} out ${s.output ? "y" : "-"} ex ${s.example ? "y" : "-"}` +
            (missing.length ? `  not named: ${missing.join(", ")}` : "")
        );
      }
      console.log();
    }
    console.log(notes ? "With our notes applied:" : "HydroLang's JSDoc alone:");
    console.log(`  functions: ${scores.length}`);
    console.log(`  fields the code reads, named in the description: ${count(fields, fields.filter((f) => f.named).length)}`);
    console.log(`    with a type: ${count(fields, fields.filter((f) => f.typed).length)}`);
    console.log(`    said to be required or given a default: ${count(fields, fields.filter((f) => f.need).length)}`);
    console.log(`  functions with every field named: ${count(scores, scores.filter((s) => s.fields.every((f) => f.named)).length)}`);
    console.log(`  functions with the output described: ${count(scores, scores.filter((s) => s.output).length)}`);
    console.log(`  functions with an example of inputs: ${count(scores, scores.filter((s) => s.example).length)}`);
    const { descriptors: indexed } = await buildHydrolangIndex({ notes });
    const listedIds = new Set(indexed.filter((d) => d.invokable && !d.delisted).map((d) => d.id));
    const listed = scores.filter((s) => listedIds.has(s.id));
    console.log(`  listed functions with the output typed: ${count(listed, listed.filter((s) => s.outputTyped).length)}`);
    console.log(`  listed functions with an example of inputs: ${count(listed, listed.filter((s) => s.example).length)}`);

    // What reading the code found wrong with HydroLang's own descriptions and code.
    const all = Object.values(HYDROLANG_NOTES);
    const tagged = (prefix: string): number => all.filter((n) => n.upstream?.some((u) => u === prefix || u.startsWith(`${prefix}:`))).length;
    const { descriptors } = await buildHydrolangIndex();
    const offered = descriptors.filter((d) => d.invokable);
    console.log(`\nWhat a caller reaches now (functions, of ${offered.length} callable, ${offered.filter((d) => !d.delisted).length} of them listed):`);
    console.log(`  computed by our own code in place of HydroLang's: ${offered.filter((d) => d.replaced).length}`);
    console.log(`  HydroLang's, with no usable result (flagged "does not work"): ${offered.filter((d) => d.caution === "broken").length}`);
    console.log(`  HydroLang's, wrong in a stated case (flagged "known fault"): ${offered.filter((d) => d.caution === "fault").length}`);
    console.log(`\nFound in HydroLang's own functions by reading and running each (of ${all.length}):`);
    console.log(`  description says something the code does not do (false): ${tagged("false")}`);
    console.log(`  code gives a wrong result in a stated case (fault): ${tagged("fault")}`);
    console.log(`  code gives no usable result (broken): ${tagged("broken")}`);
    console.log(`  no false statement, fault or broken: ${all.filter((n) => !n.upstream?.some((u) => /^(false|fault|broken)/.test(u))).length}`);
    console.log(`  delisted: ${all.filter((n) => n.delisted).length}`);
    // Every description was rewritten, so these were noted in passing and not tallied for
    // each function: read them as at least this many.
    console.log("  rubric items HydroLang's description was noted to fail (a lower bound):");
    for (const t of ["listing", "method", "filler", "fields", "units", "data", "output", "limits"]) console.log(`    ${t}: ${tagged(t)}`);
  }
}
