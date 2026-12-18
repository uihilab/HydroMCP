// vector.* namespace — GeoJSON transforms via @turf/turf. A two-input op reads its second
// layer from inputs.other (the host's handleB).
//
// CRS: a GeoJSON is lon/lat unless its `crs` member says otherwise, which is how raster.vectorize
// and vector.reproject mark projected output (ops/crs.mjs). Every op here keeps its input's CRS
// on its output. The planar ops (clip, dissolve, centroid, the joins) work in any CRS; the ones
// that measure on the globe (buffer) go through lon/lat and back.

import * as turf from "@turf/turf";
import { LONLAT, parseCrs, crsName, transformer, geojsonCrs, setGeojsonCrs, normalizeCrs } from "./crs.mjs";
import { COMPARISONS, matcher, requireColumn, sampleValues, textNote } from "./compare.mjs";

export function parseGeojson(buf) {
  const gj = JSON.parse(buf.toString("utf8"));
  if (!gj || typeof gj !== "object" || !gj.type) throw new Error("input is not GeoJSON");
  return gj;
}

export function featuresOf(gj) {
  if (gj.type === "FeatureCollection") return gj.features;
  if (gj.type === "Feature") return [gj];
  return [{ type: "Feature", properties: {}, geometry: gj }];
}

function fc(features) {
  return { type: "FeatureCollection", features };
}

/** An op's result: the GeoJSON in `crs` (marked in it when that isn't lon/lat), and what the
 *  caller should know as `note`. A layer with no features has no bbox. */
export function jsonResult(gj, crs = LONLAT, note) {
  setGeojsonCrs(gj, crs);
  const features = featuresOf(gj);
  const bbox = features.length ? turf.bbox(gj) : null;
  const geometryTypes = [...new Set(features.map((f) => f.geometry?.type).filter(Boolean))];
  // The properties the features carry: the next op (a filter, a join) needs their names.
  const properties = [...new Set(features.flatMap((f) => Object.keys(f.properties ?? {})))].slice(0, 20);
  return {
    bytes: Buffer.from(JSON.stringify(gj), "utf8"),
    encoding: "json",
    descriptor: { kind: "vector", dtype: "application/geo+json", bbox, crs: normalizeCrs(crs) },
    summary: { features: features.length, geometryTypes, bbox, properties, ...(note ? { note } : {}) },
  };
}

/** Refuse a layer read as lon/lat whose coordinates can't be (UTM in a GeoJSON that names no CRS):
 *  buffered or cut as degrees, it gave nonsense or "Error transforming point". */
function requireLonLatIfUnnamed(gj, crs, op) {
  if (!parseCrs(crs).isGeographic()) return;
  let bad = null;
  turf.coordEach(gj, (c) => { if (!bad && (Math.abs(c[0]) > 360 || Math.abs(c[1]) > 90)) bad = c; });
  if (bad) {
    throw new Error(`${op}: this layer's coordinates (${bad[0]}, ${bad[1]}) are not longitude and latitude, which a GeoJSON that names no CRS is. ` +
      "Give it a crs member naming its CRS (urn:ogc:def:crs:EPSG::26915 for UTM 15N), or put it in lon/lat with vector.reproject (input-crs, and output-crs: 'EPSG:4326').");
  }
}

/** Move every coordinate of `gj` from one CRS to another, in place. */
export function transformCoords(gj, from, to) {
  const convert = transformer(parseCrs(from), parseCrs(to));
  // A vertex array shared by two places (turf's bboxClip closes a ring with the first vertex
  // itself) is converted once: converted twice, a UTM point went to lon/lat and on, and failed.
  const done = new Set();
  turf.coordEach(gj, (c) => {
    if (done.has(c)) return;
    done.add(c);
    const [x, y] = convert(c[0], c[1]);
    c[0] = x; c[1] = y;
  });
  return gj;
}

/** The second layer of a two-input op, in the first layer's CRS. */
export function otherIn(crs, buf) {
  const other = parseGeojson(buf);
  const otherCrs = geojsonCrs(other);
  return otherCrs === crs ? other : transformCoords(other, otherCrs, crs);
}

/** vector.buffer — buffer geometries by params.distance, GDAL's name for it (radius, its former
 *  name, too), in params.units (default km), which GDAL's buffer has not. turf measures on the
 *  globe from lon/lat, so a projected layer is buffered in lon/lat and put back. */
async function buffer({ params, inputs }) {
  const radius = params?.distance ?? params?.radius;
  if (typeof radius !== "number" || !Number.isFinite(radius)) throw new Error("buffer requires numeric params.distance");
  const gj = parseGeojson(inputs.data);
  const crs = geojsonCrs(gj);
  requireLonLatIfUnnamed(gj, crs, "buffer");
  const projected = !parseCrs(crs).isGeographic();
  if (projected) transformCoords(gj, crs, LONLAT);
  const buffered = turf.buffer(gj, radius, { units: params.units ?? "kilometers" });
  // A negative radius shrinks polygons; a point, a line or a small polygon has nothing left.
  const out = fc(featuresOf(buffered ?? fc([])).filter((f) => f?.geometry));
  if (projected) transformCoords(out, LONLAT, crs);
  return jsonResult(out, crs, out.features.length ? undefined : "Nothing is left: a negative radius shrinks polygons and removes points and lines.");
}

/** vector.simplify — Douglas-Peucker; params.tolerance in the layer's coordinate units (default
 *  0.01, about 1 km in degrees), params.highQuality. */
async function simplify({ params, inputs }) {
  const tolerance = params?.tolerance ?? 0.01;
  if (typeof tolerance !== "number" || !(tolerance >= 0)) throw new Error(`simplify tolerance must be a number of 0 or more, in the layer's coordinate units; got ${JSON.stringify(tolerance)}`);
  const gj = parseGeojson(inputs.data);
  return jsonResult(turf.simplify(gj, { tolerance, highQuality: !!params?.highQuality }), geojsonCrs(gj));
}

/** vector.dissolve — merge polygons that touch or overlap (optionally only those sharing
 *  params.column). turf's dissolve takes single polygons, so a multipolygon goes in as its
 *  parts. turf groups by the value as text and writes the text back (a basin id 3 came back
 *  "3", and polygons without the property as "undefined"): the value is put back as it was,
 *  and a group without one has none. The other properties are not carried to the merged
 *  polygons, each made of several features; the reply names them. */
async function dissolve({ params, inputs }) {
  const gj = parseGeojson(inputs.data);
  const polygons = featuresOf(gj).filter((f) => /Polygon$/.test(f.geometry?.type ?? ""));
  if (polygons.length === 0) throw new Error("dissolve needs Polygon features");
  // propertyName is its former name.
  const by = params?.column ?? params?.propertyName;
  if (by !== undefined) requireColumn(polygons.map((f) => f.properties ?? {}), by, "property");
  const parts = turf.flatten(fc(polygons));
  const out = turf.dissolve(parts, by ? { propertyName: by } : {});
  if (by) {
    const asWritten = new Map(polygons.map((f) => f.properties?.[by]).filter((v) => v !== undefined && v !== null).map((v) => [String(v), v]));
    for (const f of out.features) {
      const text = f.properties?.[by];
      f.properties = asWritten.has(text) ? { [by]: asWritten.get(text) } : {};
    }
  }
  const left = [...new Set(polygons.flatMap((f) => Object.keys(f.properties ?? {})))].filter((name) => name !== by);
  const note = left.length
    ? `${left.slice(0, 3).join(", ")}${left.length > 3 ? ` (and ${left.length - 3} more)` : ""} ${left.length === 1 ? "was" : "were"} not aggregated: ` +
      `the merged polygons keep ${by ? `only '${by}'` : "no properties"}.`
    : undefined;
  return jsonResult(out, geojsonCrs(gj), note);
}

/** The centre of area of a Polygon's or MultiPolygon's rings, planar (shoelace), holes taken out;
 *  null when the area is 0. turf's centerOfMass reads a polygon's outer ring only and a
 *  MultiPolygon's convex hull: two squares of area 4 and 1 gave (4.86, 0.83), not (2.9, 0.9). */
function areaCentre(geometry) {
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  let A = 0, X = 0, Y = 0;
  for (const rings of polygons) {
    rings.forEach((ring, i) => {
      // Shifted to the ring's first vertex, so large projected coordinates don't lose digits.
      const [ox, oy] = ring[0];
      let a = 0, cx = 0, cy = 0;
      for (let k = 0; k + 1 < ring.length; k++) {
        const x0 = ring[k][0] - ox, y0 = ring[k][1] - oy, x1 = ring[k + 1][0] - ox, y1 = ring[k + 1][1] - oy;
        const cross = x0 * y1 - x1 * y0;
        a += cross; cx += (x0 + x1) * cross; cy += (y0 + y1) * cross;
      }
      if (!a) return;
      // An outer ring adds its area and a hole takes its area away, whichever way each is wound.
      const area = (i === 0 ? 1 : -1) * Math.abs(a / 2);
      X += area * (cx / (3 * a) + ox); Y += area * (cy / (3 * a) + oy);
      A += area;
    });
  }
  return A > 0 ? [X / A, Y / A] : null;
}

/** vector.centroid — the centre of each feature: a polygon's centre of area (a MultiPolygon's
 *  over all its parts, holes left out), and for a line or points the mean of the vertices. (The
 *  mean of a polygon's vertices is pulled toward whichever side was digitised more densely.) */
async function centroid({ inputs }) {
  const gj = parseGeojson(inputs.data);
  const feats = featuresOf(gj).filter((f) => f.geometry).map((f) => {
    const c = /Polygon$/.test(f.geometry.type) ? areaCentre(f.geometry) : null;
    const centre = c ? turf.point(c) : turf.centroid(f);
    return { ...centre, properties: f.properties ?? {} };
  });
  return jsonResult(fc(feats), geojsonCrs(gj));
}

/** vector.clip-to-bbox — keep what lies in params.bbox [minLon,minLat,maxLon,maxLat]: points
 *  inside it, and the part of each line and polygon inside it. The box is lon/lat, so a
 *  projected layer is cut in lon/lat and put back. turf's bboxClip takes lines and polygons
 *  only; points are kept or dropped here. */
async function bboxClip({ params, inputs }) {
  const bbox = params?.bbox;
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every((n) => typeof n === "number" && Number.isFinite(n)) || bbox[0] >= bbox[2] || bbox[1] >= bbox[3]) {
    throw new Error(`clip-to-bbox requires params.bbox: [minLon,minLat,maxLon,maxLat] in degrees; got ${JSON.stringify(bbox)}`);
  }
  const gj = parseGeojson(inputs.data);
  const crs = geojsonCrs(gj);
  requireLonLatIfUnnamed(gj, crs, "clip-to-bbox");
  const projected = !parseCrs(crs).isGeographic();
  if (projected) transformCoords(gj, crs, LONLAT);
  const [w, s, e, n] = bbox;
  const inside = ([x, y]) => x >= w && x <= e && y >= s && y <= n;
  const features = featuresOf(gj);
  const out = [];
  for (const f of features) {
    const type = f.geometry?.type ?? "";
    if (type === "Point") {
      if (inside(f.geometry.coordinates)) out.push(f);
    } else if (type === "MultiPoint") {
      const kept = f.geometry.coordinates.filter(inside);
      if (kept.length) out.push({ ...f, geometry: { type, coordinates: kept } });
    } else if (/LineString$|Polygon$/.test(type)) {
      const cut = turf.bboxClip(f, bbox);
      if (cut.geometry && cut.geometry.coordinates?.flat(Infinity).length) out.push(cut);
    } else if (type) {
      throw new Error(`clip-to-bbox takes points, lines and polygons; this layer has a ${type}`);
    }
  }
  let note;
  if (!out.length && features.length) {
    const [x0, y0, x1, y1] = turf.bbox(gj).map((v) => Math.round(v * 1e5) / 1e5);
    note = `Nothing in the layer is inside the box. The layer covers lon ${x0} to ${x1}, lat ${y0} to ${y1}.`;
  }
  const result = fc(out);
  if (projected) transformCoords(result, LONLAT, crs);
  return jsonResult(result, crs, note);
}

/** vector.attribute-filter — keep features where properties[column] op value. */
async function attributeFilter({ params, inputs }) {
  const { column, op, value } = params ?? {};
  const test = matcher(op, value);
  if (!column || !test) throw new Error(`attribute-filter requires params.column and params.op in ${COMPARISONS.join(",")}`);
  const gj = parseGeojson(inputs.data);
  const features = featuresOf(gj);
  const properties = features.map((f) => f.properties ?? {});
  requireColumn(properties, column, "property");
  const out = features.filter((f) => test(f.properties?.[column]));
  const notes = [];
  if (!out.length && features.length) notes.push(`No feature has ${column} ${op} ${JSON.stringify(value)}. '${column}' holds values like ${sampleValues(properties, column)}.`);
  const text = textNote(properties, column, value);
  if (text) notes.push(text);
  return jsonResult(fc(out), geojsonCrs(gj), notes.length ? notes.join(" ") : undefined);
}

/** Union all Polygon features of a GeoJSON into one polygon (turf 7 FC form). */
function unionPolys(gj) {
  const polys = featuresOf(gj).filter((f) => /Polygon/.test(f.geometry?.type ?? ""));
  if (polys.length === 0) throw new Error("expected Polygon geometry");
  let acc = polys[0];
  for (let i = 1; i < polys.length; i++) {
    const u = turf.union(turf.featureCollection([acc, polys[i]]));
    if (u) acc = u;
  }
  return acc;
}

/** The parts of a line inside a polygon: the line split where it crosses the boundary, keeping
 *  the pieces whose middle is inside. The middle is taken along the piece's own vertices, so it
 *  holds in any CRS (turf measures along a line as if it were lon/lat). */
function lineInside(coordinates, polygon) {
  const line = turf.lineString(coordinates);
  const split = turf.lineSplit(line, polygon).features;
  const pieces = split.length ? split.map((p) => p.geometry.coordinates) : [coordinates];
  return pieces.filter((c) => {
    const i = Math.floor((c.length - 1) / 2);
    const middle = [(c[i][0] + c[i + 1][0]) / 2, (c[i][1] + c[i + 1][1]) / 2];
    return turf.booleanPointInPolygon(middle, polygon);
  });
}

/** vector.clip-to-polygon — the part of each feature inside the polygon of the second input
 *  (inputs.other): polygons and lines are cut at its boundary, points kept when inside it. */
async function clip({ inputs }) {
  if (!inputs.other) throw new Error("clip requires a clip polygon (provide handleB)");
  const gj = parseGeojson(inputs.data);
  const crs = geojsonCrs(gj);
  const clipPoly = unionPolys(otherIn(crs, inputs.other));
  const features = featuresOf(gj);
  const out = [];
  for (const f of features) {
    const type = f.geometry?.type ?? "";
    if (/Polygon$/.test(type)) {
      const inter = turf.intersect(turf.featureCollection([f, clipPoly]));
      if (inter) { inter.properties = f.properties ?? {}; out.push(inter); }
    } else if (/LineString$/.test(type)) {
      const lines = type === "LineString" ? [f.geometry.coordinates] : f.geometry.coordinates;
      const kept = lines.flatMap((c) => lineInside(c, clipPoly));
      if (kept.length) out.push({ ...f, geometry: kept.length === 1 ? { type: "LineString", coordinates: kept[0] } : { type: "MultiLineString", coordinates: kept } });
    } else if (type === "Point") {
      if (turf.booleanPointInPolygon(f.geometry.coordinates, clipPoly)) out.push(f);
    } else if (type === "MultiPoint") {
      const kept = f.geometry.coordinates.filter((c) => turf.booleanPointInPolygon(c, clipPoly));
      if (kept.length) out.push({ ...f, geometry: { type, coordinates: kept } });
    } else if (type) {
      throw new Error(`clip-to-polygon takes points, lines and polygons; this layer has a ${type}`);
    }
  }
  return jsonResult(fc(out), crs, out.length || !features.length ? undefined : "Nothing in the layer is inside the polygon.");
}

/** vector.spatial-join — attach matching properties from the second layer
 *  (inputs.other) by spatial predicate. params.predicate: intersects|within|contains. */
const PREDICATES = { intersects: turf.booleanIntersects, within: turf.booleanWithin, contains: turf.booleanContains };
const partsOf = (f) => turf.flatten(f).features;
/** `f predicate j`, by turf, or part by part where turf refuses the pair (a MultiLineString within a
 *  polygon threw, and the feature came out unmatched): within, every part of f within some part
 *  of j; contains, every part of j within some part of f; intersects, any two parts. */
function relates(pred, f, j) {
  try {
    return PREDICATES[pred](f, j);
  } catch {
    const fp = partsOf(f), jp = partsOf(j);
    const any = (a, b, t) => b.some((y) => { try { return t(a, y); } catch { return false; } });
    if (pred === "within") return fp.every((x) => any(x, jp, turf.booleanWithin));
    if (pred === "contains") return jp.every((y) => fp.some((x) => { try { return turf.booleanWithin(y, x); } catch { return false; } }));
    return fp.some((x) => any(x, jp, turf.booleanIntersects));
  }
}
async function spatialJoin({ params, inputs }) {
  if (!inputs.other) throw new Error("spatial-join requires a join layer (provide handleB)");
  const pred = params?.predicate ?? "intersects";
  const test = PREDICATES[pred];
  // A predicate this doesn't have must not run as another one: 'touches' is not 'intersects'.
  if (!test) throw new Error(`spatial-join predicate must be one of ${Object.keys(PREDICATES).join("|")}; got '${pred}'`);
  const gj = parseGeojson(inputs.data);
  const crs = geojsonCrs(gj);
  const joinFeats = featuresOf(otherIn(crs, inputs.other));
  let matched = 0;
  const renamed = new Set();
  const out = featuresOf(gj).map((f) => {
    let match = null;
    for (const j of joinFeats) { if (f.geometry && j.geometry && relates(pred, f, j)) { match = j; break; } }
    if (match) matched++;
    const own = f.properties ?? {};
    // A property both layers have keeps the first layer's value; the second's goes in <name>_2
    // (a gauge's name stays the gauge's, the basin's is name_2).
    const joined = {};
    for (const [k, v] of Object.entries(match?.properties ?? {})) {
      if (Object.hasOwn(own, k)) { joined[`${k}_2`] = v; renamed.add(k); } else joined[k] = v;
    }
    return { ...f, properties: { ...own, ...joined, _matched: match ? 1 : 0 } };
  });
  const names = [...renamed];
  const r = jsonResult(fc(out), crs, names.length ? `Both layers have ${names.map((n) => `'${n}'`).join(", ")}: the first layer's value is kept, the second's is in ${names.map((n) => `'${n}_2'`).join(", ")}.` : undefined);
  r.summary.matched = matched;
  return r;
}

/** vector.reproject — transform coordinates to params["output-crs"], from the CRS the layer is in (lon/lat
 *  unless its GeoJSON says otherwise). params["input-crs"] is for a layer that carries no CRS and isn't
 *  lon/lat; one that differs from a CRS the layer carries is refused, as it would move every
 *  coordinate from the wrong place. Any EPSG code or PROJ string. */
async function reproject({ params, inputs }) {
  // output-crs and input-crs are GDAL's names; the former ones are read too.
  params = { ...params, toCrs: params?.["output-crs"] ?? params?.toCrs ?? params?.dstCrs, fromCrs: params?.["input-crs"] ?? params?.fromCrs ?? params?.srcCrs };
  if (!params.toCrs) throw new Error("reproject requires params['output-crs'] (e.g. 'EPSG:3857')");
  const gj = parseGeojson(inputs.data);
  if (params.fromCrs !== undefined && gj.crs) {
    const carried = geojsonCrs(gj);
    let same = false;
    // Compared by their PROJ definitions: EPSG:4326 and CRS84 differ only in axis order.
    try { same = normalizeCrs(params.fromCrs) === carried || parseCrs(params.fromCrs).toProj4() === parseCrs(carried).toProj4(); } catch { /* parseCrs refuses a bad fromCrs below */ }
    if (!same) throw new Error(`this layer says it is in ${carried}, and input-crs is ${params.fromCrs}. Leave input-crs out: the layer's own CRS is used.`);
  }
  const from = normalizeCrs(params.fromCrs ?? geojsonCrs(gj));
  const toSrs = parseCrs(params.toCrs);
  transformCoords(gj, from, params.toCrs);
  return jsonResult(gj, crsName(toSrs) ?? normalizeCrs(params.toCrs));
}

export const vector = {
  buffer, simplify, dissolve, centroid, "clip-to-bbox": bboxClip, "attribute-filter": attributeFilter,
  "clip-to-polygon": clip, "spatial-join": spatialJoin, reproject,
};
