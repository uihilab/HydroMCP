// GeoJSON metadata extraction for retrieve_data. When a source returns GeoJSON
// (e.g. api.weather.gov / met.no as application/geo+json), we store the file whole in
// the workspace and return only a compact, type-aware descriptor — feature count,
// geometry types, bounding box, CRS — so the agent can reason about it without the
// payload ever entering the model context. Full vector parsing (per-feature attribute
// extraction, GeoJSON→timeseries) is future work.

export interface GeojsonMeta {
  features: number;
  geometryTypes: string[];
  bbox?: [number, number, number, number]; // [minLon, minLat, maxLon, maxLat]
  crs?: string;
  /** The features' property names (the first 30, from the first 20 features). */
  properties: string[];
}

/** Duck-typed GeoJSON check: a FeatureCollection, a Feature, or a bare geometry. */
export function isGeojson(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object") return false;
  const t = (v as { type?: unknown }).type;
  return (
    t === "FeatureCollection" ||
    t === "Feature" ||
    t === "GeometryCollection" ||
    t === "Point" ||
    t === "MultiPoint" ||
    t === "LineString" ||
    t === "MultiLineString" ||
    t === "Polygon" ||
    t === "MultiPolygon"
  );
}

/** Recursively fold every [lon, lat] position under a coordinates value into the bbox. */
function foldCoords(coords: unknown, box: number[]): void {
  if (!Array.isArray(coords)) return;
  if (typeof coords[0] === "number" && typeof coords[1] === "number") {
    const [lon, lat] = coords as number[];
    if (lon < box[0]) box[0] = lon;
    if (lat < box[1]) box[1] = lat;
    if (lon > box[2]) box[2] = lon;
    if (lat > box[3]) box[3] = lat;
    return;
  }
  for (const c of coords) foldCoords(c, box);
}

/** Describe a GeoJSON value: feature count, distinct geometry types, bbox, CRS. */
export function describeGeojson(v: Record<string, unknown>): GeojsonMeta {
  const type = v.type as string;
  // Normalize to a list of geometry-bearing objects.
  const features: Array<Record<string, unknown>> =
    type === "FeatureCollection"
      ? ((v.features as Array<Record<string, unknown>>) ?? [])
      : type === "Feature"
        ? [v]
        : type === "GeometryCollection"
          ? ((v.geometries as Array<Record<string, unknown>>) ?? []).map((g) => ({ geometry: g }))
          : [{ geometry: v }]; // bare geometry

  const geometryTypes = new Set<string>();
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const f of features) {
    const geom = (f.geometry ?? f) as { type?: string; coordinates?: unknown } | null;
    if (geom?.type) geometryTypes.add(geom.type);
    if (geom?.coordinates !== undefined) foldCoords(geom.coordinates, box);
  }

  const meta: GeojsonMeta = {
    features: features.length,
    geometryTypes: [...geometryTypes].sort(),
    properties: [...new Set(features.slice(0, 20).flatMap((f) => Object.keys((f.properties as Record<string, unknown> | null) ?? {})))].slice(0, 30),
  };
  if (Number.isFinite(box[0])) meta.bbox = [box[0], box[1], box[2], box[3]];

  // Prefer a spec-provided bbox when present; carry legacy crs.properties.name if any.
  if (Array.isArray(v.bbox) && v.bbox.length >= 4) {
    const b = v.bbox as number[];
    meta.bbox = [b[0], b[1], b[b.length - 2], b[b.length - 1]];
  }
  const crs = (v.crs as { properties?: { name?: string } } | undefined)?.properties?.name;
  if (crs) meta.crs = crs;

  return meta;
}
