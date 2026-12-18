// GDAL's algorithms as a caller meets them. Each `gdal.<group>.<name>` op is
// relayed: the call goes to GDAL's own algorithm unchanged, with GDAL's argument names, and what
// GDAL says of its arguments is what describe_geo_op shows (src/gdal, generated from GDAL's
// catalog of itself, is not edited for this). What the relay adds is the one line the op is
// listed by, written here by hand for a caller with a task, and words it is found by.
//
// GDAL's own line says what the algorithm is in GDAL's words ("Clip a raster dataset", "Perform
// raster algebra"), and a task is not asked in those: searched by their words alone, the lines
// found 17 of 50 held-out queries. Each summary here says what the op does to what, gives a use
// in hydrology, and names the op of ours a caller might want instead. Every statement in one
// was checked against GDAL's catalog or the overlay's pitfalls, which were seen by running.
// GDAL's line is kept on the descriptor as `gdalSummary`.
//
// A test holds the table to the offered algorithms (test/gdal-ops.test.mjs): an algorithm a GDAL
// upgrade adds is listed under GDAL's own line until it has one here.

import { ADDED_GDAL, REMOVED } from "./added.mjs";

/** Our summary of each relayed GDAL algorithm, by op id. */
export const RELAY_SUMMARY = {
  // ── gridded files ──
  "gdal.mdim.convert": "Cut a NetCDF or HDF5 file by coordinate values: chosen arrays or groups, a range along time or space (subset), every nth cell (scale-axes). The result is NetCDF. To cut by step number, date or a lon/lat box use raster.trim.",
  "gdal.mdim.info": "The structure of a NetCDF or HDF5 file: its groups, arrays, dimensions and attributes, and with detailed and array the coordinate values (times as stored). raster.info of ours lists a gridded file's variables, time steps and grid.",
  "gdal.mdim.mosaic": "Join NetCDF files that follow one another in time (a file per day, month or year) end to end into one NetCDF file.",
  // ── rasters ──
  "gdal.raster.as-features": "Turn every cell of a raster into a feature, a point or a square polygon, carrying the cell's values: a small grid as points for a table or a spatial join.",
  "gdal.raster.aspect": "Aspect of a DEM: the compass direction each cell faces downslope, in degrees clockwise from north. On a lon/lat DEM use raster.aspect of ours, which measures the cells on the ground.",
  "gdal.raster.calc": "Raster calculator: one expression over one or more rasters, cell by cell (A is this raster; B, C, ... the others), e.g. 'A - B' for the change between two DEMs or 'A * 0.3048' for feet to meters.",
  "gdal.raster.clip": "Cut a raster to a box, a pixel window or a polygon (given as geometry, or as a layer in like), e.g. a DEM or a land-cover grid to a basin or a county. raster.clipToPolygon of ours takes a polygon in any CRS and marks the cells cut away as no-data.",
  "gdal.raster.color-map": "Color a one-band raster into an RGB raster from a table of value-to-color entries, e.g. an elevation tint or classes in chosen colors. raster.render of ours draws a picture with a ready color ramp.",
  "gdal.raster.compare": "Tell whether two rasters are the same, and list how they differ: size, CRS, georeferencing, metadata, cell values.",
  "gdal.raster.contour": "Contour lines from a DEM or any surface, at an interval or at given levels (isolines: elevation contours, isohyets); with polygonize, the bands between them as polygons.",
  "gdal.raster.fill-nodata": "Fill a raster's no-data cells (voids, gaps, holes) by interpolating inward from the cells around them, up to a distance.",
  "gdal.raster.footprint": "The outline of a raster's valid (not no-data) cells as a polygon: where the raster has data. For the outline of a mask's 1-cells use gdal.raster.polygonize.",
  "gdal.raster.hillshade": "Shaded relief of a DEM for a map background: how brightly each cell is lit by a sun at a given azimuth and altitude.",
  "gdal.raster.info": "A GeoTIFF's metadata as GDAL reports it: size, CRS, extent, bands, no-data value, and with stats or hist the band statistics or a histogram. raster.info of ours also reads a gridded file's variables and time steps.",
  "gdal.raster.mosaic": "Join adjacent or overlapping rasters into one (this raster and the others given as input), e.g. DEM tiles into one DEM. They must share a CRS.",
  "gdal.raster.neighbors": "Focal (moving-window) statistics: each cell computed from the cells around it with a kernel, e.g. a 3 x 3 mean to smooth a DEM, a Gaussian blur, an edge filter.",
  "gdal.raster.pixel-info": "The value of a GeoTIFF raster at a point, or at each point of a layer: a DEM's elevation at a gauge or a coordinate (give position-crs EPSG:4326 for lon/lat).",
  "gdal.raster.polygonize": "Turn each region of equal value of a raster into a polygon with the value as an attribute (DN): a watershed or flood mask to its boundary polygon, a classified raster to class polygons.",
  "gdal.raster.proximity": "Distance from every cell to the nearest target cell (the non-zero cells, or the values named), in cells or in the CRS's units, e.g. distance to the nearest stream cell.",
  "gdal.raster.reclassify": "Replace ranges of a raster's values with class values by a mapping, e.g. slope into classes, land-cover codes into groups, elevation into bands.",
  "gdal.raster.reproject": "Reproject (warp) a raster to another CRS, or onto another raster's grid (like), a resolution, a size or a box, with a choice of resampling (nearest, bilinear, cubic, average ...).",
  "gdal.raster.resize": "Change a raster's cell size or its number of cells over the same extent (coarsen or refine), by a resolution, a size or a percentage, with a choice of resampling.",
  "gdal.raster.roughness": "Terrain roughness of a DEM: at each cell, the largest elevation difference between it and its neighbors.",
  "gdal.raster.scale": "Stretch a raster's values linearly from one range onto another, e.g. onto 0 to 255 for an image. Not a unit conversion: use gdal.raster.calc or raster.bandMath for that.",
  "gdal.raster.select": "Keep some bands of a multi-band raster, in the order given, e.g. band 3 alone.",
  "gdal.raster.set-type": "Change the data type a raster's cells are stored as (Float32, Int16, Byte ...), e.g. a float grid to integers.",
  "gdal.raster.sieve": "Remove small clumps of cells from a classified raster or a mask (speckle): each region smaller than a number of cells is merged into its largest neighbor.",
  "gdal.raster.slope": "Slope (steepness) of a DEM at each cell, in degrees or percent. Elevations must be in meters.",
  "gdal.raster.stack": "Stack several rasters into one multi-band raster, a band per input (this raster and the others given as input), e.g. monthly grids into one file.",
  "gdal.raster.tpi": "Topographic Position Index of a DEM: each cell's elevation minus the mean of its neighbors', positive on ridges and negative in valleys.",
  "gdal.raster.tri": "Terrain Ruggedness Index of a DEM: how much each cell's elevation differs from its neighbors' (Riley's index by default, or Wilson's).",
  "gdal.raster.unscale": "Apply the scale and offset a raster stores to its values, so packed integers become the numbers they stand for.",
  "gdal.raster.viewshed": "The cells of a DEM visible from an observer's position and height (line of sight): a raster of visible and hidden cells.",
  "gdal.raster.zonal-stats": "Statistics of a raster within each zone, a row per polygon (or per zone id of a zone raster): mean, sum, min, max, count and more, optionally weighted, e.g. mean precipitation per sub-basin or HUC. raster.zonalStats of ours takes all the polygons as one zone.",
  // ── vector layers ──
  "gdal.vector.buffer": "Buffer each feature by a distance in the layer's CRS units, with a choice of end caps, joins and side. On a lon/lat layer that is degrees: vector.buffer of ours takes meters on any layer.",
  "gdal.vector.check-coverage": "Find where adjacent polygons that should tile an area (sub-basins, HUCs, counties) overlap or leave gaps: the faulty edges as lines, and no features if the coverage is clean.",
  "gdal.vector.check-geometry": "Find a layer's invalid geometries (self-intersections, unclosed rings): a point at each problem with the reason, and no features if the layer is valid.",
  "gdal.vector.clean-coverage": "Repair adjacent polygons that should tile an area: make shared edges identical, resolving overlaps and closing gaps (slivers) up to a width.",
  "gdal.vector.clip": "Cut a layer to a box, a polygon, or the features of another layer (like): the part of each feature inside it, e.g. the rivers within a study area.",
  "gdal.vector.combine": "Collect features into one multi-part feature, all of them or one per value of a field (group-by), e.g. all the gauges into one multipoint for a hull around them.",
  "gdal.vector.concat": "Append layers one after another into one layer (this layer and the others given as input), e.g. several counties' or basins' files into one.",
  "gdal.vector.concave-hull": "A concave hull of each feature: an outline that follows its points more closely than the convex hull (ratio sets how closely). Combine the features first (gdal.vector.combine) for one hull around all of them.",
  "gdal.vector.convex-hull": "The convex hull of each feature: the smallest convex polygon holding it. Combine the features first (gdal.vector.combine) for one hull around all of them, e.g. around a set of stations.",
  "gdal.vector.dissolve": "Union the parts within each multi-part feature into one geometry. It does not merge separate features: vector.dissolve of ours does.",
  "gdal.vector.explode-collections": "Split multi-part features (multipolygons, multilines, collections) into one feature per part.",
  "gdal.vector.export-schema": "A layer's field names and types, as JSON (the OGR schema).",
  "gdal.vector.filter": "Keep the features that meet a SQL WHERE condition on their attributes (where: \"area > 5 AND name = 'x'\"), or that lie in a box (bbox).",
  "gdal.vector.grid.average": "Interpolate scattered points to a raster by moving average: each cell is the mean of the points within its search radius.",
  "gdal.vector.grid.average-distance": "A raster of how far the data points are: each cell is the mean distance from it to the points within its search radius, e.g. how well a gauge network covers an area.",
  "gdal.vector.grid.average-distance-points": "A raster of point spacing: each cell is the mean distance between the data points within its search radius, e.g. the spacing of gauges.",
  "gdal.vector.grid.count": "A raster of point counts: each cell is the number of points within its search radius, e.g. wells or gauges nearby (a density map).",
  "gdal.vector.grid.invdist": "Interpolate scattered points to a raster by inverse distance weighting (IDW), e.g. rain-gauge totals to a rainfall surface; power sets how fast a point's weight falls with distance.",
  "gdal.vector.grid.invdistnn": "Inverse distance weighting (IDW) from the nearest points only, within a search radius and up to a number of neighbors: a local estimate, and faster on many points.",
  "gdal.vector.grid.linear": "Interpolate scattered points to a raster by triangulation (TIN): each cell is interpolated linearly within the triangle of points around it, e.g. surveyed elevations to a surface.",
  "gdal.vector.grid.maximum": "A raster of the largest value among the points within each cell's search radius.",
  "gdal.vector.grid.minimum": "A raster of the smallest value among the points within each cell's search radius.",
  "gdal.vector.grid.nearest": "Give each cell the value of its nearest point (nearest-neighbor interpolation): a Thiessen (Voronoi) map as a raster, e.g. each cell with its closest rain gauge's value.",
  "gdal.vector.grid.range": "A raster of the spread of values (largest minus smallest) among the points within each cell's search radius.",
  "gdal.vector.info": "What a vector layer holds, as GDAL reports it: geometry type, feature count, extent, CRS and fields, and with features the features themselves.",
  "gdal.vector.layer-algebra": "Overlay two layers: their intersection, union, difference (erase), symmetric difference, identity, update or clip, with the attributes of both, e.g. soils by land use.",
  "gdal.vector.make-point": "Give each feature of a layer a point geometry from two of its numeric fields (x and y, optionally z). For a table of stations use table.to-vector.",
  "gdal.vector.make-valid": "Repair invalid geometries (self-intersections, bad rings) so that other ops accept the layer.",
  "gdal.vector.rasterize": "Burn features into a raster: the cells under each feature get a fixed value or the value of one of its fields, e.g. basins to a grid of basin ids, or streams to stream cells.",
  "gdal.vector.reproject": "Reproject a layer to another CRS (output-crs); input-crs says what the coordinates are in when the layer does not.",
  "gdal.vector.segmentize": "Add vertices along lines and polygon edges so that no segment is longer than a length (densify), e.g. before reprojecting long straight edges.",
  "gdal.vector.select": "Keep some attribute fields of a layer, or drop some (exclude).",
  "gdal.vector.set-field-type": "Change the type of a field, e.g. a station id or a value stored as text to a number.",
  "gdal.vector.set-geom-type": "Change a layer's geometry type: single to multi-part or back, curves to straight segments, 2D to 3D.",
  "gdal.vector.simplify": "Simplify lines and polygon edges by dropping vertices within a tolerance (Douglas-Peucker), e.g. a detailed river line or a basin boundary traced cell by cell.",
  "gdal.vector.simplify-coverage": "Simplify the boundaries of adjacent polygons (sub-basins, HUCs) together, so that neighbors still share their edges with no gaps or overlaps.",
  "gdal.vector.sql": "Run a SQL statement on a layer (named input): select, filter, sort, compute and aggregate its attributes, and with dialect SQLITE measure on the ground, e.g. each basin's area in km² or the total stream length.",
  "gdal.vector.swap-xy": "Swap the x and y of every coordinate: for a layer whose latitude and longitude are in the wrong order.",
};

/** Keywords the relay adds to a GDAL op's own (src/gdal/overlay.mjs), by op id: the words of
 *  tasks that searches missed. A keyword keeps two words that are not filler, or
 *  is one word meant as one. */
export const RELAY_KEYWORDS = {
  "gdal.raster.color-map": ["colorize", "colourize", "colour a dem", "color a dem", "rgb geotiff", "rgb image of a raster", "hypsometric tint"],
  "gdal.raster.reproject": ["to epsg", "to wgs84", "to utm"],
  "gdal.raster.mosaic": ["tiles into one", "merge tiles", "merge dem tiles", "stitch tiles", "stitch rasters"],
  "gdal.raster.stack": ["multiband file", "into one multiband", "stack into bands", "rasters into one file"],
  "gdal.raster.calc": ["difference between two dems", "elevation change", "dem of difference", "change between two"],
  "gdal.raster.zonal-stats": ["average per polygon", "mean per polygon"],
  "gdal.raster.reclassify": ["recode values", "remap values", "remap classes", "land cover classes", "land cover codes", "class codes"],
  "gdal.mdim.mosaic": ["merge netcdf", "netcdf files along time", "along time", "combine netcdf files", "join along time", "concatenate along time", "daily files into one"],
  "gdal.vector.clip": ["clip rivers", "clip streams", "clip to study area", "clip lines to a polygon"],
  "gdal.vector.layer-algebra": ["intersect", "intersect two layers", "overlay two layers", "union of two layers", "land use by soil"],
  "gdal.vector.concat": ["append", "append shapefiles", "merge shapefiles", "several layers into one", "several shapefiles into one", "into one layer", "combine shapefiles"],
  "gdal.vector.filter": ["keep features where", "greater than", "less than", "select by value", "filter by attribute"],
  "gdal.vector.reproject": ["to epsg", "to wgs84", "transform a layer"],
  "gdal.vector.check-geometry": ["self-intersecting", "self intersection", "self-intersecting geometries", "invalid geometries", "bad geometry"],
  "gdal.vector.clean-coverage": ["slivers", "sliver polygons", "fix slivers", "gaps between polygons", "gaps between neighbouring polygons"],
};

/** The units of what a GDAL algorithm gives, where GDAL's catalog does not say them: one unit, or
 *  the unit a param of GDAL's chooses (its choices and default as GDAL's catalog has them). The
 *  server stores a result with them, and says them in its reply. */
export const RELAY_UNITS = {
  "gdal.raster.slope": { param: "unit", by: { degree: "degrees", percent: "%" }, default: "degree" },
  "gdal.raster.aspect": "degrees",
};

/** The relayed algorithms that may run as jobs (jobs.mjs, gone through one by one):
 *  their cost is more than a pass over cells, and grows with the grid or the points asked for. */
export const RELAY_BACKGROUND = new Set([
  "gdal.mdim.convert", "gdal.mdim.mosaic",
  "gdal.vector.grid.invdist", "gdal.vector.grid.invdistnn", "gdal.vector.grid.average", "gdal.vector.grid.linear", "gdal.vector.grid.nearest",
  "gdal.vector.grid.count", "gdal.vector.grid.minimum", "gdal.vector.grid.maximum", "gdal.vector.grid.range",
  "gdal.vector.grid.average-distance", "gdal.vector.grid.average-distance-points",
  "gdal.vector.rasterize",
]);

// A GDAL algorithm offered by a file in ops/added/ carries its own summary, units and whether it
// runs as a job; one taken out in ops/removed.mjs has none.
for (const op of ADDED_GDAL) {
  RELAY_SUMMARY[op.id] = op.summary;
  if (op.units) RELAY_UNITS[op.id] = op.units;
  if (op.background) RELAY_BACKGROUND.add(op.id);
}
for (const id of Object.keys(REMOVED)) {
  delete RELAY_SUMMARY[id];
  delete RELAY_KEYWORDS[id];
  delete RELAY_UNITS[id];
  RELAY_BACKGROUND.delete(id);
}

/** The descriptors as served: a relayed GDAL op under our summary, GDAL's own line kept beside
 *  it, found by its own keywords and ours, and its output's units where we know them. */
export function relayed(ops) {
  return ops.map((o) => {
    if (!RELAY_SUMMARY[o.id]) return o;
    const more = RELAY_KEYWORDS[o.id];
    const units = RELAY_UNITS[o.id];
    const produces = !units || !o.produces ? o.produces : typeof units === "string" ? { ...o.produces, units } : { ...o.produces, unitsBy: units };
    return {
      ...o, summary: RELAY_SUMMARY[o.id], gdalSummary: o.summary,
      ...(more ? { keywords: [...new Set([...(o.keywords ?? []), ...more])] } : {}),
      ...(produces ? { produces } : {}),
      ...(RELAY_BACKGROUND.has(o.id) ? { background: true } : {}),
    };
  });
}
