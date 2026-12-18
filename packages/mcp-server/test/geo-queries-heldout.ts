// The held-out query set for list_geo_ops's search. The queries, their answers
// and the reasons were written on 2026-10-06 by an agent that was given the list of ops (ids,
// summaries, what each takes and returns) and told not to open the repository. It did not see
// the keywords or the search. The set was first read after the keywords
// (containers/geo-transform/src/ops/meta.mjs) were written, and is copied here as it came.
//
// Held out meant nothing in the search or the keywords was changed because of a query here. On
// 2026-10-09 that ended: keywords were written for the ideas its ten misses asked for, and an
// op's one-word keyword is now found misspelt. So this is a tuning set like
// geo-queries.ts since then, and geo-queries-heldout-3.ts is the set that measures what a caller
// finds. Its score while held out: 34 of 44 found in the top five.

import type { GeoQuery } from "./geo-queries.ts";

export const HELD_OUT: GeoQuery[] = [
  { query: "delineate catchment above a gauge", must: ["raster.watershed"], why: "delineation of the area draining to a point" },
  { query: "basin boundary draining to an outlet", must: ["raster.watershed"], why: "delineation phrased as the goal, with outlet instead of pour point" },
  { query: "watershd delineation", must: ["raster.watershed"], why: "obvious word, misspelled" },
  { query: "remove pits from elevation model", must: ["raster.fillSinks"], why: "pits are sinks/depressions in a DEM" },
  { query: "which way water drains from each cell", must: ["raster.flowDirection"], why: "flow direction described without the term" },
  { query: "flow accumulation from DEM", must: ["raster.flowAccumulation"], why: "obvious wording" },
  { query: "river channels from elevation data", must: ["raster.streamExtract"], why: "stream network derived from a DEM" },
  { query: "terrain steepness", must: ["gdal.raster.slope"], why: "steepness is slope" },
  { query: "north or south facing hillsides", must: ["raster.aspect"], why: "facing direction is aspect" },
  { query: "shaded relief", must: ["gdal.raster.hillshade"], why: "shaded relief is a hillshade" },
  { query: "terrain ruggedness", must: ["gdal.raster.tri", "gdal.raster.roughness"], why: "ruggedness index, with roughness a near-equivalent measure" },
  { query: "crop rainfall grid to basin boundary", must: ["raster.clipToPolygon"], why: "raster cut to a polygon" },
  { query: "rivers inside the watershed polygon", must: ["vector.clip-to-polygon"], why: "vector features cut to a polygon layer" },
  { query: "areal mean rainfall over catchment", must: ["raster.zonalStats"], why: "mean of a raster within a polygon" },
  { query: "average elevation within a polygon", must: ["raster.zonalStats"], why: "zonal mean of a DEM" },
  { query: "zonal statistcs", must: ["raster.zonalStats"], why: "obvious term, misspelled" },
  { query: "reporject to UTM", must: ["raster.reproject", "vector.reproject"], why: "CRS change, data type not stated, misspelled" },
  { query: "match rainfall grid to DEM resolution", must: ["raster.reproject"], why: "regridding one raster onto another's grid" },
  { query: "elevation band between 1000 and 2000 m", must: ["raster.mask"], why: "keep the cells within a value range" },
  { query: "Kelvin to Celsius temperature grid", must: ["raster.bandMath"], why: "unit conversion by a constant on every cell" },
  { query: "subtract one raster from another", must: ["raster.algebra"], why: "cell-by-cell operation on two rasters" },
  { query: "polygonize", must: ["gdal.raster.polygonize"], why: "raster to polygons, GDAL's word for it" },
  { query: "what variables are in this NetCDF", must: ["raster.info"], why: "metadata and variable list of a gridded file" },
  { query: "time series at lat lon from NetCDF", must: ["raster.extractPoint"], why: "point extraction from a gridded dataset" },
  { query: "cut GRIB to a bounding box", must: ["raster.extractGrid", "raster.trim"], why: "bbox subset of a gridded file, as a GeoTIFF or in the same format" },
  { query: "storm total grid from hourly NetCDF", must: ["raster.aggregateGrid"], why: "sum over a time range into one grid" },
  { query: "view raster as image", must: ["raster.render"], why: "raster drawn as a colored PNG" },
  { query: "area within 500 m of a river", must: ["vector.buffer"], why: "buffer by a distance" },
  { query: "merge subbasins into one polygon", must: ["vector.dissolve"], why: "merging polygons is a dissolve" },
  { query: "centre point of each basin", must: ["vector.centroid"], why: "centroid of each feature" },
  { query: "tag stations with their subbasin name", must: ["vector.spatial-join"], why: "properties taken from the polygon each point lies in" },
  { query: "select polygons by attribute value", must: ["vector.attribute-filter"], why: "features kept by a property comparison" },
  { query: "rows where discharge exceeds a threshold", must: ["table.filter"], why: "rows kept by a column comparison" },
  { query: "remove repeated records", must: ["table.dedupe"], why: "repeated records are duplicate rows" },
  { query: "monthly average discharge by gauge", must: ["table.groupby-aggregate"], why: "mean per group" },
  { query: "count observations in each year", must: ["table.groupby-aggregate"], why: "count per group" },
  { query: "attach site metadata to flow records", must: ["table.join"], why: "each row gains the matching row's columns from a second table" },
  { query: "merge two tables on station id", must: ["table.join"], why: "join on a key column, called merge" },
  { query: "cfs to cms in new column", must: ["table.derive"], why: "a column computed from a column and a number" },
  { query: "spread stations into separate columns", must: ["table.pivot"], why: "long to wide" },
  { query: "melt wide table into long format", must: ["table.unpivot"], why: "wide to long, the pandas word for it" },
  { query: "rank flows from highest to lowest", must: ["table.sort"], why: "ordering rows by a column" },
  { query: "interpolate rain gauges to a grid", must: ["gdal.vector.grid.invdist", "gdal.vector.grid.invdistnn", "gdal.vector.grid.linear", "gdal.vector.grid.nearest", "gdal.vector.grid.average"], why: "GDAL's grid interpolators (2026-10-09; written when no op interpolated points, and scored as answered by none until then)" },
  { query: "Thiessen polygons around stations", must: [], none: true, why: "no Voronoi/Thiessen op in the list" },
  { query: "Strahler stream order", must: [], none: true, why: "streams are extracted but not ordered" },
  { query: "mosaic DEM tiles together", must: ["gdal.raster.mosaic"], why: "GDAL's raster mosaic (2026-10-07; before GDAL's algorithms no op merged rasters)" },
  { query: "flow duration curve", must: [], none: true, why: "a hydrologic analysis, not a table or geo op in the list" },
  { query: "convert shapefile to GeoJSON", must: [], none: true, why: "no format conversion op in the list" },
  { query: "distance to nearest stream raster", must: ["gdal.raster.proximity"], why: "GDAL's proximity (2026-10-07; before GDAL's algorithms no op made a distance raster)" },
  { query: "longest flow path length", must: [], none: true, why: "no flow path or length measurement op in the list" },
];
