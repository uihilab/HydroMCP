// The held-out query set for list_geo_ops's search, the third. The queries, their
// answers and the reasons were written on 2026-10-09 by an agent that was given one file, the
// 112 listed ops as list_geo_ops shows them (ids, what each takes and returns, summaries), and
// told not to open the repository. It did not see the keywords, the overlay or the search. It was
// written after the keywords of that day were, and is copied here as it came.
//
// Held out meant nothing in the search, the keywords or the overlay was changed because of a
// query here. That ended the same day: its misses were read before the ops' summaries were
// rewritten, so it is a tuning set since, and geo-queries-heldout-4.ts is the held-out set. Its
// scores while held out: 31 of 50 by keyword, 45 with the model. The first two sets (geo-queries-heldout.ts, geo-queries-gdal.ts) were held out
// until 2026-10-09 and are tuning sets since. Once a change is made for a query here, this one
// is too, and a new held-out set is needed to measure what a caller finds.

import type { GeoQuery } from "./geo-queries.ts";

export const HELD_OUT_3: GeoQuery[] = [
  { query: "deliniate the catchment upstream of my USGS gauge", must: ["raster.watershed"], why: "Misspelled 'delineate'. The area draining to an outlet point from a DEM is the watershed op." },
  { query: "Pits in my DEM are breaking the flow routing, how do I get rid of them?", must: ["raster.fillSinks"], why: "Question form. Removing closed depressions before routing is depression filling." },
  { query: "upstream contributing area grid", must: ["raster.flowAccumulation"], why: "Contributing area per cell is flow accumulation (cell count times cell area)." },
  { query: "which of its eight neighbours does each DEM cell drain into", must: ["raster.flowDirection"], why: "Plain-language description of a single-direction (eight-neighbour) flow direction grid." },
  { query: "pull the river channels out of a 10 m elevation model", must: ["raster.streamExtract"], why: "Deriving a channel network from a DEM by an accumulation threshold." },
  { query: "north-facing versus south-facing hillslopes for a snowmelt study", must: ["raster.aspect", "gdal.raster.aspect"], why: "The direction a slope faces is aspect; both the project op and GDAL's compute it." },
  { query: "steepness of every lidar DEM cell in percent rise", must: ["gdal.raster.slope"], why: "Slope from a DEM; only GDAL's op is listed for slope." },
  { query: "hilshade for a basemap", must: ["gdal.raster.hillshade"], why: "Misspelled 'hillshade'. Shaded relief from a DEM." },
  { query: "elevation isolines", must: ["gdal.raster.contour"], why: "Two-word query. Isolines of elevation are contour lines." },
  { query: "terrain rugedness", must: ["gdal.raster.tri", "gdal.raster.roughness"], why: "Misspelled 'ruggedness'. TRI is the direct answer; roughness is the closely related ruggedness measure." },
  { query: "What variables and forecast hours are inside this HRRR grib2?", must: ["raster.info", "gdal.mdim.info", "gdal.raster.info"], why: "Question form. Inspecting a gridded file's contents; the project's info op, GDAL's multidimensional info, and GDAL raster info (GRIB messages as bands) all report it." },
  { query: "soil moisture at my station's lat/lon for every hour in an ERA5-Land netcdf", must: ["raster.extractPoint"], why: "A series of one variable at a single location from a gridded file." },
  { query: "ds.sel(time='2019-03-14') precip slice saved as a geotiff", must: ["raster.extractGrid"], why: "xarray jargon for picking one time slice of a variable and writing it as a 2-D raster." },
  { query: "add up hourly MRMS rainfall grids over the three days of the flood", must: ["raster.aggregateGrid"], why: "Summing a variable across a span of times into one raster." },
  { query: "the zarr store is enormous and I only need 2 m temperature for March", must: ["raster.trim", "gdal.mdim.convert"], why: "Subsetting a gridded file by variable and time while keeping its format; GDAL's multidimensional convert can also subset arrays." },
  { query: "netcdf to zarr", must: ["gdal.mdim.convert"], why: "Format conversion between multidimensional formats." },
  { query: "join one-file-per-year Daymet netcdfs end to end along the time axis", must: ["gdal.mdim.mosaic"], why: "Concatenating multidimensional files along a dimension is a multidimensional mosaic." },
  { query: "Kelvin to Celcius on a land surface temperature raster", must: ["raster.bandMath", "gdal.raster.calc"], why: "Misspelled 'Celsius'. Subtracting a constant from every cell: the constant-arithmetic op or GDAL's raster calculator." },
  { query: "blank out everything in the DEM below 1500 m", must: ["raster.mask", "gdal.raster.calc", "gdal.raster.reclassify"], why: "Keeping cells in a value range and setting the rest to no-data; also expressible in the raster calculator or as a reclassification to no-data." },
  { query: "areal mean rainfall over the Cedar River watershed from a PRISM tif", must: ["raster.zonalStats", "gdal.raster.zonal-stats"], why: "Mean of a raster inside one polygon is zonal statistics; both ops do it." },
  { query: "Zonal Statistics as Table: mean SWE with one row per HUC12", must: ["gdal.raster.zonal-stats"], why: "ArcGIS tool name. Per-polygon statistics; the project's zonalStats treats all polygons as a single zone, so only GDAL's op gives a row per polygon." },
  { query: "crop the cropland data layer to my county shapfile", must: ["raster.clipToPolygon", "gdal.raster.clip"], why: "Misspelled 'shapefile'. Cutting a raster to a polygon boundary." },
  { query: "put a state plane DEM into UTM zone 15N", must: ["raster.reproject", "gdal.raster.reproject"], why: "Changing a raster's coordinate reference system." },
  { query: "coarsen a 30 m grid to 90 m cells", must: ["raster.reproject", "gdal.raster.reproject", "gdal.raster.resize"], why: "Resampling to a different cell size: the warp ops take a target size/resolution and GDAL resize changes pixel count over the same extent." },
  { query: "let me look at the flow accumulation result as an image", must: ["raster.render"], why: "Viewing a raster as a picture." },
  { query: "What's the elevation at 41.66, -91.53 in my DEM tif?", must: ["gdal.raster.pixel-info"], why: "Question form. Value of an ordinary raster at one location; the project's point extraction is described for GRIB/NetCDF/Zarr only." },
  { query: "patch the voids in an SRTM tile", must: ["gdal.raster.fill-nodata"], why: "Interpolating across missing-data holes in a raster." },
  { query: "stitch four adjacent 3DEP tiles into one seamless DEM", must: ["gdal.raster.mosaic"], why: "Merging neighbouring raster tiles into one." },
  { query: "Euclidean Distance tool: how far each cell is from the nearest stream cell", must: ["gdal.raster.proximity"], why: "ArcGIS tool name for a distance-to-nearest-target raster." },
  { query: "turn the inundation extent grid into a shapefile outline", must: ["gdal.raster.polygonize"], why: "Raster-to-polygon conversion of connected cells." },
  { query: "Did reprocessing change anything, i.e. are these two DEM tifs identical?", must: ["gdal.raster.compare"], why: "Question form. Checking two rasters for differences." },
  { query: "100 m riparian corridor on both sides of the creek centerlines", must: ["vector.buffer", "gdal.vector.buffer"], why: "A fixed-distance zone around line features." },
  { query: "merge all the HUC12 polygons that share a HUC8 code", must: ["vector.dissolve"], why: "Unioning polygons by a shared attribute. GDAL's dissolve is described as acting on multipart features, not across features, so it is not listed." },
  { query: "only the wells that fall inside the aquifer boundary", must: ["vector.clip-to-polygon", "gdal.vector.clip"], why: "Keeping features that lie within a polygon from another layer." },
  { query: "Which county is each monitoring well in?", must: ["vector.spatial-join"], why: "Question form. Attaching polygon attributes to the points that fall in them." },
  { query: "st_transform a NAD83 shapefile to WGS84", must: ["vector.reproject", "gdal.vector.reproject"], why: "R sf function name for changing a vector layer's CRS." },
  { query: "Select By Attributes: NHD reaches with stream order 3 or higher", must: ["vector.attribute-filter", "gdal.vector.filter", "gdal.vector.sql"], why: "ArcGIS tool name for keeping features by a property comparison; also a WHERE clause in GDAL's filter or SQL." },
  { query: "surface area in km2 of every lake polygon", must: ["gdal.vector.sql"], why: "Computing feature areas; the SQL op is the one described as giving ground area or length." },
  { query: "overlay soils and land use polygons to get HRUs, the intersection of both layers", must: ["gdal.vector.layer-algebra"], why: "Polygon-on-polygon overlay (intersection/union) between two layers." },
  { query: "polygon to raster for the lake polygons so they line up with my DEM grid", must: ["gdal.vector.rasterize"], why: "Converting vector geometries to raster cells." },
  { query: "lat and lon are flipped, my gauges plot off the coast of Antarctica", must: ["gdal.vector.swap-xy"], why: "Coordinate axis order is reversed and needs exchanging." },
  { query: "How many observation wells are within 10 km of each grid node?", must: ["gdal.vector.grid.count"], why: "Question form. A grid of point counts within a search radius." },
  { query: "convert a discharge column from cfs to m3/s", must: ["table.derive"], why: "A new column computed from an existing one and a constant." },
  { query: "df.groupby('site_no')['flow'].mean()", must: ["table.groupby-aggregate"], why: "pandas expression for a per-group average." },
  { query: "attach station name and drainage area to each flow record by site number", must: ["table.join"], why: "Key-based merge of two tables." },
  { query: "melt my wide gauge table into tidy format", must: ["table.unpivot"], why: "pandas/tidyverse jargon for wide-to-long reshaping." },
  { query: "points layer from a csv of station latitude and longitude", must: ["table.to-vector", "gdal.vector.make-point"], why: "Building point geometries from coordinate columns; GDAL's make-point does the same from attribute fields." },
  { query: "IDW interpolaton of rain gauge totals to a surface", must: ["gdal.vector.grid.invdist", "gdal.vector.grid.invdistnn"], why: "Misspelled 'interpolation'. Inverse distance weighting from scattered points; both IDW variants qualify." },
  { query: "give every cell the reading of its closest rain gauge", must: ["gdal.vector.grid.nearest"], why: "Nearest-neighbour gridding of point values (a rasterised Thiessen assignment)." },
  { query: "triangulate surveyed bathymetry soundings into a lake-bed raster", must: ["gdal.vector.grid.linear"], why: "TIN-based (triangulation) interpolation of scattered points onto a grid." },
  { query: "download daily streamflow for USGS site 05454500", must: [], none: true, why: "Data retrieval from a web service; the list has only geoprocessing ops." },
  { query: "flow duration curve from 30 years of daily discharge", must: [], none: true, why: "Time-series exceedance analysis; no listed op computes exceedance probabilities." },
  { query: "baseflow separation with the Lyne-Hollick filter", must: [], none: true, why: "Hydrograph time-series analysis, not a geoprocessing op." },
  { query: "What is the 100-year flood at my gauge from the annual peak series?", must: [], none: true, why: "Flood frequency analysis (distribution fitting); nothing in the list fits distributions." },
  { query: "calibrate a SWAT model for the Raccoon River", must: [], none: true, why: "Hydrologic modelling and calibration are outside the list." },
  { query: "Strahler order for every reach of the extracted network", must: [], none: true, why: "Stream ordering is not offered; the stream op only marks channel cells." },
  { query: "longest flow path and time of concentration for the basin", must: [], none: true, why: "No flow-length or travel-time op is in the list." },
  { query: "georeference a scanned floodplain map using ground control points", must: [], none: true, why: "No op assigns georeferencing from control points; reprojection needs an already georeferenced raster." },
  { query: "ordinary kriging of groundwater levels with a fitted variogram", must: [], none: true, why: "The gridding ops cover IDW, nearest, linear and moving-window metrics, but not kriging or variogram fitting." },
  { query: "Mann-Kendall trend test on annual precipitation totals", must: [], none: true, why: "Statistical trend testing on a time series; not a geoprocessing op." },
];
