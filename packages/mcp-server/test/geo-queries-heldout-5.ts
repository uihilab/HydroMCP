// The held-out query set for list_geo_ops's search, the fifth. The queries, their
// answers and the reasons were written on 2026-10-09 by an agent that was given one file, the
// 112 listed ops as list_geo_ops shows them (ids, what each takes and returns, and the
// summaries), and told not to open the repository and not to reuse the summaries' wording. It
// did not see the keywords, the search or the earlier sets. It was written to measure the wider
// filler list of the word ranking (gateway/search.ts FILLER), which was drawn up from the fourth
// set's misses, and is copied here as it came.
//
// Held out means nothing in the search, the keywords or the summaries is changed because of a
// query here. The first four sets were each held out until a change was made for one of their
// queries (geo-queries-heldout.ts, geo-queries-gdal.ts, geo-queries-heldout-3.ts,
// geo-queries-heldout-4.ts). Once one is made for a query here, this one is a tuning set too,
// and a new held-out set is needed.

import type { GeoQuery } from "./geo-queries.ts";

export const HELD_OUT_5: GeoQuery[] = [
  { query: "pit removal before flow routing", must: ["raster.fillSinks"], why: "TauDEM/Whitebox term for filling DEM depressions so flow can be routed." },
  { query: "Which way does water run off each pixel of my elevation model?", must: ["raster.flowDirection"], why: "Asks for the per-cell drainage direction grid." },
  { query: "upslope area raster that I can threshold for channel heads", must: ["raster.flowAccumulation"], why: "Upslope area per cell is the flow accumulation grid; the user wants the grid itself, not the thresholded channels." },
  { query: "delinate the catchment above my stream gage at 41.66, -91.54", must: ["raster.watershed"], why: "Basin draining to an outlet point from a DEM (misspelt 'delineate')." },
  { query: "derive the drainage network from a lidar elevation model", must: ["raster.streamExtract"], why: "Channel cells derived from terrain." },
  { query: "separate north-facing from south-facing hillsides for a snowmelt study", must: ["raster.aspect", "gdal.raster.aspect"], why: "Needs the facing direction of each cell; both aspect ops give it." },
  { query: "How steep is the ground across my field site, as percent rise?", must: ["gdal.raster.slope"], why: "Steepness per cell in percent." },
  { query: "lines of equal groundwater head from a potentiometric surface grid", must: ["gdal.raster.contour"], why: "Isolines of any surface raster." },
  { query: "ncdump -h", must: ["gdal.mdim.info", "raster.info"], why: "NetCDF tool name for printing a file's header: dimensions, variables, attributes." },
  { query: "time series of 2 m air temperature at my farm's coordinates out of an ERA5-Land NetCDF", must: ["raster.extractPoint"], why: "One variable of a gridded file at a location over many time steps." },
  { query: "pull the 06Z rainfall field out of a GRIB2 forecast as a GeoTIFF over Iowa", must: ["raster.extractGrid"], why: "One variable, one time step, a box, written as an ordinary raster." },
  { query: "add up 72 hourly rain fields into one event accumulation map", must: ["raster.aggregateGrid"], why: "Sum over a range of time steps of a gridded file into one raster." },
  { query: "this CMIP6 file is 4 GB and I only want pr for 2050-2060 over the Missouri basin", must: ["raster.trim", "gdal.mdim.convert"], why: "Subset a big NetCDF to one variable, a time range and a region, staying NetCDF." },
  { query: "ncrcat my yearly Daymet files into one continuous record", must: ["gdal.mdim.mosaic"], why: "NCO term for concatenating NetCDF files along time." },
  { query: "my precip raster is in inches and I need millimetres", must: ["raster.bandMath", "gdal.raster.calc"], why: "Multiply every cell by a constant." },
  { query: "how much sediment did the reservoir gain: subtract the 1998 bathymetry grid from the 2022 one", must: ["raster.algebra", "gdal.raster.calc"], why: "Cell-by-cell subtraction of two rasters." },
  { query: "average impervious percent for every subcatchment polygon", must: ["gdal.raster.zonal-stats"], why: "A statistic per polygon; the project's own zonal op treats all polygons as a single zone, so only the GDAL one gives a row each." },
  { query: "blank out every cell lower than 2 m elevation", must: ["raster.mask"], why: "Keep cells in a value range and set the rest to no-data." },
  { query: "lump NLCD 41, 42 and 43 into a single forest value", must: ["gdal.raster.reclassify"], why: "Map sets of cell values to new class values." },
  { query: "cut the Landsat scene down to the reservoir shoreline polygon", must: ["raster.clipToPolygon", "gdal.raster.clip"], why: "Crop a raster to a polygon." },
  { query: "reporject my DEM from geographic coordinates into UTM zone 15N", must: ["raster.reproject", "gdal.raster.reproject"], why: "Warp a raster to another CRS (misspelt 'reproject')." },
  { query: "Extract Values to Points: soil moisture GeoTIFF at my sensor sites", must: ["gdal.raster.pixel-info"], why: "ArcGIS tool name for sampling a raster at the points of a layer; the gridded-file point op is for NetCDF/GRIB/Zarr, not a GeoTIFF." },
  { query: "hilshade of the upper basin", must: ["gdal.raster.hillshade"], why: "Illuminated terrain image from a DEM (misspelt 'hillshade')." },
  { query: "landform position from elevation: hilltops versus hollows", must: ["gdal.raster.tpi"], why: "Topographic position index separates high and low landforms relative to their surroundings." },
  { query: "What ground can a camera on a 10 m mast see from the dam crest?", must: ["gdal.raster.viewshed"], why: "Line-of-sight visibility from an observer point and height." },
  { query: "how far is every pixel from open water", must: ["gdal.raster.proximity"], why: "Distance raster to target cells." },
  { query: "salt-and-pepper pixels in my classified flood map", must: ["gdal.raster.sieve"], why: "Removing tiny isolated regions from a classified raster." },
  { query: "lidar tile has missing pixels over the pond, interpolate across them", must: ["gdal.raster.fill-nodata"], why: "Interpolating over no-data cells from their surroundings." },
  { query: "outline of my delineated catchment grid as a shapefile", must: ["gdal.raster.polygonize"], why: "Raster regions converted to polygons; the catchment grid is a 0/1 mask, so the valid-data footprint op would outline the whole grid instead." },
  { query: "MODIS LST comes as integers with a scale_factor and add_offset, I want the real temperatures", must: ["gdal.raster.unscale"], why: "Apply the stored scale and offset to packed values." },
  { query: "low-pass filter a noisy bathymetry grid", must: ["gdal.raster.neighbors"], why: "Moving-window (kernel) smoothing." },
  { query: "100 m riparian corridor either side of the creek lines", must: ["vector.buffer", "gdal.vector.buffer"], why: "Area within a distance of line features; the project's op takes metres directly, GDAL's works in CRS units." },
  { query: "disolve HUC12s into HUC8s", must: ["vector.dissolve"], why: "Merge neighbouring polygons by a shared attribute (misspelt 'dissolve'); GDAL's dissolve does not merge separate features." },
  { query: "Which county is each monitoring well in?", must: ["vector.spatial-join"], why: "Point-in-polygon attribute transfer." },
  { query: "only the road segments that fall inside the 100-year floodplain polygon", must: ["vector.clip-to-polygon", "gdal.vector.clip", "gdal.vector.layer-algebra"], why: "Cut one layer to the polygons of another; the overlay op's clip/intersection does it too." },
  { query: "take the lake polygons out of the basin polygon", must: ["gdal.vector.layer-algebra"], why: "Polygon difference between two layers." },
  { query: "shapefile throws a TopologyException every time I overlay it", must: ["gdal.vector.make-valid"], why: "GEOS error caused by invalid geometry; the fix is to repair the geometries." },
  { query: "multipart to singlepart on the lakes layer", must: ["gdal.vector.explode-collections"], why: "ArcGIS/QGIS tool name for one feature per part." },
  { query: "my stations plot off the coast of Antarctica, I think lat and long got flipped", must: ["gdal.vector.swap-xy"], why: "Coordinate axes in the wrong order." },
  { query: "turn land use polygons into a grid with the LU code as the cell value", must: ["gdal.vector.rasterize"], why: "Burn a field of polygon features into raster cells." },
  { query: "keep just the dams taller than 15 m from the national inventory layer", must: ["vector.attribute-filter", "gdal.vector.filter", "gdal.vector.sql"], why: "Select features by a comparison on an attribute; all three can do it." },
  { query: "count how many samples each lab analysed and their median turbidity", must: ["table.groupby-aggregate"], why: "Per-group count and median of a table." },
  { query: "pd.melt the spreadsheet where each gauge has its own column", must: ["table.unpivot"], why: "pandas term for folding many value columns into key/value rows." },
  { query: "attach the lab results to the field sample sheet by sample ID", must: ["table.join"], why: "Key-column join of two tables." },
  { query: "I have a spreadsheet of borehole eastings and northings and want them on the map as points", must: ["table.to-vector"], why: "Point layer from coordinate columns of a table; GDAL's make-point works on an existing layer's fields, not a table." },
  { query: "throw out repeated records in the sample log", must: ["table.dedupe"], why: "Remove duplicated rows." },
  { query: "interpolte water table depth measured at 40 wells into a continuous surface", must: ["gdal.vector.grid.invdist", "gdal.vector.grid.invdistnn", "gdal.vector.grid.linear", "gdal.vector.grid.average"], why: "Scattered point values to a raster surface; IDW, triangulation and moving average all give a surface (misspelt 'interpolate'). Nearest-neighbour is left out because it gives steps, not a continuous surface." },
  { query: "rainfall map with no blending between stations, each spot just takes whichever station is nearest", must: ["gdal.vector.grid.nearest"], why: "Nearest-neighbour gridding of point values." },
  { query: "Where are my observation wells too sparse to trust the map?", must: ["gdal.vector.grid.average-distance", "gdal.vector.grid.average-distance-points", "gdal.vector.grid.count"], why: "A grid of how far away or how few the data points are shows where coverage is thin." },
  { query: "heat map of septic systems per neighbourhood from their point locations", must: ["gdal.vector.grid.count"], why: "Number of points around each cell as a density raster." },
  { query: "ordinary krigging of groundwater levels with a fitted variogram", must: [], none: true, why: "Kriging is not among the gridding methods listed (only IDW, triangulation, nearest, moving-window metrics)." },
  { query: "Log-Pearson III flood frequency curve from annual peak flows", must: [], none: true, why: "Statistical frequency analysis of a time series, not a geoprocessing op." },
  { query: "Can you fetch the 3DEP 10 m DEM for Johnson County, Iowa?", must: [], none: true, why: "Data download; every listed op works on data already held." },
  { query: "baseflow separation of a daily streamflow record", must: [], none: true, why: "Hydrograph time-series analysis, not in the list." },
  { query: "simulate flood depths for the 100-year discharge with a 2D hydraulic model", must: [], none: true, why: "Hydraulic modelling; no op simulates flow." },
  { query: "Strahler stream order for each reach of the network", must: [], none: true, why: "No stream-ordering op is listed; channel extraction gives cells without orders." },
  { query: "longest flow path and time of concentration for the basin", must: [], none: true, why: "No flow-length or travel-time op is listed." },
  { query: "georeference a scanned 1950s paper soil map using control points", must: [], none: true, why: "No op assigns georeferencing from ground control points; the warp ops need an already georeferenced raster." },
  { query: "supervised land cover classification of Sentinel-2 with a random forest", must: [], none: true, why: "Image classification / machine learning is not in the list; reclassify only remaps existing values." },
  { query: "geocode the street addresses of well permit holders", must: [], none: true, why: "Address geocoding is not in the list; the point-making ops need coordinates already." },
];
