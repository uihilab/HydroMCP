// Tables to vector layers and back. Station data arrives as tables (NOAA, Meteostat,
// USGS site lists, WQP), and no op could make a layer of them: in the model evaluation of
// 2026-10-08 both models interpolated stations by hand in JavaScript, since GDAL's grid ops and
// make-point take a layer. table.to-vector reads the four ways a table carries geometry: a
// coordinate pair per row (points), a geometry per row (WKT, WKB, GeoJSON or Esri JSON: any
// type), vertices over several rows (lines and polygons), and an extent per row (rectangles).
// vector.to-table gives a layer's properties as rows, with its coordinates if asked.

import * as turf from "@turf/turf";
import { gdal } from "./rasterio.mjs";
import { LONLAT, normalizeCrs, parseCrs } from "./crs.mjs";
import { compareCells, isMissing, keyOf, requireColumn } from "./compare.mjs";
import { parseRecords, tableResult } from "./table.mjs";
import { featuresOf, jsonResult, parseGeojson } from "./vector.mjs";

/** A cell as a number: a number, or text that reads as one; NaN otherwise. */
const numberOf = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);

// ── finding the coordinate columns ──────────────────────────────────────────

/** A column name's words, lower case: split at _ . - spaces and lowerUpper (dec_long_va, LongitudeMeasure). */
const words = (name) => String(name).replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[\s_.\-]+/).filter(Boolean).map((w) => w.toLowerCase());
const X_WORDS = ["longitude", "lon", "long", "lng", "x", "easting"];
const Y_WORDS = ["latitude", "lat", "y", "northing"];

/**
 * The coordinate columns of a table, when the call names none: a column with a longitude word
 * whose name, with that word made a latitude word, is another column's (lon/lat, longitude/latitude,
 * dec_long_va/dec_lat_va, LongitudeMeasure/LatitudeMeasure, lng_gage/lat_gage, x/y). Null if none.
 */
export function coordinateColumns(columns) {
  const byWords = new Map(columns.map((c) => [words(c).join(" "), c]));
  for (const xw of X_WORDS) {
    for (const c of columns) {
      const w = words(c);
      const at = w.indexOf(xw);
      if (at < 0) continue;
      for (const yw of Y_WORDS) {
        const partner = byWords.get([...w.slice(0, at), yw, ...w.slice(at + 1)].join(" "));
        if (partner && partner !== c) return { x: c, y: partner };
      }
    }
  }
  return null;
}

const GEOMETRY_NAMES = ["geometry", "geom", "the geom", "wkt", "wkb", "wkb geometry", "shape", "geojson", "location"];

/** A column holding geometries, when the call names none and there is no coordinate pair. */
function geometryColumn(records, columns) {
  for (const c of columns) {
    if (!GEOMETRY_NAMES.includes(words(c).join(" "))) continue;
    const sample = records.map((r) => r[c]).find((v) => !isMissing(v));
    if (sample !== undefined && readGeometry(sample) !== null) return c;
  }
  return null;
}

// ── reading a geometry cell ─────────────────────────────────────────────────

const WKT = /^\s*(SRID=(\d+);\s*)?(POINT|LINESTRING|POLYGON|MULTIPOINT|MULTILINESTRING|MULTIPOLYGON|GEOMETRYCOLLECTION)\b/i;
const HEX = /^(\\x|0x)?([0-9a-f]{2})+$/i;

/** GeoJSON from GDAL's geometry, read from WKT or WKB. */
const fromGdal = (g) => JSON.parse(g.toJSON());

/** Signed area of a ring (shoelace): Esri writes outer rings clockwise (negative here), holes not. */
const ringArea = (ring) => ring.reduce((a, [x1, y1], i) => { const [x2, y2] = ring[(i + 1) % ring.length]; return a + (x1 * y2 - x2 * y1); }, 0) / 2;

/** An Esri JSON polygon's rings as a GeoJSON Polygon or MultiPolygon: each hole goes in the outer ring that holds it. */
function esriPolygon(rings) {
  const outers = [], holes = [];
  for (const ring of rings) (ringArea(ring) <= 0 ? outers : holes).push(ring);
  if (!outers.length) return { type: "Polygon", coordinates: rings };
  const polys = outers.map((o) => [o.slice().reverse()]);
  for (const h of holes) {
    const into = polys.find(([o]) => turf.booleanPointInPolygon(h[0], turf.polygon([o]))) ?? polys[0];
    into.push(h.slice().reverse());
  }
  return polys.length === 1 ? { type: "Polygon", coordinates: polys[0] } : { type: "MultiPolygon", coordinates: polys };
}

/**
 * A cell's geometry as { geometry, srid }, or null if it holds none: a GeoJSON geometry or
 * Feature, Esri JSON ({x, y}, points, paths, rings; with its spatialReference), WKT or EWKT
 * (SRID=4326;POINT(...)), or WKB as hex. Text holding JSON is read as JSON.
 */
export function readGeometry(cell) {
  if (isMissing(cell)) return null;
  if (typeof cell === "string") {
    const s = cell.trim();
    if (s.startsWith("{")) {
      try { return readGeometry(JSON.parse(s)); } catch { return null; }
    }
    const wkt = WKT.exec(s);
    if (wkt) {
      try { return { geometry: fromGdal(gdal.Geometry.fromWKT(s.slice(wkt[1]?.length ?? 0))), srid: wkt[2] ? Number(wkt[2]) : null }; } catch { return null; }
    }
    if (HEX.test(s) && s.length >= 18) {
      try { return { geometry: fromGdal(gdal.Geometry.fromWKB(Buffer.from(s.replace(/^(\\x|0x)/i, ""), "hex"))), srid: null }; } catch { return null; }
    }
    return null;
  }
  if (typeof cell !== "object" || Array.isArray(cell)) return null;
  if (cell.type === "Feature") return cell.geometry ? { geometry: cell.geometry, srid: null } : null;
  if (typeof cell.type === "string" && (cell.coordinates || cell.geometries)) return { geometry: cell, srid: null };
  // Esri JSON.
  const srid = cell.spatialReference?.latestWkid ?? cell.spatialReference?.wkid ?? null;
  if (Number.isFinite(cell.x) && Number.isFinite(cell.y)) return { geometry: { type: "Point", coordinates: [cell.x, cell.y] }, srid };
  if (Array.isArray(cell.points)) return { geometry: { type: "MultiPoint", coordinates: cell.points }, srid };
  if (Array.isArray(cell.paths)) return { geometry: cell.paths.length === 1 ? { type: "LineString", coordinates: cell.paths[0] } : { type: "MultiLineString", coordinates: cell.paths }, srid };
  if (Array.isArray(cell.rings)) return { geometry: esriPolygon(cell.rings), srid };
  return null;
}

// ── table.to-vector ─────────────────────────────────────────────────────────

const SHAPES = ["point", "line", "polygon"];

/** Refuse coordinates that can't be in a lon/lat CRS, saying which way out there is. */
function checkLonLat(features, crs) {
  if (!parseCrs(crs).isGeographic()) return;
  let bad = null;
  for (const f of features) {
    turf.coordEach(f, (c) => { if (!bad && (c[0] < -180 || c[0] > 360 || c[1] < -90 || c[1] > 90)) bad = c; });
    if (bad) break;
  }
  if (!bad) return;
  const swapped = Math.abs(bad[0]) <= 90 && Math.abs(bad[1]) > 90 && Math.abs(bad[1]) <= 180;
  throw new Error(
    `the coordinates (${bad[0]}, ${bad[1]}) are not longitude and latitude${crs === LONLAT ? ", which the layer is taken to be in" : ` (${crs})`}. ` +
      (swapped ? "They look swapped: x is the longitude column, y the latitude one." : "Give output-crs, the CRS they are in (e.g. EPSG:26915 for UTM 15N meters).")
  );
}

/** The property columns of a feature made from several rows: those with one value in every row. */
function sharedProperties(rows, columns) {
  const out = {};
  for (const c of columns) {
    const k = keyOf(rows[0][c]);
    if (rows.every((r) => keyOf(r[c]) === k)) out[c] = rows[0][c];
  }
  return out;
}

async function toVector({ params = {}, inputs }) {
  const records = parseRecords(inputs.data);
  const columns = [...new Set(records.flatMap((r) => Object.keys(r)))];
  const shape = params.shape ?? "point";
  if (!SHAPES.includes(shape)) throw new Error(`shape is one of ${SHAPES.join(", ")}; got ${JSON.stringify(params.shape)}`);
  const given = (name) => params[name] !== undefined;
  if (given("geometry") && (given("x") || given("y") || given("bbox") || given("groupBy"))) {
    throw new Error("geometry reads a column of geometries: give it alone, without x, y, bbox or groupBy");
  }
  if (given("bbox") && (given("x") || given("y") || given("groupBy"))) throw new Error("bbox makes a rectangle per row from four columns: give it without x, y or groupBy");
  if (given("bbox") && !(Array.isArray(params.bbox) && params.bbox.length === 4 && params.bbox.every((c) => typeof c === "string"))) {
    throw new Error("bbox names four columns, west, south, east, north: e.g. ['minx', 'miny', 'maxx', 'maxy']");
  }
  if ((given("x") || given("y")) && !(given("x") && given("y"))) throw new Error("give both x and y (the coordinate columns), or neither to have them found");
  for (const p of ["x", "y", "z", "geometry", "groupBy", "orderBy"]) if (given(p)) requireColumn(records, params[p], `${p} column`);
  for (const c of params.bbox ?? []) requireColumn(records, c, "bbox column");

  const notes = [];
  const left = new Map(); // why rows or groups were left out → how many
  const leave = (why, n = 1) => left.set(why, (left.get(why) ?? 0) + n);
  const features = [];
  // output-crs is GDAL's name (`gdal vector make-point`) for the CRS the points are in; crs was ours.
  const named = params["output-crs"] ?? params.crs;
  let crs = null;
  if (named !== undefined) {
    // The refusal names the param: an unknown CRS could otherwise be a geometry column's own.
    try { crs = normalizeCrs(named); parseCrs(crs); } catch (e) { throw new Error(`output-crs: ${e.message}`); }
  }
  let mode;

  const geometryCol = given("geometry") ? params.geometry : !given("x") && !given("bbox") && !given("groupBy") && !coordinateColumns(columns) ? geometryColumn(records, columns) : null;
  if (geometryCol) {
    mode = `geometries from column '${geometryCol}'`;
    const srids = new Set();
    for (const r of records) {
      const g = readGeometry(r[geometryCol]);
      const blank = isMissing(r[geometryCol]) || (typeof r[geometryCol] === "string" && !r[geometryCol].trim());
      if (!g) { leave(blank ? "no geometry" : "a geometry that couldn't be read (not WKT, WKB, GeoJSON or Esri JSON)"); continue; }
      if (g.srid) srids.add(g.srid);
      const { [geometryCol]: _, ...properties } = r;
      features.push({ type: "Feature", properties, geometry: g.geometry });
    }
    // The CRS the geometries name (EWKT's SRID, Esri's spatialReference), when the call gives none.
    if (!crs && srids.size === 1) { crs = `EPSG:${[...srids][0]}`; notes.push(`They name their CRS: ${crs}.`); }
    if (srids.size > 1) notes.push(`The geometries name ${srids.size} CRSs (${[...srids].join(", ")}); all are taken to be in ${crs ?? LONLAT}.`);
  } else if (given("bbox")) {
    const [w, s, e, n] = params.bbox;
    mode = `rectangles from columns ${params.bbox.join(", ")}`;
    for (const r of records) {
      const [x0, y0, x1, y1] = [r[w], r[s], r[e], r[n]].map(numberOf);
      if (![x0, y0, x1, y1].every(Number.isFinite)) { leave("an extent without four numbers"); continue; }
      if (!(x0 < x1 && y0 < y1)) { leave("an extent whose west isn't below its east, or south below its north"); continue; }
      features.push({ type: "Feature", properties: { ...r }, geometry: { type: "Polygon", coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]] } });
    }
  } else {
    let x = params.x, y = params.y;
    if (!given("x")) {
      const found = coordinateColumns(columns);
      if (!found) {
        throw new Error(
          `no coordinate columns found (a longitude and a latitude, or x and y) and no geometry column. Name them: x and y, geometry, or bbox. Columns: ${columns.slice(0, 40).join(", ")}.`
        );
      }
      ({ x, y } = found);
      notes.push(`x and y are columns '${x}' and '${y}'.`);
    }
    const z = params.z;
    const vertex = (r) => {
      const c = [numberOf(r[x]), numberOf(r[y])];
      if (z !== undefined) c.push(numberOf(r[z]));
      return c.every(Number.isFinite) ? c : null;
    };
    if (shape === "point") {
      if (given("groupBy") || given("orderBy")) throw new Error("groupBy and orderBy join rows into lines or polygons: give shape 'line' or 'polygon' with them");
      mode = "a point per row";
      for (const r of records) {
        const c = vertex(r);
        if (!c) { leave("no coordinates (empty, or text that is no number)"); continue; }
        features.push({ type: "Feature", properties: { ...r }, geometry: { type: "Point", coordinates: c } });
      }
    } else {
      // Vertices over several rows: one feature per group (the whole table without groupBy), in
      // orderBy's order or the rows'.
      const groups = new Map();
      for (const r of records) {
        const k = given("groupBy") ? keyOf(r[params.groupBy]) : "all";
        if (k === null) { leave("no value in the groupBy column"); continue; }
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(r);
      }
      mode = `a ${shape} per ${given("groupBy") ? `value of '${params.groupBy}'` : "table"}, vertices in ${given("orderBy") ? `'${params.orderBy}' order` : "row order"}`;
      const least = shape === "line" ? 2 : 3;
      for (const rows of groups.values()) {
        const ordered = given("orderBy") ? rows.map((r, i) => [r, i]).sort((a, b) => compareCells(a[0][params.orderBy], b[0][params.orderBy]) || a[1] - b[1]).map(([r]) => r) : rows;
        const coords = [];
        for (const r of ordered) {
          const c = vertex(r);
          if (c) coords.push(c); else leave("a vertex row without coordinates");
        }
        if (coords.length < least) { leave(`a ${shape} with fewer than ${least} vertices`); continue; }
        const properties = { ...sharedProperties(rows, columns.filter((c) => c !== x && c !== y && c !== z && c !== params.orderBy)), vertices: coords.length };
        const geometry = shape === "line"
          ? { type: "LineString", coordinates: coords }
          : { type: "Polygon", coordinates: [coords[0].every((v, i) => v === coords.at(-1)[i]) ? coords : [...coords, coords[0]]] };
        features.push({ type: "Feature", properties, geometry });
      }
    }
  }

  crs ??= LONLAT;
  checkLonLat(features, crs);
  const said = [`${features.length} feature(s) from ${records.length} row(s): ${mode}, in ${crs}.`, ...notes];
  if (left.size) said.push(`Left out: ${[...left].map(([why, n]) => `${n} with ${why}`).join("; ")}.`);
  if (!features.length) said.push("The layer is empty.");
  return jsonResult({ type: "FeatureCollection", features }, crs, said.join(" "));
}

// ── vector.to-table ─────────────────────────────────────────────────────────

const COORDS = ["none", "xy", "wkt"];

/** A feature's point for its xy columns: a point's own, else the centre of its area or line. */
function pointOf(geometry) {
  if (geometry.type === "Point") return geometry.coordinates;
  if (/Polygon$/.test(geometry.type)) return turf.centerOfMass(geometry).geometry.coordinates;
  return turf.centroid(geometry).geometry.coordinates;
}

async function toTable({ params = {}, inputs }) {
  const gj = parseGeojson(inputs.data);
  const geometry = params.geometry ?? "none";
  if (!COORDS.includes(geometry)) throw new Error(`geometry is one of ${COORDS.join(", ")}; got ${JSON.stringify(params.geometry)}`);
  const features = featuresOf(gj);
  const props = new Set(features.flatMap((f) => Object.keys(f.properties ?? {})));
  // Column names the properties don't already use.
  const free = (name) => { let n = name; while (props.has(n)) n = `_${n}`; return n; };
  const [cx, cy, cw] = [free("x"), free("y"), free("wkt")];
  let noGeometry = 0;
  // Every row has every column, empty where its feature has no such property, as a table's rows do.
  const blank = Object.fromEntries([...props].map((p) => [p, null]));
  const rows = features.map((f) => {
    const row = { ...blank, ...(f.properties ?? {}) };
    if (geometry === "none") return row;
    if (!f.geometry) { noGeometry++; return geometry === "xy" ? { ...row, [cx]: null, [cy]: null } : { ...row, [cw]: null }; }
    if (geometry === "xy") {
      const [x, y] = pointOf(f.geometry);
      return { ...row, [cx]: x, [cy]: y };
    }
    return { ...row, [cw]: gdal.Geometry.fromGeoJson(f.geometry).toWKT() };
  });
  const result = tableResult(rows);
  const crs = gj.crs?.properties?.name ? normalizeCrs(gj.crs.properties.name) : LONLAT;
  const notes = [];
  if (geometry === "xy") notes.push(`${cx} and ${cy} are each feature's point in ${crs}: a point's own, the center of a polygon's area, the centroid of a line.`);
  if (geometry === "wkt") notes.push(`${cw} is each feature's geometry as WKT, in ${crs}.`);
  if (noGeometry) notes.push(`${noGeometry} feature(s) have no geometry: their columns are empty.`);
  if (notes.length) result.summary.note = notes.join(" ");
  return result;
}

export const layers = { toVector, toTable };
