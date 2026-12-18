// GDAL's offered algorithms as op descriptors: what list_geo_ops and
// describe_geo_op show, built from GDAL's catalog of itself (catalog.json), the listing of which
// are offered (listing.mjs) and the hand-written overlay (overlay.mjs). No GDAL binding is loaded
// here, so the host's tests read the descriptors as the service serves them. The tables of what
// the service sets, hides and defaults are here too; ops.mjs runs the algorithms with them.

import { readFileSync } from "node:fs";
import { LISTING } from "./listing.mjs";
import { OVERLAY } from "./overlay.mjs";

const CATALOG = JSON.parse(readFileSync(new URL("./catalog.json", import.meta.url), "utf8"));

/** Arguments the service sets or that have no meaning for a stored handle. */
const HIDDEN = new Set([
  "input-format", "open-option", "output-format", "creation-option", "layer-creation-option", "output-open-option",
  "overwrite", "append", "update", "overwrite-layer", "upsert", "quiet", "skip-errors", "output-string",
  "output-layer", "input-layer", "active-layer", "like-layer", "method-layer", "zones-layer",
  "absolute-path", "num-threads", "group-transactions", "return-code", "location-field", "no-location-field",
  // A report is always JSON, which GDAL won't give with a CRS format; a result is one layer.
  "crs-format", "no-create-empty-layers",
]);
/** Hidden for one algorithm. Each input's layer is named for its file, so concat's other modes (a
 *  layer per name, a layer per input) would write several layers, which GeoJSON can't hold; it
 *  runs in mode single. rasterize's add updates an existing raster, and a run writes a new one. */
const HIDDEN_FOR = { "vector.concat": ["mode"], "vector.rasterize": ["add"] };
const hidden = (alg, name) => HIDDEN.has(name) || !!HIDDEN_FOR[alg.id]?.includes(name);
/** Choices GDAL lists and refuses: zonal-stats says "Invalid stat: median" (GDAL 3.13.3). */
const REFUSED_CHOICES = { "raster.zonal-stats": { stat: ["median"] } };
/** Arguments always given, per algorithm: the input's path would otherwise be written into the result. */
const FORCED = { "raster.footprint": ["--no-location-field"], "vector.concat": ["--mode=single"] };
/** Defaults of ours, given when the caller gives none. GDAL's grid interpolators tag 0 as no-data,
 *  so a real 0 (a dry gauge) would read as missing. */
const GRID_NODATA = { nodata: -9999 };
const DEFAULTS = {
  ...Object.fromEntries(["average", "average-distance", "average-distance-points", "count", "invdist", "invdistnn", "linear", "maximum", "minimum", "nearest", "range"].map((n) => [`vector.grid.${n}`, GRID_NODATA])),
  // A D8 stream network or watershed mask joins cells at their corners: joined only across edges
  // (GDAL's default) the network above USGS 05454000 comes out as 6,617 pieces instead of 29.
  "raster.polygonize": { "connect-diagonal-pixels": true },
};
/** Why each default of ours differs from GDAL's. */
const DEFAULT_WHY = {
  nodata: "GDAL's 0 would mark a real 0 as missing",
  "connect-diagonal-pixels": "GDAL's false splits a D8 stream network or mask, which joins cells at their corners, into thousands of pieces",
};
/** Defaults that depend on the call: proximity writes 65535, untagged, beyond max-distance. */
const DEFAULTS_IF = { "raster.proximity": (p) => (p["max-distance"] !== undefined && p.nodata === undefined ? { nodata: -9999 } : {}) };
/** The handle kinds a dataset param takes, where GDAL's catalog says more than GDAL reads. */
const KINDS = { "raster.zonal-stats": { weights: ["raster"] }, "raster.fill-nodata": { mask: ["raster"] } };
/** Required although GDAL's catalog says optional: GDAL refuses the call without them. */
const REQUIRED = { "vector.grid.invdistnn": ["radius"], "raster.viewshed": ["position"] };
/** Layers GDAL reads in their own CRS without reprojecting: reprojected here to the input's. */
const REPROJECT = { "raster.zonal-stats": ["zones"], "vector.layer-algebra": ["method"] };
/** Distances and boxes in the dataset's CRS units, which GDAL's descriptions don't say. */
const CRS_UNITS = new Set(["bbox", "extent", "radius", "radius1", "radius2", "distance", "tolerance", "max-length"]);
/** Arguments described here rather than by GDAL, because their value reaches the service differently. */
const OVERRIDE = {
  "raster.color-map": {
    "color-map": "The colour map as text, one 'value R G B [A]' entry per line (GDAL's colour-map file format), e.g. '100 0 0 255\\n200 255 0 0'; 'nv' as the value colours no-data.",
  },
  "vector.sql": { sql: "SQL statement(s); the layer is named input, e.g. 'SELECT * FROM input WHERE area > 5'" },
};
/** The file the service writes, by the kind of dataset. */
const OUT = {
  raster: { ext: ".tif", format: "GTiff", dtype: "image/tiff" },
  vector: { ext: ".geojson", format: "GeoJSON", dtype: "application/geo+json" },
  multidim_raster: { ext: ".nc", format: "netCDF", dtype: "application/x-netcdf" },
};
/** Our handles' kinds, by GDAL's dataset kinds: a NetCDF handle is a raster handle. */
const handleKind = (kinds) => [...new Set(kinds.map((k) => (k === "multidim_raster" ? "raster" : k)))];

const offered = () => CATALOG.algorithms.filter((a) => LISTING[a.id]?.list);

/** An algorithm's roles: the input it reads first, the other datasets it reads, the one it writes. */
function roles(alg) {
  const read = alg.args.filter((a) => a.dataset?.read && !a.dataset.written);
  const input = read.find((a) => a.name === "input") ?? read[0];
  const output = alg.args.find((a) => a.dataset?.written);
  const report = !output?.required && alg.args.some((a) => a.name === "output-string");
  return { input, others: read.filter((a) => a !== input), output: report ? null : output, report };
}

/** Whether an algorithm's input takes more than one dataset. */
// A list GDAL lets be empty ([0-]: info, export-schema, footprint, the grid interpolators) reads one
// dataset in practice: GDAL refuses a second (info) or leaves it out (the grids).
const manyInputs = (arg) => arg.type === "dataset_list" && (arg.minCount ?? 0) >= 1 && (arg.maxCount === undefined || arg.maxCount > 1);

/** A catalog argument as a descriptor param, in the host validator's types. */
function paramOf(alg, a) {
  const note = [];
  let type;
  if (a.dataset) {
    type = a.type === "dataset_list" ? "handle[]" : "handle";
    note.push(`a ${(KINDS[alg.id]?.[a.name] ?? handleKind(a.dataset.kinds)).join(" or ")} handle${type === "handle[]" ? " list" : ""}`);
  } else if (a.type === "boolean") type = "boolean";
  else if (a.type === "integer") type = "integer";
  else if (a.type === "real") type = "number";
  else if (a.type === "string") type = "string";
  else if (a.type === "string_list") type = "string[]";
  else if (a.type === "integer_list" || a.type === "real_list") {
    type = a.minCount && a.minCount === a.maxCount && a.minCount <= 6 ? `[${Array(a.minCount).fill("number").join(",")}]` : "number[]";
  } else type = a.type;
  // GDAL marks each member of a group it needs one of as required: one of them is.
  if (a.mutex) note.push(a.required ? `this or another of the '${a.mutex}' params is required, not more than one` : `not with the other '${a.mutex}' params`);
  if (a.category === "Advanced" || a.category === "Esoteric") note.push(a.category.toLowerCase());
  // GDAL's words point at files a run here never reads.
  const description = (OVERRIDE[alg.id]?.[a.name] ?? a.description).replace(/\s*\(or specify a @<filename>[^)]*\)/i, "");
  const ours = DEFAULTS[alg.id]?.[a.name];
  if (ours !== undefined) note.push(`the service's default; ${DEFAULT_WHY[a.name]}`);
  const dflt = ours ?? a.default;
  const numeric = /^(integer|real)(_list)?$/.test(a.type);
  if (numeric && typeof a.min === "number" && a.minIncluded === false) note.push(`more than ${a.min}`);
  if (numeric && typeof a.max === "number" && a.maxIncluded === false) note.push(`less than ${a.max}`);
  if (CRS_UNITS.has(a.name) && !/CRS units/i.test(description)) {
    note.push(`in the dataset's CRS units, degrees on lon/lat${a.name === "bbox" && alg.args.some((x) => x.name === "bbox-crs") ? ", unless bbox-crs says otherwise" : ""}`);
  }
  const choices = a.choices?.map(String).filter((c) => !REFUSED_CHOICES[alg.id]?.[a.name]?.includes(c));
  return {
    name: a.name, type, required: (!!a.required && !a.mutex) || !!REQUIRED[alg.id]?.includes(a.name),
    ...(dflt !== undefined && !(Array.isArray(dflt) && !dflt.length) ? { default: dflt } : {}),
    ...(choices ? { allowed: choices } : {}),
    // A range is a number's: GDAL gives some text lists a minimum too.
    ...(numeric && typeof a.min === "number" && a.minIncluded !== false ? { min: a.min } : {}),
    ...(numeric && typeof a.max === "number" && a.maxIncluded !== false ? { max: a.max } : {}),
    ...(a.dataset ? { kinds: KINDS[alg.id]?.[a.name] ?? handleKind(a.dataset.kinds) } : {}),
    ...(a.mutex ? { mutex: a.mutex } : {}),
    description: `${description.replace(/\.$/, "")}${note.length ? ` (${note.join("; ")})` : ""}.`,
  };
}

/** The descriptor list_geo_ops and describe_geo_op show for an algorithm. */
function descriptorFor(alg) {
  const extra = OVERLAY[alg.id];
  if (!extra) throw new Error(`gdal.${alg.id} is offered but has no entry in overlay.mjs`);
  const { input, others, output, report } = roles(alg);
  const params = alg.args.filter((a) => !hidden(alg, a.name) && a !== input && a !== output && !(report && a.dataset?.written)).map((a) => paramOf(alg, a));
  if (manyInputs(input)) {
    const named = alg.id === "raster.calc";
    params.unshift({
      name: "input", type: "handle[]", required: false, kinds: handleKind(input.dataset.kinds),
      description: named
        ? "Further input rasters, as handles. In calc the run's handle is A, and these are B, C, ... in order."
        : "Further inputs after the run's handle, as handles, in order.",
    });
  }
  const inKind = handleKind(input.dataset.kinds)[0];
  const outKind = output ? handleKind(output.dataset.kinds)[0] : "inline";
  const name = alg.id.split(".").slice(1).join(" ").replace(/-/g, " ");
  // GDAL's description, and from the overlay what a hydrology caller would use it for when the
  // description doesn't say.
  const summary = alg.description.replace(/\.$/, "") + (extra.use ? `, ${extra.use}` : "");
  return {
    id: `gdal.${alg.id}`,
    summary: `${summary} (GDAL's \`gdal ${alg.id.replace(/\./g, " ")}\`).`,
    returns: output ? `${outKind} handle` : "inline",
    consumes: { kind: inKind, description: `GDAL's '${input.name}': ${input.description.replace(/\.$/, "")}`, ...(extra.notFrom ? { notFrom: extra.notFrom } : {}) },
    produces: { kind: outKind, description: output ? `${output.description}, stored as ${OUT[output.dataset.kinds[0]]?.format ?? "a file"}` : "GDAL's report, as JSON where GDAL gives it" },
    params,
    // Where it is listed and what finds it, from the overlay: its place there is its rank.
    group: extra.group,
    // The name is a keyword when it is a phrase ("zonal stats"); a single word ("convert") is too
    // general to find an op by, and a search for the id finds it anyway.
    keywords: [...new Set([...(name.includes(" ") ? [name] : []), ...extra.keywords])],
    rank: 10_000 + Object.keys(OVERLAY).indexOf(alg.id),
    notes: `${extra.pitfalls ? `${extra.pitfalls} ` : ""}GDAL's documentation: ${alg.url}.${others.length ? ` ${others.map((o) => `'${o.name}'`).join(", ")} ${others.length > 1 ? "are params" : "is a param"} whose value is a handle.` : ""}`,
    ...(extra.example ? { example: extra.example } : exampleOf(params, inKind)),
    source: "gdal",
  };
}

/** A call with every required param: a handle for a dataset, the first of a closed set, the
 *  default. None when a required value can't be known from the catalog (a calc expression). */
function exampleOf(params, inKind) {
  const example = {};
  for (const p of params.filter((x) => x.required)) {
    const one = p.type.startsWith("handle") ? `<a ${p.kinds.join(" or ")} handle>` : (p.allowed?.includes("mean") ? "mean" : p.allowed?.[0]) ?? p.default;
    if (one === undefined) return {};
    example[p.name] = p.type.endsWith("[]") && !Array.isArray(one) ? [one] : one;
  }
  return { example: { params: example, input: `a ${inKind} handle` } };
}

const DESCRIPTORS = Object.fromEntries(offered().map((a) => [`gdal.${a.id}`, descriptorFor(a)]));

/** The descriptors of GDAL's offered algorithms, by op id. */
export const GDAL_META = DESCRIPTORS;

/** A delisted op's keywords go to the op that replaces it, so a search finds the replacement by
 *  them. */
export function withReplacements(ops) {
  return ops.map((o) => {
    const gone = ops.filter((d) => d.delisted?.by === o.id);
    if (!gone.length) return o;
    return { ...o, keywords: [...new Set([...(o.keywords ?? []), ...gone.flatMap((d) => d.keywords ?? [])])] };
  });
}

export { offered, roles, hidden, FORCED, DEFAULTS, DEFAULTS_IF, REPROJECT, OUT };
