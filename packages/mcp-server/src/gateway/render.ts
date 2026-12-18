// The text describe_analysis_function replies with: what a caller needs to build the call.

import type { FnDescriptor, FnField } from "./types.ts";
import { recordedReturns } from "./recorded.ts";

function fieldLine(f: FnField): string {
  const facts = [
    f.type,
    f.default !== undefined ? `default ${f.default}` : f.requiredWhen ? `required ${f.requiredWhen}` : f.required === false ? "optional" : f.required ? "required" : undefined,
    f.units,
  ].filter(Boolean);
  return `      ${f.name}${facts.length ? ` (${facts.join(", ")})` : ""}${f.description ? `: ${f.description}` : ""}`;
}

/** What a caller should know before reading further, in front of the summary. */
export function flag(d: FnDescriptor): string {
  return d.caution === "broken" ? "[does not work] " : d.caution === "fault" ? "[known fault] " : "";
}

export function renderDescriptor(d: FnDescriptor): string {
  const lines = [d.id, `${flag(d)}${d.summary}`];
  if (!d.invokable) lines.push(`  not invokable${d.note ? `: ${d.note}` : ""}`);
  lines.push("  inputs:");
  for (const i of d.inputs) {
    // An input the function ignores is left out: naming it only invites a caller to fill it.
    if (!i.required && !i.fields?.length && (!i.description || /not used/i.test(i.description))) continue;
    // Whether a stored series may stand for the input is said in its description, where it is
    // true; a label on every data input claimed it for functions that misread one.
    lines.push(`    ${i.name} (${i.type}, ${i.required ? "required" : "optional"})${i.description ? `: ${i.description}` : ""}`);
    for (const f of i.fields ?? []) lines.push(fieldLine(f));
  }
  if (lines[lines.length - 1] === "  inputs:") lines[lines.length - 1] = "  inputs: none";
  const units = typeof d.output.units === "string" ? d.output.units : d.output.units ? Object.entries(d.output.units).map(([k, u]) => `${k} in ${u}`).join(", ") : undefined;
  lines.push(`  output: ${d.output.kind}${units ? `; units: ${units}` : ""}${d.output.description ? `. ${d.output.description}` : ""}`);
  if (d.limits) lines.push(`  limits: ${d.limits}`);
  if (d.replaced) lines.push("  computed by this server's own code, in place of HydroLang's function of this name");
  if (d.delisted) lines.push(`  not listed by list_analysis_functions: ${d.delisted}`);
  if (d.examples?.length) {
    const ours = d.examples[0].startsWith("inputs:");
    lines.push(ours ? "  example:" : "  example (HydroLang's JavaScript; the object passed is the `inputs`):", ...d.examples[0].split("\n").map((l) => `    ${l}`));
    // What that example returns, as recorded and asserted by a test.
    const returns = ours ? recordedReturns(d.id) : undefined;
    if (returns) lines.push(`    returns: ${returns}`);
  }
  return lines.join("\n");
}
