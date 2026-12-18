// The tuning query set for list_geo_ops's search: the task phrases tried in the
// audit of 2026-10-06, when 12 of 28 found nothing, and a few more written with the keywords.
// The keywords (containers/geo-transform/src/ops/meta.mjs) may be changed because of a query
// here. The set that measures what a caller finds is geo-queries-heldout.ts.

export interface GeoQuery {
  query: string;
  /** Op ids, any one of which answers the query. */
  must: string[];
  /** No listed op does this: the right result is nothing. */
  none?: boolean;
  why?: string;
}

export const QUERIES: GeoQuery[] = [
  { query: "delineate a catchment", must: ["raster.watershed"] },
  { query: "watershed", must: ["raster.watershed"] },
  { query: "drainage basin", must: ["raster.watershed"] },
  { query: "basin average rainfall", must: ["raster.zonalStats"] },
  { query: "mean precipitation over a polygon", must: ["raster.zonalStats"] },
  { query: "zonal statistics", must: ["raster.zonalStats"] },
  { query: "clip raster to basin", must: ["raster.clipToPolygon"] },
  { query: "crop", must: ["raster.clipToPolygon"] },
  { query: "slope", must: ["gdal.raster.slope"] },
  { query: "steepness", must: ["gdal.raster.slope"] },
  { query: "resample", must: ["raster.reproject"] },
  { query: "regrid", must: ["raster.reproject"] },
  { query: "change projection", must: ["raster.reproject", "vector.reproject"] },
  { query: "netcdf", must: ["raster.extractGrid", "raster.extractPoint", "raster.info", "raster.trim"] },
  { query: "grib", must: ["raster.extractGrid", "raster.extractPoint", "raster.info", "raster.trim"] },
  { query: "plot a raster", must: ["raster.render"] },
  { query: "map image", must: ["raster.render"] },
  { query: "stream network", must: ["raster.streamExtract"] },
  { query: "rivers", must: ["raster.streamExtract"] },
  { query: "join two tables", must: ["table.join"] },
  { query: "merge", must: ["table.join", "vector.dissolve"] },
  { query: "group by", must: ["table.groupby-aggregate"] },
  { query: "polygon from raster", must: ["gdal.raster.polygonize"] },
  { query: "outline", must: ["gdal.raster.polygonize"] },
  { query: "nearest", must: ["gdal.vector.grid.nearest"], why: "GDAL's nearest-neighbour grid (2026-10-07; before GDAL's algorithms no op answered)" },
  { query: "distance", must: [], none: true, why: "no distance op; a buffer is not a distance" },
  { query: "fill depressions", must: ["raster.fillSinks"] },
  { query: "hillshade", must: ["gdal.raster.hillshade"] },
  { query: "which basin is each gauge in", must: ["vector.spatial-join"] },
  { query: "convert a DEM from feet to metres", must: ["raster.bandMath"] },
  { query: "area above 500 m as a polygon", must: ["raster.mask", "gdal.raster.polygonize"] },
  { query: "sort by flow descending", must: ["table.sort"] },
  { query: "gauges inside the basin", must: ["vector.clip-to-polygon", "vector.spatial-join"] },
  { query: "mean flow per site", must: ["table.groupby-aggregate"] },
  { query: "difference of two rasters", must: ["raster.algebra"] },
  // One for each listed op no other query asked for (the rubric's G8, 2026-10-07).
  { query: "cut rows and columns out of a raster", must: ["raster.clipToPixelWindow"] },
  { query: "gauges within a lat lon box", must: ["vector.clip-to-bbox"] },
  { query: "keep only some columns", must: ["table.select"] },
  { query: "rename a column", must: ["table.rename"] },
  { query: "first rows of a table", must: ["table.head"] },
  { query: "convert NetCDF to Zarr", must: ["gdal.mdim.convert"] },
  { query: "dimensions and arrays of a NetCDF file", must: ["gdal.mdim.info", "raster.info"] },
  { query: "raster cells as points", must: ["gdal.raster.as-features"] },
  { query: "are two rasters identical", must: ["gdal.raster.compare"] },
  { query: "value of a raster at a point", must: ["gdal.raster.pixel-info"] },
  { query: "rescale raster values to 0-255", must: ["gdal.raster.scale"] },
  { query: "pick one band of a multiband raster", must: ["gdal.raster.select"] },
  { query: "convert raster to integer", must: ["gdal.raster.set-type"] },
  { query: "combine features into a multipolygon", must: ["gdal.vector.combine"] },
  { query: "concave hull of points", must: ["gdal.vector.concave-hull"] },
  { query: "convex hull of gauges", must: ["gdal.vector.convex-hull"] },
  { query: "merge multipart features", must: ["gdal.vector.dissolve", "vector.dissolve"] },
  { query: "field names and types of a layer", must: ["gdal.vector.export-schema", "gdal.vector.info"] },
  { query: "distance to rain gauges grid", must: ["gdal.vector.grid.average-distance", "gdal.vector.grid.average-distance-points"] },
  { query: "spacing between gauges grid", must: ["gdal.vector.grid.average-distance-points", "gdal.vector.grid.average-distance"] },
  { query: "highest gauge value within a radius", must: ["gdal.vector.grid.maximum"] },
  { query: "lowest gauge value within a radius", must: ["gdal.vector.grid.minimum"] },
  { query: "range of gauge values within a radius", must: ["gdal.vector.grid.range"] },
  { query: "what is in a vector layer", must: ["gdal.vector.info"] },
  { query: "densify a polygon boundary", must: ["gdal.vector.segmentize"] },
  { query: "drop attribute fields", must: ["gdal.vector.select"] },
  { query: "change a field from text to number", must: ["gdal.vector.set-field-type"] },
  { query: "polygons to multipolygons", must: ["gdal.vector.set-geom-type"] },
  { query: "latitude and longitude swapped", must: ["gdal.vector.swap-xy"] },
  // Searched by Sonnet and Haiku in the model evaluation of 2026-10-08, which then measured
  // areas and lengths in run_hydrolang_code.
  { query: "area", must: ["gdal.vector.sql"] },
  { query: "polygon area", must: ["gdal.vector.sql"] },
  { query: "area calculate polygon", must: ["gdal.vector.sql"] },
  { query: "area of polygon", must: ["gdal.vector.sql"] },
  { query: "length of lines", must: ["gdal.vector.sql"] },
  { query: "total stream length in km", must: ["gdal.vector.sql"] },
  // Sonnet's searches in T11 (stations to an IDW grid), when no op made a table into points.
  { query: "table to vector points from csv", must: ["table.to-vector"] },
  { query: "create vector layer from table lon lat points geometry", must: ["table.to-vector"] },
  { query: "csv to vector convert geojson", must: ["table.to-vector"] },
  { query: "weather stations to points", must: ["table.to-vector"] },
  { query: "attribute table of a layer", must: ["vector.to-table"] },
];
