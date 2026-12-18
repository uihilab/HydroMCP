// The held-out query set for list_geo_ops's search, the fourth. The queries, their
// answers and the reasons were written on 2026-10-09 by an agent that was given one file, the
// 112 listed ops as list_geo_ops shows them (ids, what each takes and returns, and the summaries
// as rewritten that day), and told not to open the repository and not to reuse the summaries'
// wording. It did not see the keywords or the search. It was written after the summaries, the
// keywords and the word ranking were, and is copied here as it came.
//
// Held out meant nothing in the search, the keywords or the summaries was changed because of a
// query here. That ended the same day: the word ranking's filler list (gateway/search.ts FILLER)
// was drawn up from its misses, so it is a tuning set since, and geo-queries-heldout-5.ts is the
// held-out set. Its scores while held out: 18 of 50 by keyword phrases, 36 with the shared
// words (and 42 with an embedding model, since taken out).

import type { GeoQuery } from "./geo-queries.ts";

export const HELD_OUT_4: GeoQuery[] = [
  { query: "Are the hillslopes in my basin mostly north-facing or south-facing?", must: ["raster.aspect", "gdal.raster.aspect"], why: "Slope orientation per cell is aspect; both the project's op and GDAL's compute it from a DEM." },
  { query: "percent rise of the ground surface from a 10 m elevation grid", must: ["gdal.raster.slope"], why: "Percent rise is slope steepness derived from a DEM." },
  { query: "pit removal", must: ["raster.fillSinks"], why: "TauDEM's name for filling closed depressions in a DEM before flow routing." },
  { query: "catchement upstream of a stream gage from elevation data", must: ["raster.watershed"], why: "Basin delineation above an outlet point from a DEM (misspelled 'catchment')." },
  { query: "upslope area grid to build a topographic wetness index", must: ["raster.flowAccumulation"], why: "Upslope (contributing) area per cell is flow accumulation." },
  { query: "d8 pointer grid", must: ["raster.flowDirection"], why: "WhiteboxTools' term for the D8 flow direction raster." },
  { query: "Where would the creeks run if all I have is an elevation model?", must: ["raster.streamExtract"], why: "Deriving channel cells from a DEM by an accumulation threshold." },
  { query: "make the topography look three-dimensional behind my study area map", must: ["gdal.raster.hillshade"], why: "An illuminated-terrain backdrop is a hillshade." },
  { query: "terrain rugedness", must: ["gdal.raster.tri", "gdal.raster.roughness"], why: "Ruggedness of a DEM (misspelled): TRI, and the closely related roughness measure." },
  { query: "topo lines every 5 m from a bare-earth DTM", must: ["gdal.raster.contour"], why: "Elevation isolines at a fixed spacing." },
  { query: "ncdump -h equivalent for a CMIP6 file", must: ["gdal.mdim.info", "raster.info"], why: "Header dump of a NetCDF: its variables, dimensions and attributes." },
  { query: "hourly soil moisture at my field site's lat/lon out of an ERA5-Land zarr store", must: ["raster.extractPoint"], why: "A variable's values through time at one location of a gridded file." },
  { query: "save forecast hour 18 of 2 m temperature from a GFS grib as a tif", must: ["raster.extractGrid"], why: "One variable at one time step of a gridded file written out as a GeoTIFF." },
  { query: "average of daily tmax across all of July from a gridMET netcdf, as one map", must: ["raster.aggregateGrid"], why: "Reducing a variable over many time steps to a single per-cell mean raster." },
  { query: "this HRRR file is enormous and I only need two fields for the first six hours", must: ["raster.trim"], why: "Cutting a GRIB down to chosen variables and time steps, same format but smaller." },
  { query: "decimate a big netcdf along lat and lon, taking one grid point in four", must: ["gdal.mdim.convert"], why: "Subsampling a multidimensional file along its axes." },
  { query: "glue 40 yearly Daymet .nc files into a single continuous file", must: ["gdal.mdim.mosaic"], why: "Concatenating NetCDF files along the time dimension." },
  { query: "rainfall grid is in inches, need millimetres", must: ["raster.bandMath", "gdal.raster.calc"], why: "Multiplying every cell by a constant (25.4)." },
  { query: "divide the actual ET raster by the potential ET raster", must: ["raster.algebra", "gdal.raster.calc"], why: "Cell-by-cell arithmetic between two rasters." },
  { query: "SetNull everything under 0 m in a coastal DEM", must: ["raster.mask"], why: "ArcGIS SetNull: cells outside a value range become no-data." },
  { query: "bin curve numbers into low, medium and high runoff potential", must: ["gdal.raster.reclassify"], why: "Mapping value ranges of a raster to class codes." },
  { query: "What is the average imperviousness inside the city limits?", must: ["raster.zonalStats", "gdal.raster.zonal-stats"], why: "Mean of a raster over a polygon zone." },
  { query: "extract values to points: ksat raster at my soil sampling sites", must: ["gdal.raster.pixel-info"], why: "ArcGIS Extract Values to Points: reading a raster's value at each point of a layer." },
  { query: "patch the blank pixels left after masking out clouds", must: ["gdal.raster.fill-nodata"], why: "Filling no-data holes in a raster from surrounding values." },
  { query: "salt-and-pepper noise in my flood extent classification", must: ["gdal.raster.sieve"], why: "Removing tiny isolated clumps of cells from a classified raster." },
  { query: "vectorize wetland pixels", must: ["gdal.raster.polygonize"], why: "Converting raster regions of equal value into polygons." },
  { query: "mosiac four 3DEP quads into one seamless grid", must: ["gdal.raster.mosaic"], why: "Joining neighbouring raster tiles into one raster (misspelled 'mosaic')." },
  { query: "go from 10 m cells to 30 m cells", must: ["gdal.raster.resize", "gdal.raster.reproject", "raster.reproject"], why: "Resampling a raster to a coarser resolution; resize does it directly, the warp ops can also set an output resolution or size." },
  { query: "clp PRISM normals to the basin boundry shapefile", must: ["raster.clipToPolygon", "gdal.raster.clip"], why: "Cutting a raster to a polygon outline (misspelled 'clip' and 'boundary')." },
  { query: "Can I just see what this raster looks like?", must: ["raster.render"], why: "Drawing a raster as a picture for a quick look." },
  { query: "100 ft riparian setback zone along every creek", must: ["vector.buffer", "gdal.vector.buffer"], why: "A zone within a fixed distance of line features is a buffer." },
  { query: "roll HUC12 units up to HUC8 using their HUC8 attribute", must: ["vector.dissolve"], why: "Merging polygons that share an attribute value into one polygon each." },
  { query: "only the dams taller than 15 m", must: ["vector.attribute-filter", "gdal.vector.filter", "gdal.vector.sql"], why: "Selecting features by a comparison on an attribute." },
  { query: "cut the road network down to the floodplain polygon", must: ["vector.clip-to-polygon", "gdal.vector.clip", "gdal.vector.layer-algebra"], why: "Clipping one vector layer by a polygon of another layer." },
  { query: "Which aquifer does each monitoring well sit in?", must: ["vector.spatial-join"], why: "Point-in-polygon attribute transfer: each point gains the attributes of the polygon containing it." },
  { query: "reporject shapefile from state plane feet to WGS84", must: ["vector.reproject", "gdal.vector.reproject"], why: "Transforming a vector layer's coordinates to another CRS (misspelled 'reproject')." },
  { query: "Erase the lake polygons from my subbasin layer", must: ["gdal.vector.layer-algebra"], why: "ArcGIS Erase is the overlay difference of two layers." },
  { query: "tool keeps rejecting my basin layer because of bow-tie polygons", must: ["gdal.vector.make-valid"], why: "Bow-ties are self-intersecting rings; the layer needs its geometries repaired." },
  { query: "my subbasin polygons don't quite meet along their shared borders", must: ["gdal.vector.check-coverage", "gdal.vector.clean-coverage"], why: "Gaps/overlaps between polygons that should tile an area: one op finds them, the other repairs them." },
  { query: "my station points plot in the wrong place, looks like lat and long got switched round", must: ["gdal.vector.swap-xy"], why: "Coordinates stored in the wrong axis order need x and y exchanged." },
  { query: "convert SSURGO polygons to 30 m cells carrying the hydrologic soil group", must: ["gdal.vector.rasterize"], why: "Burning polygon attribute values into a raster." },
  { query: "in my lab results spreadsheet, keep only the samples with turbidity above 50 NTU", must: ["table.filter"], why: "Row selection in a table by a comparison on a column." },
  { query: "median nitrate for each sampling site", must: ["table.groupby-aggregate"], why: "Group rows by site and reduce each group to a median." },
  { query: "add each well's depth from the site list onto my water level readings, matching on well id", must: ["table.join"], why: "Joining two tables on a key column." },
  { query: "pd.melt a spreadsheet with one column per month", must: ["table.unpivot"], why: "pandas melt is wide-to-long reshaping." },
  { query: "spreadsheet of rain gauges with latitude and longitude columns, put them on the map", must: ["table.to-vector"], why: "Making a point layer from a table's coordinate columns." },
  { query: "groundwater levels measured at scattered wells, need a continuous surface", must: ["gdal.vector.grid.invdist", "gdal.vector.grid.invdistnn", "gdal.vector.grid.linear", "gdal.vector.grid.average"], why: "Interpolating point observations to a raster; IDW, nearest-neighbours IDW, triangulation and moving average all produce such a surface." },
  { query: "voroni map of precip stations", must: ["gdal.vector.grid.nearest"], why: "Voronoi/Thiessen assignment (misspelled): each cell takes its closest station's value." },
  { query: "lake bed surface from sonar soundings using Delaunay triangles", must: ["gdal.vector.grid.linear"], why: "Triangulation-based linear interpolation of points to a raster." },
  { query: "Where are my weather stations too far apart to trust the rainfall map?", must: ["gdal.vector.grid.average-distance", "gdal.vector.grid.average-distance-points", "gdal.vector.grid.count"], why: "Mapping station spacing or density: distance to nearby points, spacing between them, or the count within a radius." },
  { query: "How do I fit a Log-Pearson Type III curve to annual peak flows?", must: [], none: true, why: "Flood frequency analysis is statistical time-series work; no listed op fits distributions." },
  { query: "download USGS daily discharge for gauge 05454500", must: [], none: true, why: "Data retrieval from a web service; the list only transforms data already held." },
  { query: "baseflow separation with a digital filter", must: [], none: true, why: "Hydrograph time-series analysis, not a geoprocessing or table-reshaping op in the list." },
  { query: "simulate the runoff hydrograph for a 100-year 24-hour design storm", must: [], none: true, why: "Rainfall-runoff modelling; no listed op runs a hydrologic model." },
  { query: "height above nearest drainage raster for flood mapping", must: [], none: true, why: "HAND is not in the list; no single op computes elevation relative to the downstream channel cell." },
  { query: "Strahler stream order", must: [], none: true, why: "Stream ordering of a channel network is not offered; the list stops at extracting stream cells." },
  { query: "ordinary kriging of rainfall with a fitted variogram", must: [], none: true, why: "The points-to-grid ops are IDW, triangulation, nearest and moving-window metrics; there is no kriging or variogram fitting." },
  { query: "Mann-Kendall trend test on annual precipitation totals", must: [], none: true, why: "A statistical trend test on a time series; not in the list." },
  { query: "georeference a scanned paper floodplain map using ground control points", must: [], none: true, why: "Georeferencing an unreferenced image with GCPs is not among the listed ops." },
  { query: "fill gaps in a daily flow record using a neighbouring gauge", must: [], none: true, why: "Time-series gap filling by regression; the list's fill op works on raster no-data cells, not on records." },
];
