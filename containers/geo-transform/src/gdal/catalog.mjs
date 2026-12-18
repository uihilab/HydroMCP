// GDAL's catalog of its command-line algorithms, read from the image's own GDAL:
// `gdal --json-usage` describes every algorithm, with each argument's type, need, default,
// choices, range, mutual exclusions and, for a dataset, whether it is read or written and what
// kind it is. This flattens it to one entry per algorithm; scripts/gdal-catalog.mjs writes the
// result to catalog.json, which is committed so a GDAL upgrade shows up as a diff.

import { execFileSync } from "node:child_process";

/** GDAL writes Infinity and NaN bare, which JSON does not allow. */
export function parseUsage(text) {
  return JSON.parse(text.replace(/:(-?Infinity|NaN)([,}\]\s])/g, ':"$1"$2'));
}

/** One argument, keeping what describing and checking a call need. */
function arg(a) {
  const out = { name: a.name, type: a.type, description: a.description ?? "" };
  if (a.required) out.required = true;
  if (a.category && a.category !== "Base") out.category = a.category;
  if (a.default !== undefined) out.default = a.default;
  if (a.choices) out.choices = a.choices;
  if (a.min_value !== undefined) out.min = a.min_value, out.minIncluded = a.min_value_is_included !== false;
  if (a.max_value !== undefined) out.max = a.max_value, out.maxIncluded = a.max_value_is_included !== false;
  if (/_list$/.test(a.type) && a.min_count !== undefined) {
    out.minCount = a.min_count;
    if (a.max_count < 2147483647) out.maxCount = a.max_count;
  }
  // How a list goes on the command line: one comma-separated value, the flag repeated, or either.
  if (/_list$/.test(a.type)) {
    if (a.packed_values_allowed === false) out.packed = false;
    if (a.repeated_arg_allowed === false) out.repeated = false;
  }
  if (a.metavar) out.metavar = a.metavar;
  if (a.mutual_exclusion_group) out.mutex = a.mutual_exclusion_group;
  if (a.mutual_dependency_group) out.together = a.mutual_dependency_group;
  if (a.depends_on) out.dependsOn = a.depends_on;
  if (/dataset/.test(a.type)) {
    out.dataset = { kinds: a.dataset_type ?? [], read: !!a.input_flags?.length, written: !!a.output_flags?.length };
  }
  return out;
}

/** Every algorithm with no sub-algorithms, as { id, description, url, streamed, args }. */
export function flatten(root) {
  const algs = [];
  const walk = (n) => {
    if (n.sub_algorithms?.length) return n.sub_algorithms.forEach(walk);
    if (!n.full_path) return;
    const args = [...(n.input_arguments ?? []), ...(n.input_output_arguments ?? []), ...(n.output_arguments ?? [])].map(arg);
    algs.push({
      id: n.full_path.slice(1).join("."),
      description: n.description ?? "",
      url: n.url ?? "",
      ...(n.supports_streamed_output ? { streamed: true } : {}),
      args,
    });
  };
  walk(root);
  return algs.sort((a, b) => a.id.localeCompare(b.id));
}

export function buildCatalog() {
  const version = execFileSync("gdal", ["--version"], { encoding: "utf8" }).trim();
  const usage = execFileSync("gdal", ["--json-usage"], { encoding: "utf8", maxBuffer: 64 << 20 });
  return { gdal: version, algorithms: flatten(parseUsage(usage)) };
}

