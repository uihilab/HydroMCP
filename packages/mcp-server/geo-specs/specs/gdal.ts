// GDAL's own algorithms (gdal.<group>.<name>), one spec per offered algorithm,
// generated from GDAL's catalog of itself (containers/geo-transform/src/gdal/catalog.json), the
// listing of which are offered and the overlay's example calls. The catalog states the params:
// every argument but the ones the service sets (written out here, not taken from the service's
// code) and the datasets, which are handles. The standard cases follow from them; each spec's
// own cases hold a known answer, or a pitfall the overlay states, as it was seen.
//
// Fixtures: the valley DEMs (geo-specs/data), its 0/1 mask of the cells at 140 m and above, the
// mask polygonized (polygons with a DN field, UTM), gauge-like points in UTM with precip, lon and
// lat fields, and the storm NetCDF (containers/geo-transform/test/data).

import { readFileSync } from "node:fs";
import type { GeoCase, GeoInput, GeoOpSpec, GeoParamSpec, Output, ParamType } from "../lib/spec.ts";

const SERVICE = new URL("../../../../containers/geo-transform/src/", import.meta.url);
const { algorithms } = JSON.parse(readFileSync(new URL("gdal/catalog.json", SERVICE), "utf8")) as { algorithms: any[] };
const { LISTING } = (await import(new URL("gdal/listing.mjs", SERVICE).href)) as { LISTING: Record<string, { list: boolean }> };
const { OVERLAY } = (await import(new URL("gdal/overlay.mjs", SERVICE).href)) as { OVERLAY: Record<string, { example: { params: Record<string, unknown> } }> };

/** What the service sets itself or that has no meaning for a stored handle: never a param. */
const SERVICE_SETS = new Set([
  "input-format", "open-option", "output-format", "creation-option", "layer-creation-option", "output-open-option",
  "overwrite", "append", "update", "overwrite-layer", "upsert", "quiet", "skip-errors", "output-string",
  "output-layer", "input-layer", "active-layer", "like-layer", "method-layer", "zones-layer",
  "absolute-path", "num-threads", "group-transactions", "return-code", "location-field", "no-location-field",
  "crs-format", "no-create-empty-layers",
]);
/** And for one algorithm: concat runs in mode single, a rasterize writes a new raster. */
const SERVICE_SETS_FOR: Record<string, string[]> = { "vector.concat": ["mode"], "vector.rasterize": ["add"] };
/** Required although GDAL's catalog says optional: GDAL refuses a call without them. */
const REQUIRED: Record<string, string[]> = { "vector.grid.invdistnn": ["radius"], "raster.viewshed": ["position"] };
/** The service's defaults: GDAL's grids tag 0 as no-data, which hides a real 0. */
const GRIDS = ["average", "average-distance", "average-distance-points", "count", "invdist", "invdistnn", "linear", "maximum", "minimum", "nearest", "range"];
const SERVICE_DEFAULTS: Record<string, Record<string, unknown>> = {
  ...Object.fromEntries(GRIDS.map((g) => [`vector.grid.${g}`, { nodata: -9999 }])),
  // A D8 stream network joins cells at their corners.
  "raster.polygonize": { "connect-diagonal-pixels": true },
};
/** Choices GDAL lists and refuses, left out of the descriptor. */
const REFUSED: Record<string, Record<string, string[]>> = { "raster.zonal-stats": { stat: ["median"] } };

/** Allowed values not run alone, and why: each needs another param, or is beyond the suite's reader. */
const NOT_ALONE: Record<string, Record<string, { values: string[] | "all"; why: string }>> = {
  "raster.mosaic": { "pixel-function": { values: "all", why: "most pixel functions take pixel-function-arg values the catalog doesn't give" } },
  "raster.zonal-stats": { stat: { values: ["weighted_mean", "weighted_stdev", "weighted_sum", "weighted_variance", "weights"], why: "they need a weights raster" } },
  "raster.viewshed": { mode: { values: ["cumulative"], why: "cumulative mode takes observer spacing, not a position" } },
  "raster.calc": { dialect: { values: ["builtin"], why: "builtin takes a function name, not the example's expression" } },
  "raster.reclassify": { "output-data-type": { values: ["UInt8", "Int8", "UInt16", "UInt32", "Float16"], why: "they can't hold the -9999 no-data value the example keeps, and GDAL refuses them" } },
};
/** Output types the suite's GeoTIFF reader can't decode: complex and 64-bit integer cells. */
const DATA_TYPES = ["CFloat32", "CFloat64", "CInt16", "CInt32", "Int64", "UInt64"];
/** Booleans that don't run alone, and why. */
const FLAG_NOT_ALONE: Record<string, Record<string, string>> = {
  "raster.mosaic": { "target-aligned-pixels": "it needs a resolution" },
  "raster.stack": { "target-aligned-pixels": "it needs a resolution" },
  "raster.reproject": { "target-aligned-pixels": "it needs a resolution" },
  "raster.select": { exclude: "it excludes the fixture's only band" },
  "vector.rasterize": { "3d": "it needs 3D geometries" },
};

// ── fixtures ──
const W = 21, X0 = 620000, Y0 = 4615000, CELL = 30;
const valley = (x: number, y: number) => 100 + 3 * Math.abs(x - 10) + (20 - y);
const VALLEY: GeoInput = "valley-utm.tif";
const MASK: GeoInput = { op: "raster.mask", params: { min: 140, binary: true }, input: VALLEY };
const POLYS: GeoInput = { op: "gdal.raster.polygonize", input: MASK };
const POINTS: GeoInput = {
  vector: {
    type: "FeatureCollection",
    crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::26915" } },
    features: [45, 225, 405, 585].flatMap((dx, i) => [45, 225, 405, 585].map((dy, j) => ({
      type: "Feature",
      properties: { precip: 10 + i + 2 * j, lon: -91.5577 + dx / 83000, lat: 41.6777 - dy / 111000 },
      geometry: { type: "Point", coordinates: [X0 + dx, Y0 - dy] },
    }))),
  },
};
const STORM: GeoInput = { grid: "storm.nc" };
/** The cells of the mask: the valley at 140 m and above. */
const HIGH = (() => { const v: number[] = []; for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) if (valley(x, y) >= 140) v.push(valley(x, y)); return v; })();

/** The fixture each handle-valued param gets, by name. */
const HANDLE_FOR: Record<string, GeoInput> = { zones: POLYS, like: POLYS, method: POLYS, mask: MASK, reference: VALLEY, weights: VALLEY, "position-dataset": POINTS };
/** The fixture for a dataset param: its own, or the valley or the polygons where that kind isn't taken. */
const handleFixture = (name: string, kinds: string[]): GeoInput => {
  const f = HANDLE_FOR[name];
  const isVector = f === POLYS || f === POINTS;
  if (f && kinds.includes(isVector ? "vector" : "raster")) return f;
  return kinds.includes("raster") ? VALLEY : POLYS;
};

/** The input of each algorithm's baseline, where it isn't the valley DEM. */
function inputFor(id: string): GeoInput {
  if (id.startsWith("mdim.")) return STORM;
  if (/^vector\.(grid\.|convex-hull|concave-hull|make-point)/.test(id)) return POINTS;
  if (id.startsWith("vector.")) return POLYS;
  if (/^raster\.(polygonize|sieve|proximity)$/.test(id)) return MASK;
  if (id === "raster.fill-nodata") return "valley-nodata-utm.tif";
  // The example's mapping keeps no-data, which needs a raster that has a no-data value.
  if (id === "raster.reclassify") return { op: "gdal.raster.slope", input: "valley-nodata-utm.tif" };
  return VALLEY;
}

/** Example values the overlay gives for a real task, changed to fit the fixtures. */
const FIT: Record<string, Record<string, unknown>> = {
  "mdim.convert": { array: ["precip"], subset: ["time(1,2)"] },
  "mdim.mosaic": { input: [{ handle: STORM }] },
  "raster.pixel-info": { position: [-91.554, 41.675] },
  "raster.viewshed": { position: [X0 + 315, Y0 - 300] },
  "raster.zonal-stats": { "include-field": ["DN"] },
};

const typeOf = (a: any): ParamType => (a.dataset ? (a.type === "dataset_list" ? "array" : "string") : a.type === "boolean" ? "boolean" : a.type === "integer" ? "integer" : a.type === "real" ? "number" : /_list$/.test(a.type) ? "array" : "string");
const wrongFor = (t: ParamType, allowed?: string[]): unknown => (allowed ? (t === "array" ? ["not-a-choice"] : "not-a-choice") : t === "boolean" ? "yes" : t === "integer" ? 1.5 : t === "number" ? "ten" : t === "array" ? "a" : undefined);

/** A placeholder "<...>" in the overlay's example becomes the fixture for that param. */
function fill(name: string, v: unknown, id: string): unknown {
  const ph = (x: unknown) => typeof x === "string" && /^<.*>$/.test(x);
  if (Array.isArray(v) && v.some(ph)) return v.map(() => ({ handle: name === "input" ? inputFor(id) : HANDLE_FOR[name] }));
  return ph(v) ? { handle: HANDLE_FOR[name] } : v;
}

/** The choices a spec runs one at a time: GDAL's, without the ones it refuses and the ones that don't run alone. */
function allowedFor(id: string, a: any): string[] {
  const skip = NOT_ALONE[id]?.[a.name];
  return a.choices.map(String).filter((c: string) =>
    !REFUSED[id]?.[a.name]?.includes(c) && !(skip && (skip.values === "all" || skip.values.includes(c))) && !(a.name === "output-data-type" && DATA_TYPES.includes(c)));
}

function specFor(alg: any): GeoOpSpec {
  const id = `gdal.${alg.id}`;
  const read = alg.args.filter((a: any) => a.dataset?.read && !a.dataset.written);
  const input = read.find((a: any) => a.name === "input") ?? read[0];
  const output = alg.args.find((a: any) => a.dataset?.written);
  const report = !output?.required && alg.args.some((a: any) => a.name === "output-string");
  // Several inputs where GDAL takes at least one and more than one; a list it lets be empty reads one.
  const many = input.type === "dataset_list" && (input.minCount ?? 0) >= 1 && (input.maxCount === undefined || input.maxCount > 1);
  const kinds = input.dataset.kinds.map((k: string) => (k === "multidim_raster" ? "raster" : k));
  const base: Record<string, unknown> = {};
  for (const [k, v] of Object.entries({ ...OVERLAY[alg.id].example.params, ...(FIT[alg.id] ?? {}) })) base[k] = fill(k, v, alg.id);
  const params: GeoParamSpec[] = [];
  if (many) params.push({ name: "input", type: "array", example: [{ handle: inputFor(alg.id) }], noOptionalCase: true });
  for (const a of alg.args) {
    if (SERVICE_SETS.has(a.name) || SERVICE_SETS_FOR[alg.id]?.includes(a.name) || a === input || a === output || (report && a.dataset?.written)) continue;
    const type = typeOf(a);
    const dflt = SERVICE_DEFAULTS[alg.id]?.[a.name] ?? a.default;
    const handle = a.dataset ? handleFixture(a.name, a.dataset.kinds) : undefined;
    const example = base[a.name] ?? (handle ? (type === "array" ? [{ handle }] : { handle }) : type === "boolean" ? true : undefined);
    params.push({
      name: a.name, type, required: (!!a.required && !a.mutex) || !!REQUIRED[alg.id]?.includes(a.name),
      ...(dflt !== undefined && !(Array.isArray(dflt) && !dflt.length) ? { default: dflt } : {}),
      // A list of choices (zonal-stats' stat) is checked one choice at a time.
      ...(a.choices && !a.dataset ? { allowed: allowedFor(alg.id, a) } : {}),
      example,
      // Booleans and choices run alone; anything else needs a value only a task gives.
      ...(example === undefined || a.mutex || FLAG_NOT_ALONE[alg.id]?.[a.name] ? { noOptionalCase: true } : {}),
      ...(wrongFor(type, a.choices) !== undefined && !a.dataset ? { wrongValue: wrongFor(type, a.choices) } : {}),
      // A misspelling goes with a value: one with none would be dropped from the call.
      ...(example !== undefined || base[a.name] !== undefined ? { misspelling: a.name.includes("-") ? a.name.replace(/-/g, "_") : `${a.name}s` } : {}),
    });
  }
  return {
    id, kind: kinds[0],
    source: `GDAL ${alg.url}; run by containers/geo-transform/src/gdal/ops.mjs`,
    consumes: input.description,
    produces: output && !report ? output.description : "GDAL's report, inline",
    params,
    baseline: { input: inputFor(alg.id), params: base, check: CHECKS[id] },
    cases: CASES[id],
  };
}

// ── known answers ──
const at = (o: Output, x: number, y: number) => Number(o.raster!.values[y * o.raster!.width + x]);
const all = (o: Output) => Array.from(o.raster!.values as ArrayLike<number>, Number);
const near = (got: number, want: number, tol: number, what: string) => (Math.abs(got - want) <= tol ? null : `${what}: ${got}, expected ${want}`);
const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;

const CHECKS: Record<string, (o: Output) => string | null> = {
  // The valley's west wall: atan(sqrt((3/30)^2 + (1/30)^2)).
  "gdal.raster.slope": (o) => near(at(o, 3, 5), 6.0173, 1e-3, "slope at (3, 5)"),
  // Down the wall to the east and down the valley to the south: atan2(3, 1) east of south.
  "gdal.raster.aspect": (o) => near(at(o, 3, 5), 108.435, 1e-2, "aspect at (3, 5)"),
  "gdal.raster.zonal-stats": (o) => {
    const high = o.geojson?.features?.find((f: any) => f.properties.DN === 1)?.properties;
    return high ? near(high.mean, mean(HIGH), 1e-6, "mean of the DN = 1 zone") : `no DN = 1 zone: ${JSON.stringify(o.geojson?.features?.map((f: any) => f.properties))}`;
  },
  "gdal.raster.fill-nodata": (o) => (all(o).some((v) => v === o.raster!.nodata) ? "no-data cells are left" : null),
  "gdal.raster.calc": (o) => near(at(o, 3, 5), valley(3, 5) * 0.3048, 1e-4, "A * 0.3048 at (3, 5)"),
  "gdal.raster.polygonize": (o) => {
    const one = (o.geojson?.features ?? []).filter((f: any) => f.properties.DN === 1);
    return one.length === 2 ? null : `${one.length} DN = 1 polygons, expected the valley's two top corners`;
  },
  "gdal.raster.proximity": (o) => (at(o, 0, 0) === 0 && at(o, 10, 20) > 0 ? null : `proximity is ${at(o, 0, 0)} on the mask and ${at(o, 10, 20)} at the outlet`),
  "gdal.raster.contour": (o) => {
    const f = o.geojson?.features ?? [];
    return f.length && f.every((x: any) => typeof x.properties.elev === "number" && x.properties.elev % 10 === 0) ? null : "lines without an elevation on the 10 m interval";
  },
  "gdal.vector.buffer": (o) => {
    const n = o.geojson?.features?.length ?? 0;
    return n ? null : "no buffered features";
  },
  "gdal.raster.info": (o) => (Array.isArray(o.inline?.size) && o.inline.size[0] === W ? null : `size ${JSON.stringify(o.inline?.size)}`),
  // The mask's DN = 1 polygons are its 30 m cells at 140 m and above. On the ellipsoid an area is
  // 0.04% larger than on the UTM grid here, 120 km off the central meridian.
  "gdal.vector.sql": (o) => {
    const rows = (o.geojson?.features ?? []).map((f: any) => f.properties).filter((p: any) => p.DN === 1);
    const km2 = rows.reduce((a: number, p: any) => a + p.area_km2, 0);
    return near(km2, (HIGH.length * CELL * CELL) / 1e6, 0.002 * (HIGH.length * CELL * CELL) / 1e6, "area of the DN = 1 polygons (km²)")
      ?? (/No feature has a geometry; the rows: .*"area_km2"/.test(o.text) ? null : `the reply doesn't give the rows: ${o.text.slice(0, 200)}`);
  },
};

/** The outline of the mask's cells, in metres: each side of a high cell that doesn't touch another. */
const HIGH_PERIMETER = (() => {
  const high = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < W && valley(x, y) >= 140;
  let sides = 0;
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) if (high(x, y)) sides += [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dy]) => !high(x + dx, y + dy)).length;
  return sides * CELL;
})();

/** The overlay's pitfalls, as seen (containers/geo-transform/src/gdal/overlay.mjs). */
const CASES: Record<string, GeoCase[]> = {
  "gdal.vector.clip": [{
    id: "a-length-field-stays-whole",
    desc: "a cut line keeps its lengthkm as it was: 600 m of line, 300 m kept, the field unchanged",
    input: { vector: { type: "FeatureCollection", crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::26915" } }, features: [
      { type: "Feature", properties: { lengthkm: 0.6 }, geometry: { type: "LineString", coordinates: [[X0, Y0 - 300], [X0 + 600, Y0 - 300]] } },
    ] } },
    params: { like: { handle: { vector: { type: "FeatureCollection", crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::26915" } }, features: [
      { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[[X0, Y0], [X0 + 300, Y0], [X0 + 300, Y0 - 600], [X0, Y0 - 600], [X0, Y0]]] } },
    ] } } } },
    expect: "ok",
    check: (o) => {
      const f = o.geojson?.features?.[0];
      if (!f) return "nothing kept";
      const [[x0], [x1]] = f.geometry.coordinates;
      return near(Math.abs(x1 - x0), 300, 1e-6, "length kept (m)") ?? (f.properties.lengthkm === 0.6 ? null : `lengthkm ${f.properties.lengthkm}`);
    },
  }],
  "gdal.vector.sql": [{
    id: "length-on-the-ground",
    desc: "ST_Length(geometry, 1) gives the outline of the mask's cells in metres, summed into one row in the reply",
    params: { sql: ["SELECT SUM(ST_Length(ST_ExteriorRing(geometry), 1)) AS m FROM input WHERE DN = 1"], dialect: "SQLITE" },
    expect: "ok",
    check: (o) => {
      const m = o.geojson?.features?.[0]?.properties?.m;
      return typeof m !== "number" ? `no length: ${o.text.slice(0, 200)}` : near(m, HIGH_PERIMETER, 0.002 * HIGH_PERIMETER, "outline of the DN = 1 polygons (m)");
    },
  }],
  "gdal.raster.slope": [{
    // The lon/lat valley's cells are 24.9 m by 33.4 m on the ground: atan(sqrt((3/24.9)^2 + (1/33.4)^2)).
    id: "lonlat-dem",
    desc: "on the lon/lat valley the slope is the ground's, 7.08 degrees: degrees are converted to metres",
    input: "valley-wgs84.tif", params: {}, expect: "ok",
    check: (o) => near(at(o, 3, 5), 7.075, 0.02, "slope on the lon/lat valley"),
  }, {
    // The unit GDAL's unit param chooses is the result's, said in the reply and stored with it.
    id: "units-as-chosen",
    desc: "in percent, the result says it is in %",
    input: "valley-utm.tif", params: { unit: "percent" }, expect: "ok",
    check: (o) => (o.text.includes(" (%)") && o.text.includes("units: %") ? null : `no % in the reply: ${o.text.slice(0, 300)}`),
  }],
  "gdal.raster.calc": [
    {
      id: "pitfall:no-data-computed", desc: "without propagate-nodata a -9999 cell is computed like a value",
      input: "valley-nodata-utm.tif", params: { calc: ["A * 2"] }, expect: "ok",
      check: (o) => (all(o).includes(-19998) ? null : "no -19998 cell: the no-data cells weren't computed"),
    },
    {
      id: "propagate-nodata", desc: "with propagate-nodata the -9999 cells stay no-data",
      input: "valley-nodata-utm.tif", params: { calc: ["A * 2"], "propagate-nodata": true }, expect: "ok",
      check: (o) => (all(o).includes(-19998) ? "a no-data cell was computed" : null),
    },
  ],
  "gdal.raster.clip": [{
    id: "pitfall:untagged-zero", desc: "on a DEM without a no-data value the cells outside the polygon are 0, untagged",
    params: { like: { handle: POLYS }, "like-where": "DN = 1" }, expect: "ok",
    check: (o) => (o.raster!.nodata == null && all(o).includes(0) ? null : `nodata ${o.raster!.nodata}; zeros: ${all(o).filter((v) => v === 0).length}`),
  }],
  "gdal.raster.polygonize": [{
    id: "pitfall:continuous-raster", desc: "a continuous DEM gives a polygon per cell",
    input: VALLEY, params: {}, expect: "ok",
    check: (o) => (o.geojson?.features?.length === W * W ? null : `${o.geojson?.features?.length} polygons`),
  }],
  "gdal.raster.contour": [{
    id: "pitfall:no-elevation", desc: "without elevation-name the lines carry only an ID",
    params: { interval: 10 }, expect: "ok",
    check: (o) => (Object.keys(o.geojson?.features?.[0]?.properties ?? {}).join() === "ID" ? null : `properties ${Object.keys(o.geojson?.features?.[0]?.properties ?? {})}`),
  }],
  "gdal.raster.info": [{
    id: "pitfall:netcdf-container", desc: "a NetCDF with two variables opens as a 512 x 512 container",
    input: STORM, params: {}, expect: "ok",
    check: (o) => (JSON.stringify(o.inline?.size) === "[512,512]" ? null : `size ${JSON.stringify(o.inline?.size)}`),
  }],
  "gdal.vector.buffer": [{
    id: "pitfall:degrees", desc: "on a lon/lat layer the distance is in degrees: 1 is a degree each way",
    input: { kind: "vector" }, params: { distance: 1 }, expect: "ok",
    check: (o) => {
      const xs = (o.geojson?.features?.[0]?.geometry?.coordinates?.flat(3) ?? []).filter((_: number, i: number) => i % 2 === 0);
      return near(Math.max(...xs) - Math.min(...xs), 2, 1e-6, "buffer width in degrees");
    },
  }],
  "gdal.vector.rasterize": [{
    id: "needs-a-size", desc: "without a resolution or a size GDAL refuses, saying so",
    params: { burn: [1] }, expect: "reject", mentions: /resolution|size/,
  }],
  "gdal.vector.grid.invdist": [{
    id: "pitfall:default-size", desc: "without a size or resolution the grid is 256 x 256",
    params: { zfield: "precip" }, expect: "ok",
    check: (o) => (o.raster!.width === 256 && o.raster!.height === 256 ? null : `${o.raster!.width} x ${o.raster!.height}`),
  }],
  "gdal.raster.reproject": [{
    id: "pitfall:untagged-corners", desc: "a DEM without a no-data value, turned 3 degrees (to Albers): the corners it doesn't cover are 0, untagged",
    params: { "output-crs": "EPSG:5070" }, expect: "ok",
    check: (o) => (o.raster!.nodata == null && all(o).includes(0) ? null : `nodata ${o.raster!.nodata}; zeros: ${all(o).filter((v) => v === 0).length}`),
  }],
  "gdal.raster.aspect": [{
    // The lon/lat valley's cells are 0.0003 degrees: 24.9 m east-west at 41.7 N, 33.4 m north-south.
    // Taken as square, the wall faces 108.4 degrees, as on the UTM valley; on the ground, 104.0.
    id: "pitfall:lonlat-dem", desc: "on the lon/lat valley the cells are taken as square: the wall faces 108.4 degrees, not the ground's 104.0",
    input: "valley-wgs84.tif", params: {}, expect: "ok",
    check: (o) => near(at(o, 3, 5), 108.435, 0.01, "aspect on the lon/lat valley"),
  }],
  "gdal.raster.zonal-stats": [{
    id: "zones-in-another-crs", desc: "lon/lat zones over the UTM valley are reprojected, and give the same mean as in UTM",
    params: { zones: { handle: { op: "gdal.vector.reproject", params: { "output-crs": "EPSG:4326" }, input: POLYS } }, stat: ["mean"], "include-field": ["DN"] }, expect: "ok",
    check: (o) => {
      const high = o.geojson?.features?.find((f: any) => f.properties.DN === 1)?.properties;
      if (!/reprojected from EPSG:4326 to the input's EPSG:26915/.test(o.text)) return `the reply doesn't say the zones were reprojected: ${o.text.slice(0, 200)}`;
      return high ? near(high.mean, mean(HIGH), 1e-6, "mean of the DN = 1 zone, lon/lat zones") : "no DN = 1 zone";
    },
  }, {
    id: "rows-in-the-reply", desc: "the statistics are in the reply, not only in the stored layer",
    params: { zones: { handle: POLYS }, stat: ["mean"], "include-field": ["DN"] }, expect: "ok",
    check: (o) => (/the rows: \[\{"DN":/.test(o.text) ? null : `no rows in the reply: ${o.text.slice(0, 200)}`),
  }, {
    id: "pitfall:statistics-only", desc: "without include-field a zone's row holds only its statistics",
    params: { zones: { handle: POLYS }, stat: ["mean"] }, expect: "ok",
    check: (o) => (o.geojson?.features?.every((f: any) => Object.keys(f.properties).join() === "mean") ? null : JSON.stringify(o.geojson?.features?.[0]?.properties)),
  }],
  "gdal.raster.as-features": [{
    id: "band-values", desc: "a point per cell, its value in BAND_1",
    params: { "geometry-type": "point" }, expect: "ok",
    check: (o) => {
      const f = o.geojson?.features ?? [];
      return f.length === W * W && f.every((x: any) => typeof x.properties.BAND_1 === "number") ? null : `${f.length} points; properties ${JSON.stringify(f[0]?.properties)}`;
    },
  }],
  "gdal.raster.compare": [{
    id: "differences", desc: "two rasters that differ: the count of differences and GDAL's report",
    params: { reference: { handle: "valley-nodata-utm.tif" } }, expect: "ok",
    check: (o) => (o.inline?.differences > 0 && /differ/i.test(o.inline?.report ?? "") ? null : JSON.stringify(o.inline).slice(0, 200)),
  }],
  "gdal.vector.grid.nearest": [{
    // GDAL refuses a resolution alone; the service gives it the points' box. The gauges span
    // 540 m each way, so 60 m cells make 10 x 10, the last ones holding the east and south gauges.
    id: "resolution-alone", desc: "a resolution without an extent grids the points' box, widened to whole cells, and says so",
    params: { zfield: "precip", resolution: [60, 60] }, expect: "ok",
    check: (o) => (o.raster!.width === 10 && o.raster!.height === 10 && /extent: the points' box, widened to whole cells: \[620045, 4614355, 620645, 4614955\], 10 x 10 cells/.test(o.text)
      ? null : `${o.raster!.width} x ${o.raster!.height}: ${o.text.slice(0, 300)}`),
  }, {
    id: "a-real-zero", desc: "a gauge of 0 grids as 0, not no-data (the service's nodata -9999)",
    input: { vector: { ...(POINTS as any).vector, features: (POINTS as any).vector.features.map((f: any, i: number) => ({ ...f, properties: { ...f.properties, precip: i < 4 ? 0 : 10 } })) } },
    params: { zfield: "precip", size: [20, 20] }, expect: "ok",
    check: (o) => (o.raster!.nodata === -9999 && all(o).includes(0) && !all(o).includes(-9999) ? null : `nodata ${o.raster!.nodata}; zeros ${all(o).filter((v) => v === 0).length}`),
  }],
  "gdal.vector.layer-algebra": [{
    id: "method-in-another-crs", desc: "a lon/lat method layer is reprojected: the polygons' intersection with themselves is themselves",
    params: { operation: "intersection", method: { handle: { op: "gdal.vector.reproject", params: { "output-crs": "EPSG:4326" }, input: POLYS } } }, expect: "ok",
    check: (o) => ((o.geojson?.features?.length ?? 0) > 0 && /reprojected/.test(o.text) ? null : `${o.geojson?.features?.length} features: ${o.text.slice(0, 200)}`),
  }],
  "gdal.vector.convex-hull": [{
    id: "pitfall:per-feature", desc: "on a layer of points each point is its own hull",
    params: {}, expect: "ok",
    check: (o) => (o.geojson?.features?.length === 16 ? null : `${o.geojson?.features?.length} features`),
  }],
  "gdal.vector.select": [{
    id: "pitfall:geometry-dropped", desc: "without _ogr_geometry_ in fields the features have no geometry",
    params: { fields: ["DN"] }, expect: "ok",
    check: (o) => (o.geojson?.features?.every((f: any) => !f.geometry) ? null : "a geometry was kept"),
  }],
  "gdal.raster.reclassify": [{
    id: "keeps-no-data", desc: "the example's mapping, on a slope with no-data cells, keeps them no-data",
    expect: "ok",
    check: (o) => (all(o).filter((v) => v === o.raster!.nodata).length === 152 ? null : `${all(o).filter((v) => v === o.raster!.nodata).length} no-data cells, expected 152`),
  }],
  "gdal.raster.proximity": [{
    id: "beyond-max-distance", desc: "cells beyond max-distance are -9999, tagged (GDAL alone writes 65535, untagged)",
    params: { "target-values": [1], "max-distance": 3 }, expect: "ok",
    check: (o) => (o.raster!.nodata === -9999 && all(o).includes(-9999) && !all(o).includes(65535) ? null : `nodata ${o.raster!.nodata}, max ${Math.max(...all(o))}`),
  }, {
    id: "pitfall:pixels", desc: "distances are in pixels unless distance-units is geo (30 m cells: 30 times as far)",
    params: { "target-values": [1] }, expect: "ok",
    check: (o) => (at(o, 10, 20) < 30 ? null : `${at(o, 10, 20)} at the outlet: not pixels`),
  }],
  "gdal.vector.concat": [{
    id: "one-layer-by-default", desc: "two layers merge into one (mode single, the service's default)",
    params: { input: [{ handle: POLYS }] }, expect: "ok",
    check: (o) => (o.geojson?.features?.length === 6 ? null : `${o.geojson?.features?.length} features, expected 3 + 3`),
  }],
};

export const GDAL: GeoOpSpec[] = algorithms.filter((a) => LISTING[a.id]?.list).map(specFor);
