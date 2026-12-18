// Vector ops: buffer, reproject, attribute-filter, spatial-join (the other
// five vector ops have no spec yet). Inputs are small GeoJSON layers written here,
// stored and passed by handle. Expected values come from the geometry itself,
// and for the UTM point from the geo spec suite's outlet, whose lon/lat GDAL gave
// (specs/hydrology.ts) and proj4js confirms in the service's own tests.

import { type GeoOpSpec, type Output } from "../lib/spec.ts";

const point = (x: number, y: number, properties: Record<string, unknown> = {}) => ({ type: "Feature", properties, geometry: { type: "Point", coordinates: [x, y] } });
const square = (x0: number, y0: number, x1: number, y1: number, properties: Record<string, unknown> = {}) => ({
  type: "Feature",
  properties,
  geometry: { type: "Polygon", coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]] },
});
const layer = (features: unknown[], crs?: string) => ({ type: "FeatureCollection", ...(crs ? { crs: { type: "name", properties: { name: crs } } } : {}), features });

const UTM15 = "urn:ogc:def:crs:EPSG::26915";
/** The same ground point in UTM 15N (NAD83) and in lon/lat. */
const OUTLET_UTM = [620315, 4614385], OUTLET_LONLAT = [-91.554643, 41.6721451];

function bbox(o: Output): number[] {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  const walk = (c: any) => { if (typeof c[0] === "number") { b[0] = Math.min(b[0], c[0]); b[1] = Math.min(b[1], c[1]); b[2] = Math.max(b[2], c[0]); b[3] = Math.max(b[3], c[1]); } else c.forEach(walk); };
  for (const f of o.geojson?.features ?? []) walk(f.geometry.coordinates);
  return b;
}
const near = (got: number, want: number, tol: number, what: string) => (Math.abs(got - want) <= tol ? null : `${what}: ${got}, expected ${want} (within ${tol})`);

const GAUGES = layer([point(0.5, 0.5, { name: "in", v: 1 }), point(5, 5, { name: "out", v: 2 }), point(7, 7, { name: "bare" })]);
const BASIN = layer([square(0, 0, 1, 1, { basin: "X" })]);
const names = (o: Output) => (o.geojson?.features ?? []).map((f: any) => f.properties.name);

export const VECTOR: GeoOpSpec[] = [
  {
    id: "vector.buffer",
    source: "containers/geo-transform/src/ops/vector.mjs buffer (turf.buffer)",
    consumes: "points, lines or polygons (GeoJSON), in any CRS",
    produces: "one polygon per feature, the area within the distance, in the input's CRS",
    params: [
      { name: "distance", type: "number", required: true, example: 1, wrongValue: "five", misspelling: "dist", note: "GDAL's name; radius, the former one, still works. units is ours: GDAL's buffer has none" },
      { name: "units", type: "string", default: "kilometers", allowed: ["kilometers", "meters", "miles", "feet", "nauticalmiles"], example: "meters", wrongValue: "km", misspelling: "unit" },
    ],
    baseline: {
      input: { vector: layer([point(0, 0)]) },
      params: { distance: 1 },
      // 1 km each way from the equator: 2 km of latitude is 2 / 111.19 = 0.01799 degrees.
      check: (o) => near(bbox(o)[3] - bbox(o)[1], 0.01799, 0.0002, "height of a 1 km buffer, degrees"),
    },
    cases: [
      {
        id: "projected-layer",
        desc: "a point in UTM metres: the buffer is 1 km each way on the ground, and still UTM",
        input: { vector: layer([point(OUTLET_UTM[0], OUTLET_UTM[1])], UTM15) },
        expect: "ok",
        check: (o) => {
          const b = bbox(o);
          return near(b[0], OUTLET_UTM[0] - 1000, 10, "west edge") ?? near(b[2], OUTLET_UTM[0] + 1000, 10, "east edge") ?? near(b[1], OUTLET_UTM[1] - 1000, 10, "south edge") ?? near(b[3], OUTLET_UTM[1] + 1000, 10, "north edge")
            ?? (o.geojson.crs?.properties?.name === UTM15 ? null : `the output's CRS is ${JSON.stringify(o.geojson.crs ?? null)}, expected ${UTM15}`);
        },
      },
      {
        id: "reply-says-what-the-layer-holds",
        desc: "the reply gives the feature count, geometry, extent and properties of the result",
        input: { vector: GAUGES },
        params: { distance: 1 },
        expect: "ok",
        check: (o) => (/3 feature\(s\) \(Polygon\); extent lon 0\.49\d* to 7\.00\d*, lat 0\.49\d* to 7\.00\d*; properties: name, v\./.test(o.text) ? null : `the reply doesn't describe the layer: ${o.text.slice(0, 240)}`),
      },
      {
        id: "nothing-left",
        desc: "a negative radius on a point leaves nothing: an empty layer and a reply that says so, not a failure",
        params: { distance: -5 },
        expect: "ok",
        check: (o) => (o.geojson.features.length ? "a feature is left" : /Nothing is left/.test(o.text) ? null : `the reply doesn't say why it is empty: ${o.text.slice(0, 160)}`),
      },
    ],
  },
  {
    id: "vector.reproject",
    source: "containers/geo-transform/src/ops/vector.mjs reproject + ops/crs.mjs (GDAL/PROJ)",
    consumes: "any vector layer (GeoJSON)",
    produces: "the same features with coordinates in the target CRS",
    params: [
      { name: "output-crs", type: "string", required: true, example: "EPSG:3857", wrongValue: 3857, misspelling: "to_crs", note: "GDAL's name; toCrs and dstCrs, the former ones, are taken too" },
      { name: "input-crs", type: "string", example: "EPSG:4326", wrongValue: 4326, misspelling: "from_crs", note: "GDAL's name; fromCrs and srcCrs are taken too" },
    ],
    baseline: {
      input: { vector: layer([point(1, 0)]) },
      params: { "output-crs": "EPSG:3857" },
      // One degree of longitude on Web Mercator's sphere: 6378137 · π / 180.
      check: (o) => near(o.geojson.features[0].geometry.coordinates[0], (6378137 * Math.PI) / 180, 0.01, "x of (1, 0)") ?? near(o.geojson.features[0].geometry.coordinates[1], 0, 1e-6, "y of (1, 0)"),
    },
    cases: [
      {
        id: "from-the-layers-own-crs",
        desc: "a layer in UTM 15N, toCrs lon/lat, fromCrs left out: read from the layer, not assumed lon/lat",
        input: { vector: layer([point(OUTLET_UTM[0], OUTLET_UTM[1])], UTM15) },
        params: { "output-crs": "EPSG:4326" },
        expect: "ok",
        // To about a metre: NAD83 (UTM 15N's datum) and WGS84 differ by up to about a metre. GDAL takes the most accurate transformation PROJ has grids for (here a shift of about 0.2 m), proj4js takes none, so the two agree to about a metre, not to a millimetre.
        check: (o) => near(o.geojson.features[0].geometry.coordinates[0], OUTLET_LONLAT[0], 1e-5, "longitude") ?? near(o.geojson.features[0].geometry.coordinates[1], OUTLET_LONLAT[1], 1e-5, "latitude"),
      },
      {
        id: "any-epsg-code",
        desc: "lon/lat to UTM 15N (EPSG:26915), a code beyond the three the op used to know",
        input: { vector: layer([point(OUTLET_LONLAT[0], OUTLET_LONLAT[1])]) },
        params: { "output-crs": "EPSG:26915" },
        expect: "ok",
        // To a metre, for the datum shift noted in from-the-layers-own-crs.
        check: (o) => near(o.geojson.features[0].geometry.coordinates[0], OUTLET_UTM[0], 1, "easting") ?? near(o.geojson.features[0].geometry.coordinates[1], OUTLET_UTM[1], 1, "northing")
          ?? (o.geojson.crs?.properties?.name === UTM15 ? null : `the output doesn't say it is UTM: ${JSON.stringify(o.geojson.crs ?? null)}`),
      },
      { id: "unknown-crs", desc: "an EPSG code that doesn't exist", params: { "output-crs": "EPSG:999999" }, expect: "reject", mentions: /unknown CRS/ },
      {
        id: "former-names-to-and-from",
        desc: "toCrs and fromCrs, the names before GDAL's, on UTM coordinates in a GeoJSON that names no CRS",
        input: { vector: layer([{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [620000, 4615000] } }]) },
        params: { toCrs: "EPSG:4326", fromCrs: "EPSG:26915" },
        expect: "ok",
        check: (o) => { const [lon, lat] = o.geojson.features[0].geometry.coordinates; return Math.abs(lon + 91.55) < 0.1 && Math.abs(lat - 41.68) < 0.1 ? null : `the point is at ${lon}, ${lat}`; },
      },
      {
        id: "raster-reprojects-name",
        desc: "dstCrs, raster.reproject's former name for the target, is taken here too",
        input: { vector: layer([point(OUTLET_LONLAT[0], OUTLET_LONLAT[1])]) },
        params: { dstCrs: "EPSG:26915" },
        expect: "ok",
        check: (o) => near(o.geojson.features[0].geometry.coordinates[0], OUTLET_UTM[0], 1, "easting"),
      },
      {
        id: "from-crs-against-the-layers-own",
        desc: "fromCrs Web Mercator on a layer that says it is UTM is refused: it would move every point from the wrong place",
        input: { vector: layer([point(OUTLET_UTM[0], OUTLET_UTM[1])], UTM15) },
        params: { "output-crs": "EPSG:4326", "input-crs": "EPSG:3857" },
        expect: "reject",
        mentions: /this layer says it is in EPSG:26915, and input-crs is EPSG:3857\. Leave input-crs out/,
      },
      {
        id: "to-crs84",
        desc: "toCrs OGC:CRS84 gives a lon/lat layer (it was named EPSG:CRS84, which the next op refused)",
        input: { vector: layer([point(OUTLET_UTM[0], OUTLET_UTM[1])], UTM15) },
        params: { "output-crs": "OGC:CRS84" },
        expect: "ok",
        check: (o) => (o.geojson.crs ? `the layer names ${JSON.stringify(o.geojson.crs)}` : near(o.geojson.features[0].geometry.coordinates[0], OUTLET_LONLAT[0], 1e-5, "longitude")),
      },
      {
        id: "from-crs-for-a-layer-that-names-none",
        desc: "UTM coordinates in a GeoJSON that names no CRS, with fromCrs UTM 15N: read as UTM",
        input: { vector: layer([point(OUTLET_UTM[0], OUTLET_UTM[1])]) },
        params: { "output-crs": "EPSG:4326", "input-crs": "EPSG:26915" },
        expect: "ok",
        check: (o) => near(o.geojson.features[0].geometry.coordinates[0], OUTLET_LONLAT[0], 1e-5, "longitude") ?? near(o.geojson.features[0].geometry.coordinates[1], OUTLET_LONLAT[1], 1e-5, "latitude"),
      },
    ],
  },
  {
    id: "vector.attribute-filter",
    source: "containers/geo-transform/src/ops/vector.mjs attributeFilter + ops/compare.mjs",
    consumes: "features with properties (GeoJSON)",
    produces: "the features whose property meets the comparison",
    params: [
      { name: "column", type: "string", required: true, example: "v", wrongValue: 5, misspelling: "property" },
      { name: "op", type: "string", required: true, allowed: ["==", "!=", ">", ">=", "<", "<="], example: ">", wrongValue: "=", misspelling: "operator" },
      { name: "value", type: "number", required: true, example: 1, misspelling: "val", note: "a number or text" },
    ],
    baseline: { input: { vector: GAUGES }, params: { column: "v", op: ">", value: 1 }, check: (o) => (JSON.stringify(names(o)) === '["out"]' ? null : `kept ${JSON.stringify(names(o))}, expected ["out"]`) },
    cases: [
      { id: "number-given-as-text", desc: "v >= '2' against a numeric property compares as numbers", params: { column: "v", op: ">=", value: "2" }, expect: "ok", check: (o) => (JSON.stringify(names(o)) === '["out"]' ? null : `kept ${JSON.stringify(names(o))}`) },
      { id: "missing-property-is-not-small", desc: "v < 5: the feature without v is not 'less than 5'", params: { column: "v", op: "<", value: 5 }, expect: "ok", check: (o) => (JSON.stringify(names(o)) === '["in","out"]' ? null : `kept ${JSON.stringify(names(o))}`) },
      { id: "no-such-property", desc: "a property no feature has is refused, naming the ones there are", params: { column: "vv", op: ">", value: 1 }, expect: "reject", mentions: /no property 'vv'.*name, v/s },
      {
        id: "nothing-matches",
        desc: "v > 99 keeps nothing: an empty layer and a reply that says so, not a failed verification",
        params: { column: "v", op: ">", value: 99 },
        expect: "ok",
        check: (o) => (o.geojson.features.length ? "a feature was kept" : /No feature has v > 99/.test(o.text) ? null : `the reply doesn't say nothing matched: ${o.text.slice(0, 160)}`),
      },
      {
        id: "numbers-held-as-text",
        desc: "area > '950' on areas held as text, as a shapefile's attribute table often has them: '999' and '1000', not '999' only",
        input: { vector: layer([point(0, 0, { name: "a", area: "999" }), point(1, 1, { name: "b", area: "1000" }), point(2, 2, { name: "c", area: "20.5" })]) },
        params: { column: "area", op: ">", value: "950" },
        expect: "ok",
        check: (o) => (JSON.stringify(names(o)) === '["a","b"]' ? null : `kept ${JSON.stringify(names(o))}`),
      },
    ],
  },
  {
    id: "vector.clip-to-bbox",
    source: "containers/geo-transform/src/ops/vector.mjs bboxClip (turf.bboxClip for lines and polygons)",
    consumes: "points, lines or polygons (GeoJSON), in any CRS",
    produces: "the points in the box and the parts of lines and polygons in it",
    params: [{ name: "bbox", type: "array", required: true, units: "degrees", example: [0, 0, 1, 1], wrongValue: "Iowa", misspelling: "box", note: "[minLon,minLat,maxLon,maxLat]" }],
    baseline: {
      // The gauge layer is points, the commonest thing a datasource returns as a vector.
      input: { vector: GAUGES },
      params: { bbox: [0, 0, 1, 1] },
      check: (o) => (JSON.stringify(names(o)) === '["in"]' ? null : `kept ${JSON.stringify(names(o))}, expected ["in"]`),
    },
    cases: [
      {
        id: "polygon-cut-at-the-edge",
        desc: "a 2x2 square cut to the unit box is the unit square",
        input: { vector: layer([square(0, 0, 2, 2)]) },
        expect: "ok",
        check: (o) => (JSON.stringify(bbox(o)) === "[0,0,1,1]" ? null : `the cut polygon spans ${JSON.stringify(bbox(o))}`),
      },
      {
        id: "projected-layer",
        desc: "points in UTM metres, a lon/lat box around the first: it is kept, still in UTM, and the one 5 km east is dropped",
        input: { vector: layer([point(OUTLET_UTM[0], OUTLET_UTM[1], { name: "outlet" }), point(OUTLET_UTM[0] + 5000, OUTLET_UTM[1], { name: "east" })], UTM15) },
        params: { bbox: [OUTLET_LONLAT[0] - 0.005, OUTLET_LONLAT[1] - 0.005, OUTLET_LONLAT[0] + 0.005, OUTLET_LONLAT[1] + 0.005] },
        expect: "ok",
        check: (o) => (JSON.stringify(names(o)) !== '["outlet"]' ? `kept ${JSON.stringify(names(o))}` : near(o.geojson.features[0].geometry.coordinates[0], OUTLET_UTM[0], 0.01, "easting")),
      },
      {
        id: "nothing-inside",
        desc: "a box away from the layer keeps nothing, and the reply says where the layer is",
        params: { bbox: [20, 20, 21, 21] },
        expect: "ok",
        check: (o) => (o.geojson.features.length ? "a feature was kept" : /Nothing in the layer is inside the box. The layer covers lon 0.5 to 7, lat 0.5 to 7/.test(o.text) ? null : `the reply doesn't say where the layer is: ${o.text.slice(0, 200)}`),
      },
      { id: "box-inside-out", desc: "min above max", params: { bbox: [1, 1, 0, 0] }, expect: "reject", mentions: /minLon,minLat,maxLon,maxLat/ },
      {
        id: "projected-polygon-cut",
        desc: "a UTM polygon cut by a lon/lat box: it failed with 'Error transforming point' (the ring's closing vertex was converted twice)",
        input: { vector: layer([square(620000, 4614000, 622000, 4616000)], UTM15) },
        params: { bbox: [-91.57, 41.658, -91.546, 41.6775] },
        expect: "ok",
        check: (o) => (bbox(o)[0] > 600000 ? null : `the cut polygon spans ${JSON.stringify(bbox(o))}`),
      },
      { id: "utm-in-a-geojson-that-names-no-crs", desc: "UTM coordinates in a GeoJSON with no crs member are refused, saying why", input: { vector: layer([square(620000, 4614000, 622000, 4616000)]) }, params: { bbox: [-92, 41, -91, 42] }, expect: "reject", mentions: /are not longitude and latitude, which a GeoJSON that names no CRS is/ },
    ],
  },
  {
    id: "vector.simplify",
    source: "containers/geo-transform/src/ops/vector.mjs simplify (turf.simplify, Douglas-Peucker)",
    consumes: "lines or polygons (GeoJSON), in any CRS",
    produces: "the same features with fewer vertices",
    params: [
      { name: "tolerance", type: "number", default: 0.01, example: 0.5, wrongValue: -1, misspelling: "tol", note: "in the layer's coordinate units" },
      { name: "highQuality", type: "boolean", default: false, example: true, wrongValue: "yes", misspelling: "quality" },
    ],
    baseline: {
      // A line that wanders 0.1 either side of straight: within 0.5 it is its two ends.
      input: { vector: layer([{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [[0, 0], [1, 0.1], [2, 0], [3, 0.1], [4, 0]] } }]) },
      params: { tolerance: 0.5 },
      check: (o) => (JSON.stringify(o.geojson.features[0].geometry.coordinates) === "[[0,0],[4,0]]" ? null : `simplified to ${JSON.stringify(o.geojson.features[0].geometry.coordinates)}`),
    },
    cases: [
      { id: "within-a-small-tolerance", desc: "at 0.01 every vertex matters and is kept", params: { tolerance: 0.01 }, expect: "ok", check: (o) => (o.geojson.features[0].geometry.coordinates.length === 5 ? null : `${o.geojson.features[0].geometry.coordinates.length} vertices left`) },
    ],
  },
  {
    id: "vector.dissolve",
    source: "containers/geo-transform/src/ops/vector.mjs dissolve (turf.dissolve)",
    consumes: "polygons (GeoJSON), in any CRS",
    produces: "one polygon per group of polygons that touch or overlap",
    params: [{ name: "column", type: "string", example: "basin", wrongValue: 5, misspelling: "property", note: "propertyName, its former name, still works" }],
    baseline: {
      input: { vector: layer([square(0, 0, 2, 2, { basin: "a" }), square(1, 1, 3, 3, { basin: "a" }), square(10, 10, 11, 11, { basin: "b" })]) },
      params: {},
      check: (o) => (o.geojson.features.length === 2 ? null : `${o.geojson.features.length} polygons, expected 2: the two that overlap as one, and the far one`),
    },
    cases: [
      { id: "by-a-property", desc: "merged within each basin, which keeps its name", params: { propertyName: "basin" }, expect: "ok", check: (o) => (JSON.stringify(o.geojson.features.map((f: any) => f.properties.basin).sort()) === '["a","b"]' ? null : `basins ${JSON.stringify(o.geojson.features.map((f: any) => f.properties))}`) },
      {
        id: "a-multipolygon",
        desc: "a multipolygon of two overlapping squares dissolves to one polygon",
        input: { vector: layer([{ type: "Feature", properties: {}, geometry: { type: "MultiPolygon", coordinates: [square(0, 0, 2, 2).geometry.coordinates, square(1, 1, 3, 3).geometry.coordinates] } }]) },
        expect: "ok",
        check: (o) => (o.geojson.features.length === 1 ? null : `${o.geojson.features.length} polygons`),
      },
      { id: "no-such-property", desc: "a property no polygon has", params: { column: "name" }, expect: "reject", mentions: /no property 'name'.*basin/s },
      {
        id: "property-kept-as-written",
        desc: "a numeric basin id stays a number (turf wrote it back as text), and polygons without it get no value (turf wrote 'undefined'); propertyName, the former name, is taken",
        input: { vector: layer([square(0, 0, 1, 1, { basin: 3 }), square(1, 0, 2, 1, { basin: 3 }), square(5, 5, 6, 6)]) },
        params: { propertyName: "basin" },
        expect: "ok",
        check: (o) => (JSON.stringify(o.geojson.features.map((f: any) => f.properties)) === '[{"basin":3},{}]' ? null : `properties ${JSON.stringify(o.geojson.features.map((f: any) => f.properties))}`),
      },
      {
        id: "other-properties-named",
        desc: "the merge goes ahead, and the reply names the properties the merged polygons don't carry: the first three, and how many more",
        input: { vector: layer([square(0, 0, 1, 1, { basin: 3, name: "upper", areaKm2: 12, huc12: "0708", states: "IA", gauge: "05454000" }), square(1, 0, 2, 1, { basin: 3, name: "lower" }), square(5, 5, 6, 6, { basin: 4 })]) },
        params: { column: "basin" },
        expect: "ok",
        check: (o) =>
          JSON.stringify(o.geojson.features.map((f: any) => f.properties)) !== '[{"basin":3},{"basin":4}]' ? `properties ${JSON.stringify(o.geojson.features.map((f: any) => f.properties))}`
            : o.text.includes("name, areaKm2, huc12 (and 2 more) were not aggregated: the merged polygons keep only 'basin'.") ? null : `the reply doesn't name them: ${o.text}`,
      },
      {
        id: "no-column-no-properties",
        desc: "without column no property is kept, and the reply says which",
        input: { vector: layer([square(0, 0, 1, 1, { basin: 3, name: "upper" }), square(1, 0, 2, 1, { basin: 3, name: "lower" })]) },
        params: {},
        expect: "ok",
        check: (o) => (o.text.includes("basin, name were not aggregated: the merged polygons keep no properties.") ? null : `the reply doesn't name them: ${o.text}`),
      },
    ],
  },
  {
    id: "vector.centroid",
    source: "containers/geo-transform/src/ops/vector.mjs centroid (areaCentre for polygons, turf.centroid for the rest)",
    consumes: "polygons, lines or points (GeoJSON), in any CRS",
    produces: "one point per feature: a polygon's centre of area",
    params: [],
    baseline: {
      // A 2x2 square with four extra vertices on its left edge. Its centre is (1, 1); the mean of
      // its vertices is (0.5, 0.91).
      input: { vector: layer([{ type: "Feature", properties: { name: "basin" }, geometry: { type: "Polygon", coordinates: [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 1.5], [0, 1], [0, 0.5], [0, 0.25], [0, 0]]] } }]) },
      params: {},
      check: (o) => near(o.geojson.features[0].geometry.coordinates[0], 1, 1e-9, "x") ?? near(o.geojson.features[0].geometry.coordinates[1], 1, 1e-9, "y") ?? (o.geojson.features[0].properties.name === "basin" ? null : "the properties were dropped"),
    },
    cases: [
      {
        id: "a-multipolygon",
        desc: "a basin in two parts, squares of area 4 and 1: the centre of their area (2.9, 0.9), not of their convex hull (4.86, 0.83)",
        input: { vector: layer([{ type: "Feature", properties: {}, geometry: { type: "MultiPolygon", coordinates: [square(0, 0, 2, 2).geometry.coordinates, square(10, 0, 11, 1).geometry.coordinates] } }]) },
        expect: "ok",
        check: (o) => near(o.geojson.features[0].geometry.coordinates[0], 2.9, 1e-9, "x") ?? near(o.geojson.features[0].geometry.coordinates[1], 0.9, 1e-9, "y"),
      },
      {
        id: "a-polygon-with-a-hole",
        desc: "a 4x4 square with a 1x2 hole right of centre: the centre moves left to x = 27/14",
        input: { vector: layer([{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [square(0, 0, 4, 4).geometry.coordinates[0], [[2, 1], [2, 3], [3, 3], [3, 1], [2, 1]]] } }]) },
        expect: "ok",
        check: (o) => near(o.geojson.features[0].geometry.coordinates[0], 27 / 14, 1e-9, "x") ?? near(o.geojson.features[0].geometry.coordinates[1], 2, 1e-9, "y"),
      },
    ],
  },
  {
    id: "vector.clip-to-polygon",
    source: "containers/geo-transform/src/ops/vector.mjs clip (turf.intersect, lineSplit, booleanPointInPolygon)",
    consumes: "points, lines or polygons (GeoJSON), in any CRS",
    produces: "the part of each feature inside the polygon of the second layer",
    params: [],
    baseline: {
      input: { vector: layer([
        { type: "Feature", properties: { name: "river" }, geometry: { type: "LineString", coordinates: [[-1, 0.5], [3, 0.5]] } },
        point(0.5, 0.5, { name: "in" }), point(5, 5, { name: "out" }), square(0.5, 0.5, 2, 2, { name: "poly" }),
      ]) },
      inputB: { vector: BASIN },
      params: {},
      check: (o) => {
        const by = Object.fromEntries(o.geojson.features.map((f: any) => [f.properties.name, f.geometry.coordinates]));
        if (JSON.stringify(Object.keys(by).sort()) !== '["in","poly","river"]') return `kept ${JSON.stringify(Object.keys(by).sort())}`;
        if (JSON.stringify(by.river) !== "[[0,0.5],[1,0.5]]") return `the river was not cut at the boundary: ${JSON.stringify(by.river)}`;
        return JSON.stringify(bbox(o)) === "[0,0.5,1,1]" ? null : `the result spans ${JSON.stringify(bbox(o))}`;
      },
    },
    cases: [
      {
        id: "polygon-in-another-crs",
        desc: "the basin in Web Mercator cuts the lon/lat layer the same way",
        inputB: { op: "vector.reproject", params: { "output-crs": "EPSG:3857" }, input: { vector: BASIN } },
        expect: "ok",
        check: (o) => (JSON.stringify(names(o).sort()) === '["in","poly","river"]' ? null : `kept ${JSON.stringify(names(o))}`),
      },
      { id: "nothing-inside", desc: "a layer wholly outside the polygon", input: { vector: layer([point(5, 5)]) }, expect: "ok", check: (o) => (/Nothing in the layer is inside the polygon/.test(o.text) ? null : `the reply doesn't say so: ${o.text.slice(0, 160)}`) },
      { id: "second-input-is-a-raster", desc: "handleB is a raster", inputB: "valley-utm.tif", expect: "reject", mentions: /handleB is a raster handle.*needs a vector there/s },
      {
        // The pitfall the descriptor states: summing lengthkm after a clip counts each cut reach whole.
        id: "a-length-field-stays-whole",
        desc: "a cut line keeps its lengthkm as it was: 4 degrees of line, 1 kept, the field unchanged",
        input: { vector: layer([{ type: "Feature", properties: { name: "river", lengthkm: 444.8 }, geometry: { type: "LineString", coordinates: [[-1, 0.5], [3, 0.5]] } }]) },
        expect: "ok",
        check: (o) => {
          const f = o.geojson.features[0];
          return JSON.stringify(f.geometry.coordinates) !== "[[0,0.5],[1,0.5]]" ? `cut to ${JSON.stringify(f.geometry.coordinates)}` : f.properties.lengthkm === 444.8 ? null : `lengthkm ${f.properties.lengthkm}`;
        },
      },
    ],
  },
  {
    id: "vector.spatial-join",
    source: "containers/geo-transform/src/ops/vector.mjs spatialJoin (turf boolean predicates)",
    consumes: "the features to add properties to (GeoJSON)",
    produces: "the same features with the matching second-layer feature's properties and _matched 1 or 0",
    params: [{ name: "predicate", type: "string", default: "intersects", allowed: ["intersects", "within", "contains"], example: "within", wrongValue: "touches", misspelling: "relation" }],
    baseline: {
      input: { vector: GAUGES },
      inputB: { vector: BASIN },
      params: { predicate: "within" },
      check: (o) => {
        const got = o.geojson.features.map((f: any) => [f.properties.name, f.properties.basin ?? null, f.properties._matched]);
        return JSON.stringify(got) === '[["in","X",1],["out",null,0],["bare",null,0]]' ? null : `joined ${JSON.stringify(got)}`;
      },
    },
    cases: [
      {
        id: "second-layer-in-another-crs",
        desc: "the basin in Web Mercator still contains the lon/lat gauge",
        inputB: { op: "vector.reproject", params: { "output-crs": "EPSG:3857" }, input: { vector: BASIN } },
        params: { predicate: "within" },
        expect: "ok",
        check: (o) => (JSON.stringify(o.geojson.features.map((f: any) => f.properties._matched)) === "[1,0,0]" ? null : `matched ${JSON.stringify(o.geojson.features.map((f: any) => f.properties._matched))}`),
      },
      {
        id: "a-multi-part-line-within",
        desc: "a creek of two parts within the basin matches (turf refused the pair, and it came out unmatched)",
        input: { vector: layer([{ type: "Feature", properties: { name: "creek" }, geometry: { type: "MultiLineString", coordinates: [[[0.1, 0.1], [0.2, 0.2]], [[0.3, 0.3], [0.4, 0.4]]] } }]) },
        params: { predicate: "within" },
        expect: "ok",
        check: (o) => (o.geojson.features[0].properties._matched === 1 && o.geojson.features[0].properties.basin === "X" ? null : `joined ${JSON.stringify(o.geojson.features[0].properties)}`),
      },
      {
        id: "a-property-both-layers-have",
        desc: "a basin layer with a name too: the gauge keeps its own name, the basin's is name_2, and the reply says so",
        inputB: { vector: layer([square(0, 0, 1, 1, { name: "Iowa River" })]) },
        params: { predicate: "within" },
        expect: "ok",
        check: (o) => {
          const p = o.geojson.features[0].properties;
          if (p.name !== "in" || p.name_2 !== "Iowa River") return `the gauge's properties are ${JSON.stringify(p)}`;
          return /Both layers have 'name'.*'name_2'/.test(o.text) ? null : `the reply doesn't say: ${o.text.slice(0, 200)}`;
        },
      },
    ],
  },
  {
    id: "vector.to-table",
    source: "containers/geo-transform/src/ops/layers.mjs toTable",
    consumes: "any vector layer (GeoJSON)",
    produces: "a table: a row per feature with its properties, and its coordinates if asked",
    params: [{ name: "geometry", type: "string", default: "none", allowed: ["none", "xy", "wkt"], example: "xy", wrongValue: "lonlat", misspelling: "coords" }],
    baseline: {
      input: { vector: GAUGES },
      params: {},
      check: (o) => (JSON.stringify(o.rows) === JSON.stringify([{ name: "in", v: 1 }, { name: "out", v: 2 }, { name: "bare", v: null }]) ? null : `rows: ${JSON.stringify(o.rows)}`),
    },
    cases: [
      {
        id: "xy-of-points-and-a-polygon",
        desc: "geometry xy: a point's coordinates, a polygon's centre of area",
        input: { vector: layer([point(0.5, 0.5, { name: "gauge" }), square(0, 0, 1, 1, { name: "basin" })]) },
        params: { geometry: "xy" },
        expect: "ok",
        check: (o) => (JSON.stringify((o.rows ?? []).map((r) => [r.name, r.x, r.y])) === JSON.stringify([["gauge", 0.5, 0.5], ["basin", 0.5, 0.5]]) ? null : `rows: ${JSON.stringify(o.rows)}`),
      },
      {
        id: "a-layer-and-back",
        desc: "a table made a layer (table.to-vector) and back: the same rows",
        input: { op: "table.to-vector", input: { table: [{ site: "A", lon: -91.5, lat: 41.6, q: 3 }] } },
        params: {},
        expect: "ok",
        check: (o) => (JSON.stringify(o.rows) === JSON.stringify([{ site: "A", lon: -91.5, lat: 41.6, q: 3 }]) ? null : `rows: ${JSON.stringify(o.rows)}`),
      },
    ],
  },
];
