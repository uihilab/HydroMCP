// The held-out query set for GDAL's algorithms in list_geo_ops's search (the
// rubric's G8 and L3). The queries, their answers and the reasons were written on 2026-10-07 by an
// agent that was given the listed ops (ids, what each takes and returns, and their summaries:
// GDAL's own one-line descriptions for its algorithms) and told not to open the repository. It
// did not see the keywords, the overlay or the search. Copied here as it came.
//
// Held out as geo-queries-heldout.ts was, until 2026-10-09: keywords were then written in the
// overlay (containers/geo-transform/src/gdal/overlay.mjs) for the ideas its thirteen misses asked
// for, so it is a tuning set since. Its score while held out: 31 of 44 found in the top five.
// geo-queries-heldout-3.ts is the held-out set now.

import type { GeoQuery } from "./geo-queries.ts";

export const GDAL_HELD_OUT: GeoQuery[] = [
  { query: "contuor lines from dem", must: ["gdal.raster.contour"], why: "isolines from elevation (misspelled)" },
  { query: "mosiac SRTM tiles into one DEM", must: ["gdal.raster.mosaic"], why: "merge DEM tiles (misspelled)" },
  { query: "interploate rain gauge totals onto a grid", must: ["gdal.vector.grid.invdist", "gdal.vector.grid.invdistnn", "gdal.vector.grid.linear", "gdal.vector.grid.nearest", "gdal.vector.grid.average"], why: "points to grid by interpolation (misspelled)" },
  { query: "IDW rainfall", must: ["gdal.vector.grid.invdist", "gdal.vector.grid.invdistnn"], why: "inverse distance weighting jargon" },
  { query: "burn stream network into a raster", must: ["gdal.vector.rasterize"], why: "vector lines to grid cells" },
  { query: "reclasify NLCD land cover codes", must: ["gdal.raster.reclassify"], why: "remap class values (misspelled)" },
  { query: "flood extent mask to polygons", must: ["gdal.raster.polygonize"], why: "raster regions to vector polygons" },
  { query: "distance from each cell to nearest river", must: ["gdal.raster.proximity"], why: "proximity map to target cells" },
  { query: "repair invalid catchment polygons", must: ["gdal.vector.make-valid"], why: "fix geometry validity" },
  { query: "find self-intersecting geometries in shapefile", must: ["gdal.vector.check-geometry"], why: "detect invalid geometries" },
  { query: "make points from latitude longitude columns", must: ["gdal.vector.make-point"], why: "point geometry from attribute fields" },
  { query: "query shapefile with SQL", must: ["gdal.vector.sql"], why: "SQL on a vector dataset" },
  { query: "slope map in percent", must: ["gdal.raster.slope"], why: "slope from DEM" },
  { query: "hillshade for terrain basemap", must: ["gdal.raster.hillshade"], why: "shaded relief" },
  { query: "which way do hillslopes face", must: ["gdal.raster.aspect", "raster.aspect"], why: "aspect from DEM, both ops" },
  { query: "fill holes in DEM no-data", must: ["gdal.raster.fill-nodata"], why: "interpolate nodata gaps" },
  { query: "remove speckle from classified raster", must: ["gdal.raster.sieve"], why: "drop small pixel clumps" },
  { query: "buffer streams by 100 m", must: ["gdal.vector.buffer", "vector.buffer"], why: "buffer geometries, both ops" },
  { query: "reproject DEM to UTM", must: ["gdal.raster.reproject", "raster.reproject"], why: "raster CRS change, both ops" },
  { query: "transform gauge layer to EPSG:4326", must: ["gdal.vector.reproject", "vector.reproject"], why: "vector CRS change, both ops" },
  { query: "clip DEM to watershed boundary", must: ["gdal.raster.clip", "raster.clipToPolygon"], why: "cut raster by polygon, both ops" },
  { query: "clip rivers to study area polygon", must: ["gdal.vector.clip", "vector.clip-to-polygon"], why: "cut vector by polygon, both ops" },
  { query: "average precipitation per subbasin polygon", must: ["gdal.raster.zonal-stats", "raster.zonalStats"], why: "zonal mean, both ops" },
  { query: "coarsen raster to half the pixels", must: ["gdal.raster.resize", "gdal.raster.reproject", "raster.reproject"], why: "resample to coarser grid" },
  { query: "elevation change between two DEM surveys", must: ["gdal.raster.calc", "raster.algebra"], why: "cell-by-cell difference of two rasters" },
  { query: "smooth DEM with moving window mean", must: ["gdal.raster.neighbors"], why: "focal statistics" },
  { query: "terrain ruggedness index", must: ["gdal.raster.tri"], why: "TRI from DEM" },
  { query: "topographic position index for valleys and ridges", must: ["gdal.raster.tpi"], why: "TPI landform map" },
  { query: "merge daily NetCDF files along time", must: ["gdal.mdim.mosaic"], why: "mosaic multidimensional datasets" },
  { query: "area visible from fire tower", must: ["gdal.raster.viewshed"], why: "line-of-sight visibility" },
  { query: "colorize DEM into RGB GeoTIFF", must: ["gdal.raster.color-map"], why: "single band to RGB raster via color map" },
  { query: "check subbasins for gaps and overlaps", must: ["gdal.vector.check-coverage"], why: "polygon coverage validity" },
  { query: "fix slivers between neighbouring catchments", must: ["gdal.vector.clean-coverage"], why: "make shared edges identical" },
  { query: "generalize river centerline", must: ["gdal.vector.simplify"], why: "simplify line geometry" },
  { query: "simplify HUC boundaries keeping shared edges", must: ["gdal.vector.simplify-coverage"], why: "coverage-aware simplification" },
  { query: "append several shapefiles into one layer", must: ["gdal.vector.concat"], why: "concatenate vector datasets" },
  { query: "split multipolygons into single parts", must: ["gdal.vector.explode-collections"], why: "explode multipart geometries" },
  { query: "convert packed integers using scale and offset", must: ["gdal.raster.unscale"], why: "apply scale/offset to stored values" },
  { query: "intersect soils and land use layers", must: ["gdal.vector.layer-algebra"], why: "overlay operation between two layers" },
  { query: "outline of valid data in satellite scene", must: ["gdal.raster.footprint"], why: "raster footprint polygon" },
  { query: "DEM CRS, resolution and nodata value", must: ["gdal.raster.info", "raster.info"], why: "raster metadata, both ops" },
  { query: "keep streams with order greater than 3", must: ["gdal.vector.filter", "vector.attribute-filter", "gdal.vector.sql"], why: "attribute filter on features" },
  { query: "stack monthly ET rasters into one multiband file", must: ["gdal.raster.stack"], why: "combine bands into multi-band output" },
  { query: "count wells per grid cell", must: ["gdal.vector.grid.count"], why: "point count grid" },
  { query: "simulate streamflow from rainfall", must: [], none: true, why: "needs a rainfall-runoff model" },
  { query: "fit flood frequency curve to annual peaks", must: [], none: true, why: "statistical analysis, not geoprocessing" },
  { query: "baseflow separation of hydrograph", must: [], none: true, why: "time-series analysis, no op" },
  { query: "route inflow hydrograph through reservoir", must: [], none: true, why: "needs a routing model" },
  { query: "download USGS discharge for a gauge", must: [], none: true, why: "data retrieval, not a geo op" },
  { query: "inundation depth for 100-year flood", must: [], none: true, why: "needs a hydraulic model" },
];
