import { ADDED_OPS, REMOVED, metaOf } from "./added.mjs";

// Structured per-op metadata — the single source of truth for list_geo_ops /
// describe_geo_op on the host (the old approach put
// all of this prose inline in every named tool's description, always loaded).
// Lives beside the op implementations (not hand-duplicated on the host) so a
// change to an op's params can't drift from its description without touching
// this file too — a reviewer sees both in the same place.
//
// Keyed by "<namespace>.<op>", matching ops/index.mjs's id shape exactly.

// The terrain ops' input, and the rasters that aren't one: codes, counts and masks.
const TERRAIN_INPUT = "a DEM GeoTIFF (band 1): elevations in meters, in any CRS (a lon/lat DEM's cell size is converted from degrees to meters); a GRIB, NetCDF or Zarr file goes through raster.extractGrid first";
export const NOT_ELEVATION = ["raster.flowDirection", "raster.flowAccumulation", "raster.streamExtract", "raster.watershed"];
const TERRAIN_NOTE = "A cell next to a no-data cell is no-data. Elevations in feet give a wrong result: convert them first with raster.bandMath (op '*', operand 0.3048).";
// What the D8 ops take (geoprocessor.mjs calculateD8 counts a step as 1 or sqrt 2 cells).
const D8_INPUT =
  "a DEM GeoTIFF (band 1) with sinks filled (raster.fillSinks), in a projected CRS: D8 takes every cell as square, so on a lon/lat DEM " +
  "the directions lean (raster.reproject it, or ask 3DEP for UTM with imageSR). An unfilled DEM runs and stops at every pit; a GRIB, NetCDF or Zarr file is refused";
// The polygons of a 0/1 mask: GDAL's polygonize replaced raster.vectorize.
const OUTLINE = "gdal.raster.polygonize, then gdal.vector.filter (where 'DN = 1'), turns it into polygons";
const COMPARISON_OPS = ["==", "!=", ">", ">=", "<", "<="];
const COMPARE_VALUE = "What to compare with. A number held as text ('950') compares as a number; a date compares with a time by its day ('<= 2024-06-30' keeps that whole day).";
// What the GeoTIFF ops take: a GRIB, NetCDF or Zarr file is refused (ops/index.mjs geotiffOnly).
const GEOTIFF = (what) => `${what}; a GRIB, NetCDF or Zarr file goes through raster.extractGrid first`;
// What the gridded-file ops take (gridded.mjs).
const GRIDDED_INPUT =
  "a gridded file: GRIB1 or GRIB2, NetCDF3 or NetCDF4, or Zarr v2 (raster.info lists its variables and time steps). NetCDF and Zarr are read " +
  "on a lon/lat grid, on projected coordinates, or on a curvilinear grid, one placed by two-dimensional latitude and longitude arrays (a model's own " +
  "grid, such as WRF's), where a point or a cell gets the value of the nearest cell center; a GeoTIFF is refused";
// What a table op runs on. A stored timeseries comes as a table with a time column and a
// column named for what it measures (the server converts it).
const TABLE_INPUT =
  "a table (rows of records), or a stored timeseries, read as a table with a `time` column and a column named for what it measures (its standard name, " +
  "e.g. discharge; else `value`). The result is a table either way: a series' variable and units are not carried over, so the analysis functions, which take a series, don't take it";

export const OP_META = {
  // ── raster: GDAL-backed geometry & I/O ──────────────────────────────────────
  "raster.info": {
    summary: "A raster's metadata, inline: a GeoTIFF's CRS, extent and bands; a GRIB, NetCDF or Zarr file's variables, time steps and grid.",
    returns: "inline",
    consumes: { kind: "raster", description: "any raster: a GeoTIFF, or a GRIB, NetCDF or Zarr file" },
    notes: "For a GeoTIFF's data type, statistics or metadata, gdal.raster.info (stats: true) gives GDAL's full report.",
    produces: {
      kind: "inline",
      description:
        "for a GeoTIFF: crs (an EPSG code; null when the CRS has none or no code), bbox [minX,minY,maxX,maxY] in that CRS's units (meters for UTM, not lon/lat), " +
        "shape [rows, columns], cellSize {x, y, units} (with meters [x, y] on the ground when the units aren't meters), bands, and nodata (absent when none is tagged). For a gridded file: variable_names (every one), variables (the first 50, " +
        "with units and steps), times (the first 48; timeRange gives the span), bbox in lon/lat (cell edges), grid size, cell size and CRS",
    },
    example: { params: {}, input: "any raster, to see its CRS and extent before using it" },
    params: [],
  },
  "raster.reproject": {
    summary: "Reproject a raster to another CRS (GDAL warp), uncovered cells no-data, optionally onto a lon/lat box and a size (regrid/resample).",
    returns: "raster handle",
    consumes: { kind: "raster", description: GEOTIFF("a GeoTIFF with a CRS (every band is warped)") },
    produces: { kind: "raster", description: "the raster in the target CRS; cells the source doesn't cover are no-data: the source's no-data value, else NaN (an integer source without one comes out Float32)" },
    notes:
      "To put one raster exactly on another's grid (for raster.algebra), use gdal.raster.reproject with like (that raster's handle): bbox here is lon/lat, " +
      "and on a projected target GDAL takes its envelope, which is not the other raster's extent.",
    example: { params: { "output-crs": "EPSG:5070", resampling: "bilinear" }, input: "a DEM from retrieve_data(source=\"threedep\", datatype=\"grid-data\")" },
    params: [
      { name: "output-crs", aliases: ["toCrs", "dstCrs"], type: "string", required: true, example: "EPSG:26915", description: "The target CRS: an EPSG code or a PROJ string." },
      {
        name: "resampling", type: "string", required: false, default: "nearest", valueAliases: { near: "nearest" },
        allowed: ["nearest", "bilinear", "cubic", "cubicspline", "lanczos", "average", "rms", "mode", "min", "max", "med", "q1", "q3", "sum"],
        description: "How a target cell gets its value: nearest keeps the source's values (categories, masks); bilinear or cubic for a continuous surface such as a DEM; average to coarsen one.",
      },
      { name: "size", type: "[number,number]", required: false, units: "cells", example: [400, 300], description: "Target grid size, [width, height] in whole cells. 0 for one of them and it follows from the extent; without size, GDAL keeps about the source's cell size." },
      { name: "bbox", type: "[number,number,number,number]", required: false, units: "degrees", example: [-92, 41, -91, 42], description: "Target extent [minLon,minLat,maxLon,maxLat], in lon/lat whatever the target CRS. Without it, the source's whole extent." },
      {
        name: "output-data-type", aliases: ["outputType"], valueAliases: { Byte: "UInt8" }, type: "string", required: false, allowed: ["UInt8", "Int16", "UInt16", "Int32", "UInt32", "Float32", "Float64"],
        description: "Output data type. Without it, the source's (an integer source with no no-data value comes out Float32, so uncovered cells can be NaN); an integer type given keeps 0 there.",
      },
    ],
  },
  "raster.clipToPixelWindow": {
    summary:
      "Cut a pixel window out of the raster, by column and row numbers. To cut to a basin or other " +
      "polygon use raster.clipToPolygon.",
    aliases: ["raster.clip"],
    returns: "raster handle",
    consumes: { kind: "raster", description: GEOTIFF("a GeoTIFF (band 1)") },
    produces: { kind: "raster", description: "the cells of the window as one Float32 band, with their values, CRS and no-data value; the part of a window that lies off the raster is left out" },
    example: { params: { window: [0, 0, 100, 100] }, input: "a raster, to keep its top-left 100 by 100 cells" },
    params: [
      {
        name: "window", type: "[number,number,number,number]", required: true, units: "cells", example: [0, 0, 100, 100],
        description: "[minCol,minRow,maxCol,maxRow] in whole cells from 0, counted from the top left; maxCol and maxRow are the first column and row left out. A window wholly off the raster is refused.",
      },
    ],
  },
  "raster.mask": {
    summary:
      "Keep the cells whose value is within a range; the rest become no-data. With binary, write 1 in the range and " +
      "0 outside it instead: the 0/1 mask gdal.raster.polygonize turns into polygons (its DN = 1 ones), e.g. the area above 500 m or steeper than 15 degrees.",
    returns: "raster handle",
    consumes: { kind: "raster", description: GEOTIFF("a GeoTIFF (band 1)") },
    produces: { kind: "raster", description: "a Float32 raster on the same grid and CRS: the cells outside the range are no-data (NaN, or nodata), the kept cells keep their values; with binary, 1 in the range and 0 elsewhere (no-data cells too), with no no-data value. The reply gives the kept and removed cell counts" },
    example: { params: { min: 500, binary: true }, input: "a DEM, to mark the cells at 500 m and above for gdal.raster.polygonize" },
    params: [
      { name: "min", type: "number", required: false, units: "the raster's units", example: 0, description: "Lowest value to keep; without it, no lower limit. Give min, max or both; min above max is refused." },
      { name: "max", type: "number", required: false, units: "the raster's units", example: 500, description: "Highest value to keep; without it, no upper limit. Give min, max or both; max below min is refused." },
      { name: "binary", type: "boolean", required: false, default: false, example: true, description: "true writes 1 in the kept cells and 0 in the rest (no-data included), instead of the values. Not with nodata: refused." },
      { name: "nodata", type: "number", required: false, units: "the raster's units", example: -9999, description: "A number to write in the removed cells instead of NaN, outside [min, max] (one inside is refused: kept cells of that value would read as no-data); it is tagged as the raster's no-data value. Not with binary: refused." },
    ],
  },
  "raster.bandMath": {
    summary: "Apply one arithmetic operation with a constant to every cell (+, -, *, /, a power, a logarithm, an absolute value, a cap or a clamp), e.g. to convert units: kelvin to Celsius, feet to meters.",
    returns: "raster handle",
    consumes: { kind: "raster", description: GEOTIFF("a GeoTIFF (band 1)") },
    produces: { kind: "raster", description: "the result as Float32, on the same grid; no-data stays no-data (NaN, tagged), and so does a cell with no result (the log of 0 or less, a negative cell to a fractional pow)" },
    notes: "For an expression, or several rasters, gdal.raster.calc (with propagate-nodata: true).",
    example: { params: { op: "*", operand: 0.3048 }, input: "a DEM in feet, to get meters" },
    params: [
      { name: "op", type: "string", required: true, allowed: ["+", "-", "*", "/", "pow", "min", "max", "abs", "log", "clamp"], example: "*", description: "log is the natural logarithm. min keeps the smaller of the cell and the operand, capping cells at it; max keeps the larger, raising cells to it (max 0 removes negatives). clamp limits each cell to a range." },
      { name: "operand", type: "number|[number,number]", required: false, example: 0.3048, description: "The constant: in the raster's units for + - min max and clamp's [low, high]; a factor or exponent for * / pow; none for abs and log (ignored if given). Dividing by 0, or a clamp with low above high, is refused." },
    ],
  },
  "raster.algebra": {
    summary: "Combine two rasters cell by cell: this raster, the operation, the second raster (handleB). E.g. the difference of two grids.",
    returns: "raster handle",
    consumes: { kind: "raster", description: GEOTIFF("a GeoTIFF (band 1)") },
    produces: { kind: "raster", description: "the result as Float32, on the same grid; no-data (NaN) where either raster is no-data or a division is by 0. raster.zonalStats gives its mean over a basin; raster.render draws it (RdBu with vmin = -vmax for a difference)" },
    notes: "One of + - * / of two rasters; for an expression, or more rasters, gdal.raster.calc (with propagate-nodata: true).",
    handleB:
      "a second GeoTIFF on the same grid: the same CRS, origin, cell size and shape, or the call is refused. gdal.raster.reproject with like " +
      "(this raster's handle) puts it on this one's grid",
    handleBKind: "raster",
    example: { params: { op: "-" }, input: "a filled DEM, with the original DEM as handleB, to get the fill depth" },
    params: [{ name: "op", type: "string", required: true, allowed: ["+", "-", "*", "/"], example: "-", description: "This raster op handleB, cell by cell." }],
  },
  "raster.clipToPolygon": {
    summary:
      "Cut the raster to a polygon from a vector handle (handleB), the cells outside it no-data, e.g. a watershed boundary. " +
      "For a window of pixel columns and rows use raster.clipToPixelWindow.",
    aliases: ["raster.clipGeo"],
    returns: "raster handle",
    consumes: { kind: "raster", description: GEOTIFF("a GeoTIFF with a CRS (every band is kept; without a CRS the polygon is taken to be in the raster's coordinates)") },
    produces: {
      kind: "raster",
      description:
        "the raster's cells within the polygon's bounding box, on the source's grid: a cell is kept when its center is inside the polygon, and the rest are " +
        "no-data: the source's no-data value, or NaN (an integer raster without one comes out Float32)",
    },
    handleB:
      "polygons (GeoJSON), several taken together; lon/lat unless the GeoJSON names its CRS in a crs member (GDAL's polygonize and the vector ops write one); " +
      "projected coordinates in one that names none are refused",
    handleBKind: "vector",
    notes: "A polygon that holds no cell center gives a raster of no-data only: check the reply's no-data count. For statistics in the polygon, raster.zonalStats clips by itself.",
    example: { params: {}, input: "a DEM, with a basin from retrieve_data(source=\"nldi\", datatype=\"getBasin\") as handleB" },
    params: [],
  },
  "raster.vectorize": {
    summary:
      "Polygons of the 1-cells of a 0/1 mask, e.g. a watershed's outline from raster.watershed. For a raster of " +
      "values (elevation, slope), make the mask with raster.mask (min, max, binary: true) first.",
    returns: "vector handle",
    consumes: { kind: "raster", description: "a 0/1 mask (raster.watershed, raster.streamExtract, or raster.mask with binary: true); refuses rasters with other values" },
    produces: { kind: "vector", description: "GeoJSON polygons of the 1-cells, in the raster's CRS, with cell-edged (blocky) outlines" },
    example: { params: {}, input: "raster.watershed's output" },
    params: [],
  },
  "raster.zonalStats": {
    summary:
      "Count, sum, mean, min and max of a raster over polygons taken as one zone (handleB), e.g. basin-average " +
      "precipitation or a watershed's mean elevation.",
    returns: "inline (or raster handle if params.keepRaster is set)",
    consumes: { kind: "raster", description: GEOTIFF("a GeoTIFF with a CRS (band 1; without a CRS the polygon is taken to be in the raster's coordinates), e.g. raster.aggregateGrid's storm total") },
    produces: { kind: "inline", description: "{count, sum, mean, min, max} over the cells whose center is inside the polygon, without no-data cells, in the raster's units; areaKm2, the ground those cells cover, and the raster's cellSize" },
    handleB:
      "polygons (GeoJSON) defining the zone, in the raster's CRS or any other (lon/lat unless the GeoJSON names its CRS). Several polygons are one zone " +
      "together; for one result per polygon (sub-basins), use gdal.raster.zonal-stats",
    handleBKind: "vector",
    notes: "The mean is over cells, not weighted by cell area: on a lon/lat raster spanning many degrees of latitude, reproject to an equal-area CRS first (raster.reproject, e.g. EPSG:5070 for the conterminous US).",
    example: { params: {}, input: "raster.aggregateGrid's storm total, with a basin from retrieve_data(source=\"nldi\", datatype=\"getBasin\") as handleB" },
    params: [{ name: "keepRaster", type: "boolean", required: false, default: false, example: true, description: "Also keep the clipped raster: the reply is then its handle, with the statistics in its note." }],
  },

  // ── raster: ported geoprocessor — DEM hydrology (D8) ────────────────────────
  // Computed exactly as HydroLang's geoprocessor does (kept by decision).
  "raster.fillSinks": {
    // May run as a job (jobs.mjs): its cost grows with what was asked.
    background: true,
    summary: "Fill every closed depression in a DEM to its spill elevation (priority flood), the first step of the D8 hydrology ops.",
    returns: "raster handle",
    consumes: { kind: "raster", description: "a DEM GeoTIFF (band 1), elevations in any unit, in any CRS; a GRIB, NetCDF or Zarr file is refused", notFrom: NOT_ELEVATION },
    produces: { kind: "raster", description: "the DEM with each depression raised to its spill elevation, Float32 on the DEM's grid and CRS, in its units; the DEM's no-data cells are no-data (NaN). With drainFlats, flats also slope toward their outlets, by millimeters" },
    notes:
      "Run it before raster.flowDirection, raster.flowAccumulation, raster.streamExtract and raster.watershed: they don't fill. Without drainFlats " +
      "(HydroLang's algorithm) filled depressions become exact flats, D8 gives flat cells no direction, and flow stops on every flat: on a real DEM " +
      "streams and watersheds come out a small fraction of their size (on 3DEP DEMs, 0.01 to 0.3 km² for basins of 21 to 254 km²). " +
      "Pass drainFlats: true for streams or a watershed on a real DEM (within 3% of USGS's drainage areas on 3DEP DEMs, with raster.watershed snap).",
    example: { params: { drainFlats: true }, input: "a DEM from retrieve_data(source=\"threedep\", datatype=\"grid-data\", imageSR 26915)" },
    params: [
      {
        name: "drainFlats", type: "boolean", required: false, default: false, example: true,
        description: "true: no-data is outside the DEM (water reaching it leaves), and after filling, flats are tilted toward their outlets so flow crosses them (Priority-Flood+ε). false: HydroLang's fill.",
      },
    ],
  },
  "raster.flowDirection": {
    // May run as a job (jobs.mjs): its cost grows with what was asked.
    background: true,
    summary: "D8 flow direction of a DEM: which of its eight neighbors each cell drains to, as ESRI codes.",
    returns: "raster handle",
    consumes: { kind: "raster", description: D8_INPUT, notFrom: NOT_ELEVATION },
    produces: { kind: "raster", description: "D8 codes, Float32 on the DEM's grid and CRS: 1 E, 2 SE, 4 S, 8 SW, 16 W, 32 NW, 64 N, 128 NE; 0 = no outflow (flats, filled depressions among them, and cells with no lower neighbor); no-data where the DEM is no-data" },
    notes: "For flow accumulation, streams or a watershed, pass the DEM to those ops, not this output: they compute directions themselves, and refuse this raster.",
    example: { params: {}, input: "raster.fillSinks's output" },
    params: [],
  },
  "raster.flowAccumulation": {
    // May run as a job (jobs.mjs): its cost grows with what was asked.
    background: true,
    summary: "D8 flow accumulation from a DEM: how many cells drain through each cell, its upstream contributing area in cells.",
    returns: "raster handle",
    consumes: { kind: "raster", description: D8_INPUT + ". Not a flow direction raster (refused): it computes directions itself", notFrom: NOT_ELEVATION },
    produces: {
      kind: "raster",
      description:
        "the number of cells draining through each cell, itself included, Float32 on the DEM's grid and CRS; no-data where the DEM is no-data. " +
        "Cells, not area: raster.bandMath (op '*', the cell's area, e.g. 0.0009 km² at 30 m) gives the drainage area. Its highest cell near a gauge is where " +
        "raster.watershed's pour point goes (its snap finds it); raster.mask (min, binary: true) marks the cells above a count",
      units: "cells",
    },
    notes: "Flow stops on flats (including filled depressions), which truncates accumulation below them (HydroLang's algorithm), unless the DEM was filled with raster.fillSinks drainFlats: true.",
    example: { params: {}, input: "raster.fillSinks's output" },
    params: [],
  },
  "raster.watershed": {
    // May run as a job (jobs.mjs): its cost grows with what was asked.
    background: true,
    summary:
      "Delineate the area draining to a pour point from a DEM (D8): a 0/1 mask of the basin, with its area. Fill the DEM first with " +
      "raster.fillSinks (drainFlats: true), and pass snap to move the point onto the stream.",
    returns: "raster handle",
    consumes: { kind: "raster", description: D8_INPUT, notFrom: NOT_ELEVATION },
    produces: {
      kind: "raster",
      description:
        "a 0/1 mask, Float32 on the DEM's grid and CRS (0 outside the basin is a value, not no-data): 1 for every cell draining to the pour point. The reply " +
        "gives the pour pixel used (with snap, where it was moved from and how far), the cell count and the area (km², from the cell size in the CRS's own units). " + OUTLINE + " for raster.zonalStats or raster.clipToPolygon",
    },
    notes:
      "Without snap and drainFlats (HydroLang's algorithm) the point is used as given and flow stops on flats, so on a real DEM the basin comes out a " +
      "small fraction of the gauge's (0.01 to 0.3 km² for basins of 21 to 254 km² on 3DEP DEMs); with both, within 3% of USGS's areas. Compare the " +
      "reported area with the gauge's published drainage area. " +
      "For the basin above a USGS gauge or an NHDPlus reach, retrieve_data(source=\"nldi\", datatype=\"getBasin\") gives it as a polygon, ready for raster.zonalStats or raster.clipToPolygon.",
    example: { params: { pourPoint: { lon: -91.5987778, lat: 41.67668056 }, snap: 150 }, input: "raster.fillSinks's output with drainFlats (USGS 05454300, Clear Creek near Coralville)" },
    params: [
      {
        name: "pourPoint", type: "object", required: true, keys: [["x", "y"], ["lon", "lat"]], example: { lon: -91.541, lat: 41.65668 },
        description: "The outlet: pixel {x, y} (column and row from 0, from the top left) or {lon, lat} in degrees (projected to the DEM's CRS). Give one form; with both, {x, y} is used. Must be on the DEM.",
      },
      {
        name: "snap", type: "number", required: false, default: 0, min: 0, units: "metres", example: 150,
        description: "Move the point to the cell with the highest flow accumulation within this distance on the ground; the reply says where. 0 (HydroLang's) uses the cell as given.",
      },
    ],
  },
  "raster.streamExtract": {
    // May run as a job (jobs.mjs): its cost grows with what was asked.
    background: true,
    summary: "D8 stream network (river channels) from a DEM: the cells with at least `threshold` cells draining through them.",
    returns: "raster handle",
    consumes: { kind: "raster", description: D8_INPUT, notFrom: NOT_ELEVATION },
    produces: {
      kind: "raster",
      description:
        "a 0/1 mask, Float32 on the DEM's grid and CRS: 1 on the network, 0 off it, no-data where the DEM is no-data; the reply gives the stream cell count " +
        "and the largest accumulation. " + OUTLINE + " of cells, not lines",
    },
    notes: "Flow stops on flats (filled depressions among them), cutting the network short below them (HydroLang's algorithm), unless the DEM was filled with raster.fillSinks drainFlats: true.",
    example: { params: { threshold: 1000 }, input: "raster.fillSinks's output" },
    params: [
      {
        name: "threshold", type: "number", required: false, default: 1000, units: "cells", min: 1,
        description: "Cells that must drain through a cell for it to be a stream (cells, not area: at 30 m, 1000 cells is 0.9 km²; NHDPlus's density is near 0.5 km²).",
      },
    ],
  },

  // ── raster: ported geoprocessor — terrain derivatives (Horn's method) ──────
  // They take a DEM in any CRS: a lon/lat DEM's cell size is converted from degrees to metres
  // (geoprocessor.mjs cellMetres). A cell whose 3x3 neighbourhood holds no-data is no-data.
  "raster.slope": {
    summary: "Slope of each cell of a DEM, in degrees (Horn's method).",
    returns: "raster handle",
    consumes: { kind: "raster", description: TERRAIN_INPUT, notFrom: NOT_ELEVATION },
    produces: { kind: "raster", description: "slope: 0 (flat) to 90 (vertical)", units: "degrees" },
    notes: TERRAIN_NOTE,
    example: { params: {}, input: "a DEM from retrieve_data(source=\"threedep\", datatype=\"grid-data\")" },
    params: [],
  },
  "raster.aspect": {
    summary: "Aspect of each cell of a DEM in any CRS (a lon/lat one measured on the ground): the compass direction it faces downslope (Horn's method).",
    returns: "raster handle",
    consumes: {
      kind: "raster",
      description: "a DEM GeoTIFF (band 1), elevations in any unit, in any CRS (a lon/lat DEM's cells are measured on the ground); a GRIB, NetCDF or Zarr file goes through raster.extractGrid first",
      notFrom: NOT_ELEVATION,
    },
    produces: { kind: "raster", description: "aspect clockwise from north (0 north, 90 east, 180 south, 270 west), Float32 on the DEM's grid and CRS; no-data for a flat cell, which faces no direction, and next to a no-data cell", units: "degrees" },
    notes:
      "A mean of aspects is not a direction (359 and 1 average to 180): for a zone's facing, mark each range with raster.mask (min, max, binary: true); " +
      "raster.zonalStats' sum over it is the cells facing that way and its mean their share (its count is every cell).",
    example: { params: {}, input: "a DEM from retrieve_data(source=\"threedep\", datatype=\"grid-data\")" },
    params: [],
  },
  "raster.tri": {
    summary: "Terrain Ruggedness Index of a DEM: the mean absolute elevation difference between a cell and its 8 neighbors.",
    returns: "raster handle",
    consumes: { kind: "raster", description: TERRAIN_INPUT, notFrom: NOT_ELEVATION },
    produces: { kind: "raster", description: "ruggedness: 0 on a level surface, larger where neighbors differ more", units: "the DEM's elevation units" },
    notes: "A cell next to a no-data cell is no-data.",
    example: { params: {}, input: "a DEM" },
    params: [],
  },
  "raster.tpi": {
    summary: "Topographic Position Index of a DEM: a cell's elevation minus the mean of its 8 neighbors.",
    returns: "raster handle",
    consumes: { kind: "raster", description: TERRAIN_INPUT, notFrom: NOT_ELEVATION },
    produces: { kind: "raster", description: "position: above 0 on ridges and peaks, below 0 in valleys, 0 on a uniform slope", units: "the DEM's elevation units" },
    notes: "A cell next to a no-data cell is no-data.",
    example: { params: {}, input: "a DEM" },
    params: [],
  },
  "raster.roughness": {
    summary: "Roughness of a DEM: the largest elevation difference within each cell's 3x3 neighborhood.",
    returns: "raster handle",
    consumes: { kind: "raster", description: TERRAIN_INPUT, notFrom: NOT_ELEVATION },
    produces: { kind: "raster", description: "roughness: the highest minus the lowest of the 9 cells", units: "the DEM's elevation units" },
    notes: "A cell next to a no-data cell is no-data.",
    example: { params: {}, input: "a DEM" },
    params: [],
  },
  "raster.hillshade": {
    summary: "Shaded relief of a DEM: how brightly each cell is lit by a sun at the given azimuth and altitude.",
    returns: "raster handle",
    consumes: { kind: "raster", description: TERRAIN_INPUT, notFrom: NOT_ELEVATION },
    produces: { kind: "raster", description: "brightness: 0 (in shadow) to 255 (facing the sun)" },
    notes: TERRAIN_NOTE,
    example: { params: {}, input: "a DEM from retrieve_data(source=\"threedep\", datatype=\"grid-data\")" },
    params: [
      { name: "azimuth", type: "number", required: false, default: 315, min: 0, max: 360, units: "degrees", example: 135, description: "Direction the light comes from, clockwise from north." },
      { name: "altitude", type: "number", required: false, default: 45, min: 0, max: 90, units: "degrees", example: 30, description: "Height of the light above the horizon." },
    ],
  },

  // ── raster: gridded files (GRIB, NetCDF and Zarr, all read with GDAL) ──
  "raster.extractPoint": {
    summary: "Values of one variable of a gridded file (GRIB, NetCDF, Zarr) at a point: one time step, a range of them, or all.",
    returns: "inline",
    consumes: { kind: "raster", description: GRIDDED_INPUT },
    forGeotiff: "gdal.raster.pixel-info gives a GeoTIFF's value at a point (position [lon, lat], position-crs EPSG:4326)",
    produces: {
      kind: "inline",
      description:
        "the variable's units, the center of the cell used, and a {time, value} per step, null where the file has no value. A point off the file's grid is " +
        "refused. Fields at one time (ensemble members) come back as separate steps, and the reply says so",
    },
    notes: "The reply's location is the center of the cell used. On a curvilinear grid that is the cell whose center is nearest the point, and the reply says how far it is.",
    example: { params: { variable: "APCP", lat: 41.66, lon: -91.54 }, input: "a GRIB2 precipitation file from retrieve_data(source=\"hrrr\") (a NetCDF names it otherwise: raster.info)" },
    params: [
      { name: "variable", type: "string", required: true, example: "APCP", description: "A name from raster.info's variable_names. GRIB variables are named by parameter (TMP, APCP), with the level when a file has one at several (TMP:2-HTGL), and with the hours when it holds totals over several periods (APCP01, APCP06)." },
      { name: "lat", type: "number", required: true, min: -90, max: 90, units: "degrees", example: 41.66 },
      { name: "lon", type: "number", required: true, min: -180, max: 360, units: "degrees", example: -91.54 },
      { name: "t1", type: "integer", required: false, min: 0, description: "First time step, counted from 0. Alone, it runs to the last step. Without t1, t2, date or dateRange, every step. Not with date or dateRange: refused." },
      { name: "t2", type: "integer", required: false, min: 0, description: "Last time step. Alone, it runs from step 0. Not with date or dateRange: refused." },
      { name: "date", type: "string", required: false, example: "2024-06-01T12:00Z", description: "One time step: the one nearest this date (UTC unless a zone is given). Refused if the file's steps are not near it. Not with t1, t2 or dateRange: refused." },
      { name: "dateRange", type: "[string,string]", required: false, example: ["2024-06-01", "2024-06-03"], description: "The steps from the first date to the second. A date without a time covers its whole day. Not with t1, t2 or date: refused." },
    ],
  },
  "raster.extractGrid": {
    summary:
      "One variable of a gridded file (GRIB, NetCDF, Zarr) at one time step, over a lon/lat box, as a GeoTIFF " +
      "raster the other raster ops take (reproject, clipToPolygon, zonalStats, render).",
    returns: "raster handle",
    consumes: { kind: "raster", description: GRIDDED_INPUT },
    forGeotiff: "a GeoTIFF is cut to a box with gdal.raster.clip, or to a polygon with raster.clipToPolygon",
    produces: {
      kind: "raster",
      description:
        "a GeoTIFF in lon/lat (EPSG:4326), width by height cells over the box. Each cell takes the value of the file's cell under its center: " +
        "a grid coarser than the file is a sample, not an average: to average, extract on the file's own grid (raster.info's bbox and grid size), then " +
        "raster.reproject with resampling average. Cells the file " +
        "has no value for, or that are off its grid, are no-data (NaN). The reply gives the time step used and the units. Fields at one time (ensemble " +
        "members) are separate steps: raster.info lists them",
    },
    example: { params: { variable: "APCP", bbox: [-92, 41, -91, 42], size: [100, 100] }, input: "a GRIB2 precipitation file from retrieve_data(source=\"hrrr\") (a NetCDF names it otherwise: raster.info)" },
    params: [
      { name: "variable", type: "string", required: true, example: "APCP", description: "A name from raster.info's variable_names." },
      { name: "bbox", type: "[number,number,number,number]", required: true, units: "degrees", example: [-92, 41, -91, 42], description: "[minLon,minLat,maxLon,maxLat]. raster.info's bbox and grid size give the file's own grid." },
      { name: "size", type: "[number,number]", required: true, units: "cells", example: [100, 100], description: "Columns and rows of the output, [width, height] in whole cells from 1. width times height is capped (4,000,000 cells by default)." },
      { name: "t1", aliases: ["time"], type: "integer", required: false, default: 0, min: 0, description: "The one time step taken, counted from 0 (this op takes no range). Not with date: refused." },
      { name: "date", type: "string", required: false, example: "2024-06-01T12:00Z", description: "The time step nearest this date. Not with t1: refused." },
    ],
  },
  "raster.aggregateGrid": {
    // May run as a job (jobs.mjs): its cost grows with what was asked.
    background: true,
    summary:
      "One variable of a gridded file (GRIB, NetCDF, Zarr) reduced over a range of time steps to one raster: " +
      "the mean, sum, min or max at each cell, e.g. a storm's total precipitation.",
    returns: "raster handle",
    consumes: { kind: "raster", description: GRIDDED_INPUT },
    forGeotiff: "GeoTIFFs of single time steps are added or averaged with gdal.raster.calc (the others as its input) or raster.algebra, two at a time",
    produces: {
      kind: "raster",
      description:
        "a GeoTIFF in lon/lat (EPSG:4326) on the grid asked for, as raster.extractGrid makes it: each cell is the file's cell under its center in every " +
        "step (a sample, not a spatial average), reduced over time. A cell missing in some steps is reduced over the " +
        "steps that have it; a cell with no value in any step is no-data. The reply gives the steps used and the units. raster.zonalStats gives its basin average",
    },
    example: { params: { variable: "APCP", bbox: [-92, 41, -91, 42], size: [100, 100], fn: "sum", dateRange: ["2024-06-01", "2024-06-03"] }, input: "an hourly GRIB2 precipitation file from retrieve_data(source=\"hrrr\"), to get the storm total" },
    params: [
      { name: "variable", type: "string", required: true, example: "APCP", description: "A name from raster.info's variable_names." },
      { name: "bbox", type: "[number,number,number,number]", required: true, units: "degrees", example: [-92, 41, -91, 42], description: "[minLon,minLat,maxLon,maxLat]. raster.info's bbox and grid size give the file's own grid." },
      { name: "size", type: "[number,number]", required: true, units: "cells", example: [100, 100], description: "Columns and rows of the output, [width, height] in whole cells from 1. width times height is capped (4,000,000 cells by default)." },
      { name: "fn", aliases: ["reduce"], type: "string", required: false, default: "mean", allowed: ["mean", "sum", "min", "max"], example: "sum", description: "How the time steps are combined at each cell. sum adds the values as stored: a total of amounts per step, not of a rate." },
      { name: "t1", type: "integer", required: false, min: 0, description: "First time step, counted from 0; alone, it runs to the last step. Give t1, t2 or dateRange: one is required. At most 366 steps by default. Not with dateRange: refused." },
      { name: "t2", type: "integer", required: false, min: 0, description: "Last time step; alone, it runs from step 0. Not with dateRange: refused." },
      { name: "dateRange", type: "[string,string]", required: false, example: ["2024-06-01", "2024-06-03"], description: "The steps from the first date to the second; a date without a time covers its whole day. At most 366 steps by default. Not with t1 or t2: refused." },
    ],
  },
  "raster.trim": {
    // May run as a job (jobs.mjs): its cost grows with what was asked.
    background: true,
    summary: "Cut a large gridded file (GRIB, NetCDF, Zarr) down to the variables and time steps needed, and for NetCDF or Zarr a box. The result is the same format, smaller.",
    returns: "raster handle (same format as input)",
    consumes: { kind: "raster", description: GRIDDED_INPUT },
    forGeotiff: "a GeoTIFF is cut to a box with gdal.raster.clip",
    produces: {
      kind: "raster",
      description:
        "a file of the same format holding only what was asked for, which raster.extractGrid and raster.extractPoint read as they read the original. " +
        "GRIB keeps whole messages; a NetCDF or Zarr box keeps the cells that overlap it",
    },
    notes: "In a NetCDF or Zarr file every variable is cut to the first one's steps: trim variables with different time axes one call each.",
    example: { params: { variables: ["APCP"], t1: 0, t2: 5 }, input: "a multi-variable GRIB2 forecast file from retrieve_data(source=\"hrrr\"), to keep its precipitation for the first six steps" },
    params: [
      { name: "variables", type: "string[]", required: true, example: ["APCP"], description: "Names from raster.info's variable_names." },
      { name: "t1", type: "integer", required: false, min: 0, description: "First time step to keep, counted from 0; alone, it runs to the last step. Without t1, t2 or dateRange, every step is kept. Not with dateRange: refused." },
      { name: "t2", type: "integer", required: false, min: 0, description: "Last time step to keep; alone, from step 0. Not with dateRange: refused." },
      { name: "dateRange", type: "[string,string]", required: false, example: ["2024-06-01", "2024-06-03"], description: "The steps from the first date to the second; a date without a time covers its whole day. Not with t1 or t2: refused." },
      { name: "bbox", type: "[number,number,number,number]", required: false, units: "degrees", example: [-92, 41, -91, 42], description: "[minLon,minLat,maxLon,maxLat] to keep; without it, the whole grid. NetCDF and Zarr on a lon/lat grid only; for GRIB or a curvilinear grid use raster.extractGrid." },
    ],
  },
  "raster.render": {
    summary: "Draw a raster as a colored PNG picture, with no base map: a DEM, a slope or watershed result, a precipitation grid. To show a raster on a map, over a base map and with other layers, use the make_map tool instead.",
    returns: "artifact handle (PNG)",
    consumes: { kind: "raster", description: GEOTIFF("a GeoTIFF (band 1)") },
    produces: {
      kind: "artifact",
      description:
        "a PNG with one pixel per cell, colored by value, no-data cells transparent, stored as a handle. The reply shows it as an image (above 1024 cells on a side, averaged down to 1024) and gives the values the colors run between; it has no legend, axes or base map",
    },
    example: { params: { ramp: "viridis" }, input: "a DEM" },
    params: [
      { name: "ramp", type: "string", required: false, default: "viridis", allowed: ["viridis", "plasma", "grayscale", "RdBu"], example: "grayscale", description: "The colors. RdBu runs red to blue with its middle halfway between vmin and vmax: for values either side of 0, give vmin = -vmax." },
      { name: "vmin", type: "number", required: false, units: "the raster's units", example: 0, description: "The value the first color stands for; default the raster's lowest." },
      { name: "vmax", type: "number", required: false, units: "the raster's units", example: 500, description: "The value the last color stands for; default the raster's highest." },
    ],
  },

  // ── model: a compiled model the image holds (model/noahmp.mjs) ───────────────
  // internal: the mechanism of the gateway function hydromcp:model.noahmp, which holds the
  // defaults and reads the stored series. The op takes every setting and has none of its own.
  "model.noahmp": {
    internal: true,
    // May run as a job (jobs.mjs): POST /op with background: true.
    background: true,
    summary: "Run Noah-MP (NCAR's land surface model, in its offline driver HRLDAS) on one column: forcing series in, the asked-for outputs of the run out, a column each.",
    returns: "inline — { times, columns: [{ name, variable, layer?, units, description, accumulated }], values: { column: [...] }, run, model }",
    params: [
      { name: "forcing", type: "object", required: true, description: "{ start (ISO), step (s), T2D (K), Q2D (kg/kg), PSFC (Pa), U2D, V2D (m/s), LWDOWN, SWDOWN (W/m2), RAINRATE (mm/s) }: eight lists of the same length, no gaps." },
      { name: "site", type: "object", required: true, description: "{ latitude, longitude, elevation (m), vegetation, soil (classes), deepSoilTemperature (K), greenMax, greenMin (%), lai }" },
      { name: "initial", type: "object", required: true, description: "{ soilMoisture [m3/m3 per layer], soilTemperature [K per layer], snowWater (mm), snowDepth (m), canopyWater (mm), skinTemperature (K) }" },
      { name: "run", type: "object", required: true, description: "{ start, end (ISO, inside the forcing, a whole number of hours apart), spinupLoops, outputStep (s), outputs [HRLDAS's output names] }" },
      { name: "options", type: "object", required: true, description: "{ timeStep (s), soilLayers [m], forcingHeight (m), landUse (USGS | MODIS), physics { HRLDAS's namelist options } }" },
    ],
  },
  // internal: the mechanism of the gateway functions hydromcp:nn.train and nn.predict
  // (model/nn.mjs), run by PyTorch where the image was built with it (the Dockerfile's TORCH).
  "model.nnTrain": {
    internal: true,
    // May run as a job (jobs.mjs): POST /op with background: true.
    background: true,
    summary: "Train a network (an LSTM read at its last step) to give one series from the steps of others before each time. PyTorch, on the GPU when the container has one.",
    returns: "inline — { model: { format, kind, hidden, layers, dropout, lookback, step, inputs, target, trained, weights }, run: { device, threads, epochs, keptEpoch, stopped, samples, history, scores, seconds } }",
    params: [
      { name: "series", type: "object", required: true, description: "{ start (ISO), step (s), inputs { name: [numbers, null where missing] }, target [numbers, null where missing], targetName }: lists of one length." },
      { name: "settings", type: "object", required: true, description: "{ kind (lstm), hidden, layers, dropout, lookback, epochs, batchSize, learningRate, gradientClip, validationFraction, seed, device (auto | cpu | gpu) }" },
    ],
  },
  // internal: the mechanism of the gateway function hydromcp:model.noaaLstm (model/noaa-lstm.mjs):
  // NOAA-OWP/lstm's trained model, as the image holds it, run by PyTorch.
  "model.noaaLstm": {
    internal: true,
    summary: "Run NOAA's trained LSTM for streamflow over hourly precipitation and air temperature, for a basin of a mean elevation and slope: the runoff over each hour as a depth on the basin.",
    returns: "inline — { start, step, depth: [mm over each hour], belowZero, model: { name, commit, inputs, target, ... }, run: { device, threads, seconds } }",
    params: [
      { name: "series", type: "object", required: true, description: "{ start (ISO), step (3600), precipitation [the hour's depth], temperature [as the model was trained, K] }: two lists of one length, no gaps." },
      { name: "site", type: "object", required: true, description: "{ elevation (the basin's mean, m), slope (the basin's mean, m/km) }" },
      { name: "settings", type: "object", required: true, description: "{ device (auto | cpu | gpu) }" },
    ],
  },
  "model.nnPredict": {
    internal: true,
    summary: "Run a network model.nnTrain wrote on series of its inputs: a value at each time the steps before it are whole.",
    returns: "inline — { start, step, values: [number | null], run: { device, threads, predicted, seconds } }",
    params: [
      { name: "model", type: "object", required: true, description: "The model as model.nnTrain returned it." },
      { name: "series", type: "object", required: true, description: "{ start (ISO), step (s), inputs { name: [numbers, null where missing] } }: the model's inputs, by its names." },
      { name: "settings", type: "object", required: true, description: "{ device (auto | cpu | gpu), batchSize }" },
    ],
  },

  // internal: raster.reproject without its GeoTIFF-only check, for the host's gridded retrievers
  // (retrievers/gridded/gdal-sample.ts, ecmwf.ts), which decode a GRIB2 field with GDAL's warp.
  "raster.decode": {
    internal: true,
    summary: "A GRIB2 field (or any raster GDAL reads) warped to a GeoTIFF: raster.reproject for the gridded retrievers, taking the formats raster.reproject refuses to callers.",
    returns: "raster handle",
    params: [
      { name: "output-crs", type: "string", required: true, description: "The target CRS." },
      { name: "resampling", type: "string", required: false, default: "nearest", description: "As raster.reproject." },
      { name: "size", type: "[number,number]", required: false, description: "Target grid size, [width, height]." },
      { name: "bbox", type: "[number,number,number,number]", required: false, description: "Target extent [minLon,minLat,maxLon,maxLat]." },
    ],
  },

  // internal: a stored raster or vector made ready for a web map, for the host's make_map
  // (map.mjs).
  "map.layer": {
    internal: true,
    summary: "A raster warped to Web Mercator and colored, with a small grid of its values, or a vector in lon/lat simplified to a screen's detail: one layer of make_map's map.",
    returns: "inline — raster { bounds, width, height, png, values, ramp, colours, vmin, vmax (or classes, classesFrom), stats, band, crs, variable?, time? } or vector { geojson, bounds, features, geometryTypes, properties, crs, vertices }",
    params: [
      { name: "kind", type: "string", required: true, allowed: ["raster", "vector"], description: "What the input is." },
      { name: "ramp", type: "string", required: false, default: "viridis", allowed: ["viridis", "plasma", "grayscale", "RdBu"], description: "A raster's colors, as raster.render's." },
      { name: "vmin", type: "number", required: false, description: "The value the first color stands for; default the lowest drawn." },
      { name: "vmax", type: "number", required: false, description: "The value the last color stands for; default the highest drawn." },
      { name: "band", type: "integer", required: false, default: 1, description: "A raster's band." },
      { name: "variable", type: "string", required: false, description: "A gridded file's variable; default its first." },
      { name: "t1", type: "integer", required: false, default: 0, description: "A gridded file's time step, from 0. Not with date." },
      { name: "date", type: "string", required: false, description: "The time step nearest this date. Not with t1." },
      { name: "layer", type: "string", required: false, description: "A vector file's layer, by name or number; default its first." },
      { name: "classes", type: "boolean | object", required: false, description: "A raster of classes: true, false (a ramp), or names by value. Default: the file's color table or names, a known scheme (LU_INDEX, SCT_DOM, LANDMASK), or whole numbers fewer than 10." },
    ],
  },

  // ── raster: remote cloud-native reads (remote.mjs) ─────────────────────────
  // internal: retrieval plumbing for retrieve_data's gridded adapters. They take a
  // store URL instead of an input handle, so /ops leaves them out of list_geo_ops.
  // Common params: `url` + `format` (zarr | kerchunk | hdf5-series | netcdf3; hdf5-series also
  // `series`: {start, end, step, variables, coords}), or `stores` [{url, format, ...}]
  // concatenated along time; `start`/`end` (inclusive ISO) or `time` (nearest step);
  // `select` {dim: index} for extra dims; `maxChunks` (≤ HYDRO_REMOTE_MAX_CHUNKS).
  "raster.remoteZarrInfo": {
    internal: true,
    summary: "Metadata of a remote Zarr / kerchunk / HDF5-series store: variables (dims, shape, chunks, codec, units), time coverage and grid/feature extent. Reads .zmetadata and coordinate ends only.",
    returns: "inline",
    params: [
      { name: "url", type: "string", required: true, description: "Store root (zarr, kerchunk parquet dir or .json refs), a {YYYY}{MM}{DD}{HH} file template (hdf5-series) or one file in NetCDF's 64-bit offset format (netcdf3)." },
      { name: "format", type: "string", required: false, default: "zarr", description: "zarr | kerchunk | hdf5-series | netcdf3" },
      { name: "stores", type: "object[]", required: false, description: "Several stores concatenated along time, instead of url/format." },
      { name: "variables", type: "string[]", required: false, description: "Only describe these." },
      { name: "extent", type: "boolean|'full'", required: false, default: true, description: "Time/grid extent from coordinate ends; 'full' also scans feature lat/lon for a bbox." },
      { name: "head", type: "boolean", required: false, description: "hdf5-series: HEAD the first file for its size." },
    ],
  },
  "raster.remoteZarrPoint": {
    internal: true,
    summary: "Value series at points from a remote store: nearest grid cell (lat/lon or projected x/y grids) or nearest / given feature (reach, station) on 1-D feature stores. Fetches only the chunks holding the points.",
    returns: "inline — { times, points: [{ lat, lon, featureId?, values: {var: [...]}}], variables: [{name, units}] }",
    params: [
      { name: "url", type: "string", required: true },
      { name: "variable", type: "string", required: true, description: "Or `variables` (string[])." },
      { name: "points", type: "object[]", required: false, description: "[{lat,lon} | {featureId} | {index}]; or top-level lat/lon, featureId or index." },
      { name: "start", type: "string", required: false, description: "Inclusive ISO start (with end); or `time` for the nearest single step." },
      { name: "end", type: "string", required: false },
      { name: "coordsFrom", type: "object", required: false, description: "{url, format, variable}: a store whose feature lat/lon locate points on a store that has only ids." },
      { name: "maxDistanceKm", type: "number", required: false, description: "Refuse a nearest feature farther than this." },
    ],
  },
  "raster.remoteZarrWindow": {
    internal: true,
    summary: "A bbox window of a gridded remote variable at native resolution (every `stride`-th cell), one band per step or per time bin, as a GeoTIFF (or NetCDF) — same output convention as extractGrid.",
    returns: "raster handle",
    params: [
      { name: "url", type: "string", required: true },
      { name: "variable", type: "string", required: true },
      { name: "bbox", type: "[number,number,number,number]", required: true, description: "[minLon,minLat,maxLon,maxLat]; projected grids are windowed on the bbox's projected envelope." },
      { name: "time", type: "string", required: false, description: "One step (nearest); or start/end for several bands." },
      { name: "start", type: "string", required: false },
      { name: "end", type: "string", required: false },
      { name: "reduce", type: "string", required: false, default: "none", description: "none|mean|sum|min|max over the range (or within each bin)." },
      { name: "bin", type: "string", required: false, description: "ISO duration to aggregate steps into, e.g. PT3H, P1D, P1M." },
      { name: "stride", type: "number", required: false, default: 1, description: "Keep every n-th cell." },
      { name: "output", type: "string", required: false, default: "geotiff", description: "geotiff | netcdf" },
    ],
  },
  "raster.remoteZarrZonal": {
    internal: true,
    summary: "The mean of gridded variables over an area, at every time step: the cells whose center is inside a polygon (GeoJSON in lon/lat) or a box, weighted by ground area on a lon/lat grid. Fetches only the chunks holding the area.",
    returns: "inline — { times, values: {var: [...]}, variables: [{name, units}], cells, areaKm2, bbox, weighted, fewestCells }",
    params: [
      { name: "url", type: "string", required: true },
      { name: "variable", type: "string", required: true, description: "Or `variables` (string[])." },
      { name: "polygon", type: "object", required: false, description: "GeoJSON with a Polygon or MultiPolygon in lon/lat; or `bbox`." },
      { name: "bbox", type: "number[]", required: false, description: "[minLon, minLat, maxLon, maxLat], in place of polygon." },
      { name: "start", type: "string", required: false, description: "Inclusive ISO start (with end); or `time` for the nearest single step." },
      { name: "end", type: "string", required: false },
      { name: "maxChunks", type: "number", required: false, default: 64 },
    ],
  },
  "raster.remoteZarrFeatures": {
    internal: true,
    summary: "A table of feature (reach/station) values from a remote store with a feature dimension (NWM chrtout): features by id list, bbox or nearest-to-points, one row per feature and step (or bin), a column per variable.",
    returns: "table (JSON rows)",
    params: [
      { name: "url", type: "string", required: true },
      { name: "variables", type: "string[]", required: true },
      { name: "featureIds", type: "number[]", required: false },
      { name: "bbox", type: "[number,number,number,number]", required: false },
      { name: "points", type: "object[]", required: false },
      { name: "start", type: "string", required: true },
      { name: "end", type: "string", required: false },
      { name: "reduce", type: "string", required: false },
      { name: "bin", type: "string", required: false },
      { name: "stride", type: "number", required: false, description: "Keep every n-th selected feature." },
      { name: "maxFeatures", type: "number", required: false, default: 1000 },
    ],
  },

  // ── vector: turf-backed ──────────────────────────────────────────────────────
  "vector.buffer": {
    summary: "Buffer each feature by a distance measured on the ground, whatever the layer's CRS: the area within that distance of it.",
    returns: "vector handle",
    consumes: { kind: "vector", description: "points, lines or polygons (GeoJSON), in the CRS its crs member names, else lon/lat (projected coordinates in one that names none are refused); turf buffers on the globe: a projected layer goes through lon/lat and back" },
    produces: {
      kind: "vector",
      description:
        "a polygon per feature (a MultiPolygon where the buffer has parts), in the input's CRS, keeping its properties; overlapping buffers stay separate " +
        "(vector.dissolve merges them). A zone for raster.zonalStats, raster.clipToPolygon or vector.clip-to-polygon (handleB)",
    },
    example: { params: { distance: 5, units: "kilometers" }, input: "a gauge's point from retrieve_data(source=\"nldi\", datatype=\"getFeature\"), to get the area within 5 km of it" },
    params: [
      { name: "distance", aliases: ["radius"], type: "number", required: true, units: "`units`", example: 5, description: "The distance on the ground. Negative shrinks polygons and drops points, lines and polygons too small to keep: compare the reply's feature count." },
      { name: "units", type: "string", required: false, default: "kilometers", allowed: ["kilometers", "meters", "miles", "feet", "nauticalmiles"], example: "meters", description: "The unit of distance." },
    ],
  },
  "vector.simplify": {
    summary: "Simplify lines and polygon outlines: drop the vertices that move the shape by less than a tolerance (Douglas-Peucker).",
    returns: "vector handle",
    consumes: { kind: "vector", description: "lines or polygons (GeoJSON), in any CRS" },
    produces: { kind: "vector", description: "the same features with fewer vertices, in the input's CRS, keeping their properties" },
    notes: "The tolerance is in the layer's own coordinate units: degrees for lon/lat (0.01 is about 1 km), meters for most projected layers.",
    example: { params: { tolerance: 0.001 }, input: "a basin boundary traced cell by cell, to smooth its steps" },
    params: [
      { name: "tolerance", type: "number", required: false, default: 0.01, min: 0, example: 0.001, description: "How far a vertex may lie from the simplified line and still be dropped, in the layer's coordinate units." },
      { name: "highQuality", type: "boolean", required: false, default: false, example: true, description: "true skips a faster first pass that can drop more than the tolerance allows." },
    ],
  },
  "vector.dissolve": {
    summary: "Merge polygons that touch or overlap into one, e.g. sub-basins into their basin. With column, only polygons sharing that property's value are merged.",
    returns: "vector handle",
    consumes: { kind: "vector", description: "polygons (GeoJSON), in any CRS; other geometries are left out" },
    produces: {
      kind: "vector",
      description:
        "one polygon per connected group, in the input's CRS; polygons that don't touch stay separate. Only column's value is kept as a property (as it was " +
        "written); polygons without it merge among themselves, with none; without column, none. The reply names the properties left out. The merged basin goes to raster.zonalStats or raster.clipToPolygon as handleB",
    },
    example: { params: {}, input: "the HUC-12 polygons of a basin from retrieve_data(source=\"wbd\", datatype=\"huc12\"), to merge them into one" },
    params: [{ name: "column", aliases: ["propertyName"], type: "string", required: false, example: "states", description: "The property: merge only polygons with the same value of it. Without it, every polygon that touches or overlaps another is merged." }],
  },
  "vector.centroid": {
    summary: "The center point of each feature: a polygon's center of area, e.g. a basin's centroid.",
    returns: "vector handle",
    consumes: { kind: "vector", description: "polygons, lines or points (GeoJSON), in any CRS" },
    produces: {
      kind: "vector",
      description:
        "one point per feature, in the input's CRS, keeping its properties: a polygon's center of area (a MultiPolygon's over all its parts, holes left out); " +
        "for a line or points, the mean of the vertices. For one feature the reply's bbox is [x, y, x, y], the point itself: in EPSG:4326 (vector.reproject " +
        "first if not) it is raster.extractPoint's lat/lon. A basin's outlet, for raster.watershed, is its gauge, not its centroid",
    },
    notes: "The center of a crescent-shaped polygon can lie outside it: vector.clip-to-polygon (the point, the polygon as handleB) shows whether it is inside.",
    example: { params: {}, input: "a basin polygon from retrieve_data(source=\"nldi\", datatype=\"getBasin\")" },
    params: [],
  },
  "vector.clip-to-bbox": {
    summary: "Keep what lies in a longitude/latitude box: the points inside it, and the part of each line and polygon inside it. To cut to a polygon layer use vector.clip-to-polygon.",
    aliases: ["vector.bbox-clip"],
    returns: "vector handle",
    consumes: { kind: "vector", description: "points, lines or polygons (GeoJSON), in the CRS its crs member names, else lon/lat (projected coordinates in one that names none are refused)" },
    produces: { kind: "vector", description: "the features in the box, lines and polygons cut at its edge, in the input's CRS, keeping their properties as they were (a length or area field stays the whole feature's: gdal.vector.sql measures the part, ST_Length(geometry, 1))" },
    example: { params: { bbox: [-92, 41, -91, 42] }, input: "gauges from retrieve_data(source=\"nhdplus\", datatype=\"gages\"), to keep those in the box" },
    params: [{ name: "bbox", type: "[number,number,number,number]", required: true, units: "degrees", example: [-92, 41, -91, 42], description: "[minLon,minLat,maxLon,maxLat], in lon/lat whatever the layer's CRS." }],
  },
  "vector.attribute-filter": {
    summary: "Keep the features whose property meets a comparison, e.g. drainage area above a value.",
    returns: "vector handle",
    consumes: { kind: "vector", description: "features with properties (GeoJSON)" },
    produces: { kind: "vector", description: "the features that match, unchanged, in the input's CRS" },
    notes: "A feature without the property, or (against a number) with text that is no number, matches only '!='; the reply counts the text cells.",
    example: { params: { column: "drainage_area", op: ">", value: 1000 }, input: "gauges from retrieve_data(source=\"nhdplus\", datatype=\"gages\"), with their drainage areas" },
    params: [
      { name: "column", type: "string", required: true, example: "drainage_area", description: "The property to compare." },
      { name: "op", type: "string", required: true, allowed: COMPARISON_OPS, example: ">" },
      { name: "value", type: "string|number", required: true, example: 1000, description: COMPARE_VALUE },
    ],
  },
  "vector.clip-to-polygon": {
    summary: "Keep the part of each feature inside a polygon from a second layer (handleB), e.g. the streams or gauges inside a basin. To cut to a box use vector.clip-to-bbox.",
    aliases: ["vector.clip"],
    returns: "vector handle",
    consumes: { kind: "vector", description: "points, lines or polygons (GeoJSON), in any CRS" },
    produces: { kind: "vector", description: "polygons and lines cut at the polygon's boundary, and the points inside it, in the input's CRS, keeping their properties" },
    handleB:
      "polygons to clip to, several taken together, in any CRS: e.g. a basin from retrieve_data(source=\"nldi\", datatype=\"getBasin\"), or the outline of " +
      "raster.watershed's mask (gdal.raster.polygonize, then gdal.vector.filter where 'DN = 1')",
    handleBKind: "vector",
    notes: "It cuts one feature at a time: a layer of thousands takes minutes (6,617 polygons, 97 s). gdal.vector.clip with like (the polygon's handle) does the same in under a second. A cut feature's properties are kept as they were: a length or area field (NHDPlus lengthkm) is the whole feature's, not the part kept; gdal.vector.sql measures the part (ST_Length(geometry, 1)).",
    example: { params: {}, input: "gauges from retrieve_data(source=\"nhdplus\", datatype=\"gages\"), with a basin from retrieve_data(source=\"nldi\", datatype=\"getBasin\") as handleB" },
    params: [],
  },
  "vector.spatial-join": {
    summary: "Give each feature the properties of the feature of a second layer (handleB) it intersects, is within or contains, e.g. the basin each gauge is in.",
    returns: "vector handle",
    consumes: { kind: "vector", description: "the features to add properties to (GeoJSON): points, lines or polygons, single or multi-part, in any CRS" },
    produces: { kind: "vector", description: "the same features, each with the properties of the first matching feature of the second layer, and _matched 1 or 0 (vector.attribute-filter on _matched keeps the matched ones). A property both layers have keeps the first layer's value; the second's is <name>_2" },
    handleB: "the vector layer to take properties from, in any CRS",
    handleBKind: "vector",
    example: { params: { predicate: "within" }, input: "gauges from retrieve_data(source=\"nhdplus\", datatype=\"gages\"), with HUC-12 polygons from retrieve_data(source=\"wbd\", datatype=\"huc12\") as handleB" },
    params: [
      { name: "predicate", type: "string", required: false, default: "intersects", allowed: ["intersects", "within", "contains"], example: "within", description: "How a feature must relate to the second layer's feature." },
    ],
  },
  "vector.reproject": {
    summary: "Reproject a vector layer: transform its coordinates to another CRS, e.g. lon/lat to UTM.",
    returns: "vector handle",
    consumes: { kind: "vector", description: "any vector layer (GeoJSON): lon/lat unless it names its CRS in a crs member" },
    produces: { kind: "vector", description: "the same features with coordinates in the target CRS, which the GeoJSON then names (lon/lat by naming none)" },
    example: { params: { "output-crs": "EPSG:5070" }, input: "a basin polygon from retrieve_data(source=\"nldi\", datatype=\"getBasin\") (lon/lat)" },
    params: [
      { name: "output-crs", aliases: ["toCrs", "dstCrs"], type: "string", required: true, example: "EPSG:3857", description: "The target CRS: an EPSG code or a PROJ string." },
      { name: "input-crs", aliases: ["fromCrs", "srcCrs"], type: "string", required: false, example: "EPSG:26915", description: "Only for a layer that names no CRS and isn't lon/lat: the CRS its coordinates are in. Leave it out otherwise; one that differs from the CRS the layer names is refused." },
    ],
  },
  "vector.to-table": {
    summary: "A layer's properties as a table, a row per feature, with its coordinates if asked: for the table ops (filter, join, groupby-aggregate) and make_chart.",
    returns: "table handle",
    consumes: { kind: "vector", description: "any vector layer (GeoJSON)" },
    produces: { kind: "table", description: "a row per feature with its properties as columns; with geometry, x and y or wkt columns too (named _x and so on when a property has the name)" },
    example: { params: { geometry: "xy" }, input: "gauges from retrieve_data(source=\"nhdplus\", datatype=\"gages\")" },
    params: [
      {
        name: "geometry", type: "string", required: false, default: "none", allowed: ["none", "xy", "wkt"], example: "xy",
        description: "xy adds x and y columns: a point's coordinates, a polygon's center of area, a line's centroid; wkt adds the geometry as WKT. In the layer's CRS.",
      },
    ],
  },

  // ── table: arquero-backed ────────────────────────────────────────────────────
  "table.filter": {
    summary: "Keep the rows whose column meets a comparison, e.g. the days with flow above a threshold.",
    returns: "table handle",
    consumes: { kind: "table", description: TABLE_INPUT },
    produces: { kind: "table", description: "the rows that match, unchanged" },
    notes: "A row with nothing in the column, or (against a number) text that is no number such as 'Ice', matches only '!='; the reply counts the text cells.",
    example: { params: { column: "flow", op: ">=", value: 100 }, input: "a table with a flow column" },
    params: [
      { name: "column", type: "string", required: true, example: "flow", description: "The column to compare." },
      { name: "op", type: "string", required: true, allowed: COMPARISON_OPS, example: ">=" },
      { name: "value", type: "string|number", required: true, example: 100, description: COMPARE_VALUE },
    ],
  },
  "table.select": {
    summary: "Keep only some columns of a table, in the order given.",
    returns: "table handle",
    consumes: { kind: "table", description: TABLE_INPUT },
    produces: { kind: "table", description: "every row, with only the columns named" },
    example: { params: { columns: ["site", "flow"] }, input: "a table with more columns than are needed" },
    params: [{ name: "columns", type: "string[]", required: true, example: ["site", "flow"], description: "The columns to keep." }],
  },
  "table.rename": {
    summary: "Rename columns of a table.",
    returns: "table handle",
    consumes: { kind: "table", description: TABLE_INPUT },
    produces: { kind: "table", description: "the same rows and values under the new column names" },
    notes: "A new name another column already has is refused: it would replace that column.",
    example: { params: { map: { "00060": "flow_cfs" } }, input: "a table with a column named by a USGS parameter code" },
    params: [{ name: "map", type: "object", required: true, example: { "00060": "flow_cfs" }, description: "{ oldName: newName }, names as text, one entry per column to rename." }],
  },
  "table.sort": {
    summary: "Sort the rows of a table by one or more columns, e.g. to rank flows from largest to smallest.",
    returns: "table handle",
    consumes: { kind: "table", description: TABLE_INPUT },
    produces: { kind: "table", description: "the same rows in order: numbers by size (numbers held as text too), times by time, text by letters; text among numbers ('Ice' in a flow column), and rows with nothing in the column, last in either order; rows that tie keep their order" },
    example: { params: { by: ["flow"], desc: true }, input: "a table with a flow column, largest first" },
    params: [
      { name: "by", type: "string[]", required: true, example: ["flow"], description: "The columns to sort by, the first deciding, the next breaking its ties." },
      { name: "desc", type: "boolean", required: false, default: false, example: true, description: "true sorts from largest to smallest, in every column." },
    ],
  },
  "table.dedupe": {
    summary: "Drop duplicate rows of a table, keeping the first of each.",
    returns: "table handle",
    consumes: { kind: "table", description: TABLE_INPUT },
    produces: { kind: "table", description: "the rows that differ: in every column, or with keys, in those columns (the first row of each combination is kept whole)" },
    notes: "Rows are duplicates when their cells are written alike: '2024-06-01' and '2024-06-01T00:00Z' are different.",
    example: { params: { keys: ["site"] }, input: "a table with several rows per site, to keep one row for each" },
    params: [{ name: "keys", type: "string[]", required: false, example: ["site"], description: "Rows are duplicates when they match in these columns. Without it, in all columns." }],
  },
  "table.head": {
    summary: "The first rows of a table.",
    returns: "table handle",
    consumes: { kind: "table", description: TABLE_INPUT },
    produces: { kind: "table", description: "the first n rows, in the table's order" },
    example: { params: { n: 5 }, input: "a sorted table, to keep its top five" },
    params: [{ name: "n", type: "integer", required: false, default: 10, min: 1, units: "rows", example: 5, description: "How many rows." }],
  },
  "table.groupby-aggregate": {
    summary: "Group the rows by one or more columns and reduce each group to one row: a sum, mean, min, max, median, count or standard deviation per group, e.g. the mean flow per site.",
    returns: "table handle",
    consumes: { kind: "table", description: TABLE_INPUT },
    produces: { kind: "table", description: "one row per group: the group columns, then one column per aggregate" },
    notes:
      "Empty cells are left out of an aggregate: count with a col counts the cells that hold something, count without one every row. A number held as text " +
      "is a number; other text ('<0.01') is left out, and the reply counts it. stdev is the sample standard deviation. Groups are exact values: groupBy on `time` gives a row per timestamp, and a series has no month or " +
      "year column, so a series' monthly or annual statistics are list_analysis_functions'.",
    example: { params: { groupBy: ["site"], aggregates: { mean_flow: { fn: "mean", col: "flow" }, days: { fn: "count" } } }, input: "a table with site and flow columns" },
    params: [
      { name: "groupBy", type: "string[]", required: true, example: ["site"], description: "The columns whose values define a group." },
      {
        name: "aggregates", type: "object", required: true, example: { mean_flow: { fn: "mean", col: "flow" } },
        description: "{ outputColumn: { fn, col } }, one entry per result column, named unlike the groupBy columns (refused). fn is one of sum, mean, min, max, median, count, stdev; col is the column it reads (count needs none).",
      },
    ],
  },
  "table.derive": {
    summary: "Add a column computed from two others, or from a column and a number, e.g. flow times 0.0283 to convert units.",
    returns: "table handle",
    consumes: { kind: "table", description: TABLE_INPUT },
    produces: { kind: "table", description: "the same rows with the new column; a number held as text is a number, and a cell with no result (an empty operand, text that is no number such as '<1', a division by 0) is empty" },
    example: { params: { newCol: "flow_m3s", left: "flow_cfs", op: "*", right: 0.0283168 }, input: "a table with a flow_cfs column" },
    params: [
      { name: "newCol", type: "string", required: true, example: "flow_m3s", description: "Name of the new column. An existing name is overwritten." },
      { name: "left", type: "string|number", required: true, example: "flow_cfs", description: "A column name, or a number." },
      { name: "op", type: "string", required: true, allowed: ["+", "-", "*", "/"], example: "*" },
      { name: "right", type: "string|number", required: true, example: 0.0283168, description: "A column name, or a number." },
    ],
  },
  "table.join": {
    summary: "Join a table with a second one (handleB) on a key column: each row gains the matching row's columns, e.g. site information onto flow records, or two gauges' series side by side on time.",
    returns: "table handle",
    consumes: { kind: "table", description: TABLE_INPUT },
    produces: { kind: "table", description: "the joined rows: one key column when both tables name it alike, and the other columns of both; a column both have becomes name_1 and name_2" },
    handleB: "the table to join with, read as the input is (a stored timeseries too); every matching row joins, so a key repeated in it repeats the row",
    handleBKind: "table",
    notes: "Keys match by value: 5454500 meets '05454500', and a date meets midnight (UTC) of its day in a column of times, not its other hours.",
    example: { params: { on: "site", how: "left" }, input: "a table of flows by site, with a table of site names as handleB" },
    params: [
      { name: "on", type: "string|string[]|[string[],string[]]", required: true, example: "site", description: "The key column both tables have; a list of them (e.g. [\"site\", \"date\"]) for several; or [leftKeys, rightKeys], two lists, when the names differ." },
      {
        name: "how", type: "string", required: false, default: "inner", allowed: ["inner", "left", "right", "full"], example: "left",
        description: "Which rows to keep: inner only those with a match; left every row of the first table; right every row of the second; full every row of both.",
      },
    ],
  },
  "table.to-vector": {
    summary:
      "Make a vector layer of a table: a point per row from coordinate columns (stations, gauges, sampling sites), any geometry from a geometry " +
      "column, lines or polygons from vertex rows, or a rectangle per row from extent columns.",
    returns: "vector handle",
    consumes: { kind: "table", description: TABLE_INPUT },
    produces: {
      kind: "vector",
      description:
        "GeoJSON features, each with the row's other columns as properties (a line or polygon: the columns with one value in all its rows, and its vertex count), " +
        "in crs; the reply says which columns were used and which rows were left out and why",
    },
    notes:
      "Without x, y, geometry or bbox, a longitude and a latitude column are found by name (lon/lat, longitude/latitude, dec_long_va/dec_lat_va, " +
      "LongitudeMeasure/LatitudeMeasure), else a geometry column. Observations whose coordinates are in another table (NOAA's daily summaries and its " +
      "stations) take table.join on the station id first. Then gdal.vector.grid.* interpolates the points to a grid: reproject them first " +
      "(gdal.vector.reproject, e.g. EPSG:5070) for a radius in meters.",
    example: { params: { x: "longitude", y: "latitude" }, input: "a table of stations with longitude and latitude columns" },
    params: [
      { name: "x", type: "string", required: false, example: "longitude", description: "The x (longitude, easting) column. With y; found by name when both are left out." },
      { name: "y", type: "string", required: false, example: "latitude", description: "The y (latitude, northing) column." },
      { name: "z", type: "string", required: false, example: "elevation", description: "A third coordinate's column, e.g. elevation." },
      { name: "geometry", type: "string", required: false, example: "wkt", description: "A column holding each row's geometry: WKT or EWKT, WKB as hex, GeoJSON, or Esri JSON (x/y, paths, rings). Alone, without x, y, bbox or groupBy." },
      { name: "shape", type: "string", required: false, default: "point", allowed: ["point", "line", "polygon"], example: "line", description: "line or polygon joins the rows' x/y vertices into one feature per groupBy value (the whole table without it); a polygon's ring is closed." },
      { name: "groupBy", type: "string", required: false, example: "track_id", description: "With shape line or polygon: the column naming the feature each vertex row belongs to." },
      { name: "orderBy", type: "string", required: false, example: "station_m", description: "With shape line or polygon: the column that orders the vertices (distance, time, sequence); the rows' order without it." },
      { name: "bbox", type: "string[]", required: false, example: ["minx", "miny", "maxx", "maxy"], description: "Four columns, west, south, east, north: a rectangle per row." },
      { name: "output-crs", aliases: ["crs"], type: "string", required: false, default: "EPSG:4326", example: "EPSG:26915", description: "The CRS the coordinates are in (nothing is reprojected). A geometry column's own (EWKT's SRID, Esri's spatialReference) when it names one." },
    ],
  },
  "table.pivot": {
    summary: "Long to wide: turn the values of one column into columns, e.g. one row per date with a column per site.",
    returns: "table handle",
    consumes: { kind: "table", description: TABLE_INPUT },
    produces: { kind: "table", description: "one row per group: the group columns and a column for each value of `on`, named by it (names that are whole numbers, e.g. years, come first); other columns are dropped, and a group with no row for a value has an empty cell" },
    notes: "Rows that land in one cell are combined by fn (sum unless given). Other text than numbers is left out, and so is a row with nothing in `on`.",
    example: { params: { on: "site", value: "flow", groupBy: ["date"] }, input: "a table with date, site and flow columns" },
    params: [
      { name: "on", type: "string", required: true, example: "site", description: "The column whose values become the new columns." },
      { name: "value", type: "string", required: true, example: "flow", description: "The column whose values fill them: numbers (a number held as text too) for every fn but count." },
      { name: "fn", type: "string", required: false, default: "sum", allowed: ["sum", "mean", "min", "max", "median", "count", "stdev"], example: "mean", description: "How the rows that land in one cell are combined; empty cells are left out, and stdev is the sample standard deviation." },
      { name: "groupBy", type: "string[]", required: false, example: ["date"], description: "The columns that identify an output row. Without it, the whole table becomes one row." },
    ],
  },
  "table.unpivot": {
    summary: "Wide to long: fold several columns into two, `key` (the column's name) and `value`, e.g. a column per site into key (the site) and value (the flow).",
    returns: "table handle",
    consumes: { kind: "table", description: TABLE_INPUT },
    produces: { kind: "table", description: "one row per input row and folded column: the other columns, then `key` (the folded column's name) and `value`; table.rename names them. A table that already has a key or value column it doesn't fold is refused (rename it first)" },
    example: { params: { columns: ["site_a", "site_b"] }, input: "a table with date and one flow column per site" },
    params: [{ name: "columns", type: "string[]", required: true, example: ["site_a", "site_b"], description: "The columns to fold." }],
  },
};

// ── finding an op: groups and keywords ───────────────────────────
// The group places an op in list_geo_ops's unfiltered list. The keywords are the words someone
// with a task would search by: the op's names in GIS and hydrology, and the task or result it
// serves. They are matched as whole phrases, so a single word is a keyword only when it names
// the op or its result ("watershed", "hillshade"), never an everyday word. A keyword is offered
// only for what the op does by its own description. They are not listed for callers; a search
// result names the ones it matched. Written from each op's own vocabulary; on 2026-10-09 more
// were added for the ideas the first two held-out sets' misses asked for, which made those
// tuning sets. None is written from the held-out set there is now
// (packages/mcp-server/test/geo-queries-heldout-3.ts). A keyword must keep two content words once
// "by", "per", "to" and the like are dropped, or be meant as one word: "by gauge" matches every
// query with a gauge in it. Order matters: ops that
// match a search equally are listed in this order.
export const G = {
  look: "Inspect and draw a raster",
  shape: "Reproject, clip, mask, mosaic and retype a raster",
  math: "Raster arithmetic, zonal and neighborhood statistics, gap filling",
  hydro: "Watersheds and streams",
  terrain: "Terrain",
  grids: "Gridded files (GRIB, NetCDF, Zarr)",
  vector: "Vector layers",
  table: "Tables",
  // GDAL's grid interpolators (src/gdal/overlay.mjs); none of ours is here.
  points: "Points to a grid (interpolation)",
};

/** The order groups are listed in. */
export const GROUP_ORDER = Object.values(G);

const SEARCH = {
  "raster.info": { group: G.look, keywords: ["raster metadata", "metadata", "inspect a raster", "contents of the file", "variables in the file", "list variables", "extent of the raster", "crs of the raster", "cell size", "resolution of the raster", "no-data value", "time steps in the file", "number of bands"] },
  // Not "map image": a map is the make_map tool's, which its summary names.
  "raster.render": { group: G.look, keywords: ["render", "picture of a raster", "image of a raster", "plot a raster", "plot the raster", "png", "colour map", "color map", "visualize a raster", "visualise a raster", "show the raster", "draw a raster", "raster to image"] },

  "raster.reproject": { group: G.shape, keywords: ["reproject", "reprojection", "reproject a raster", "change projection", "change crs", "change coordinate system", "to utm", "to albers", "equal area", "warp", "resample", "resampling", "regrid", "change resolution", "change cell size", "coarsen", "match another grid", "same grid", "align grids", "target grid", "to epsg", "to wgs84", "match resolution", "same resolution as", "raster to lat lon", "raster to lon lat", "grid to lat lon"] },
  "raster.clipToPolygon": { group: G.shape, keywords: ["clip raster to polygon", "clip a raster", "clip raster", "clip to polygon", "clip to basin", "clip to watershed", "clip to catchment", "cut raster to basin", "crop to polygon", "crop to basin", "crop raster", "crop", "mask to basin", "mask by polygon", "raster inside the basin", "raster within a polygon", "cutline", "subset raster by boundary", "crop to boundary", "crop to the basin boundary", "cut to a boundary", "clip to boundary"] },
  "raster.clipToPixelWindow": { group: G.shape, keywords: ["pixel window", "window of pixels", "rows and columns", "crop by rows and columns", "subset by pixel", "clip by pixel", "crop by pixel"] },
  "raster.mask": { group: G.shape, keywords: ["mask", "threshold a raster", "values above", "values below", "values between limits", "range of values", "keep a range", "cells above", "cells below", "elevation band", "elevation above", "binary mask", "0/1 mask", "reclassify", "set to no-data", "remove values"] },

  "raster.bandMath": { group: G.math, keywords: ["raster calculator", "band math", "raster arithmetic", "multiply a raster", "scale a raster", "divide a raster", "add a constant", "convert units of a raster", "raster unit conversion", "feet to metres", "feet to meters", "log of a raster", "clamp", "absolute value", "kelvin to celsius", "celsius to kelvin", "temperature conversion", "convert temperature", "mm to inches", "inches to mm", "subtract a constant", "offset a raster"] },
  "raster.algebra": { group: G.math, keywords: ["raster algebra", "map algebra", "two rasters", "difference of two rasters", "raster difference", "subtract rasters", "add rasters", "sum of two rasters", "ratio of two rasters", "divide two rasters", "multiply two rasters", "combine two rasters", "change between two grids", "difference between two rasters", "difference between two dems", "elevation change", "dem of difference", "change between two", "one raster minus another"] },
  "raster.zonalStats": { group: G.math, keywords: ["zonal statistics", "zonal stats", "zonal mean", "basin average", "basin mean", "areal average", "areal mean", "mean areal precipitation", "average over a polygon", "mean over a polygon", "average over the basin", "mean within a polygon", "statistics within a polygon", "polygon mean", "watershed average", "catchment average", "mean elevation of the basin", "basin average precipitation", "basin average rainfall", "average per polygon", "mean per polygon", "average per subbasin"] },

  "raster.watershed": { group: G.hydro, keywords: ["watershed", "catchment", "delineate", "delineation", "watershed delineation", "catchment delineation", "drainage basin", "drainage area", "contributing area", "upstream area", "basin above a gauge", "area draining to a point", "pour point", "watershed boundary", "catchment boundary", "basin boundary"] },
  "raster.fillSinks": { group: G.hydro, keywords: ["fill sinks", "fill depressions", "fill pits", "sink filling", "depression filling", "pit filling", "remove sinks", "condition the dem", "dem conditioning", "hydrologically correct dem", "depressionless dem"] },
  "raster.flowDirection": { group: G.hydro, keywords: ["flow direction", "flow directions", "d8", "d8 flow direction", "drainage direction", "direction of flow", "which way water flows", "which way water drains", "where water flows", "direction water flows", "downslope neighbour", "downslope neighbor"] },
  "raster.flowAccumulation": { group: G.hydro, keywords: ["flow accumulation", "accumulated flow", "upstream cells", "contributing cells", "upslope area", "drainage accumulation", "cells draining through"] },
  "raster.streamExtract": { group: G.hydro, keywords: ["stream network", "streams", "extract streams", "river network", "rivers", "channel network", "channels", "drainage network", "stream cells", "stream raster", "stream threshold", "define streams"] },
  "raster.vectorize": { group: G.hydro, keywords: ["vectorize", "vectorise", "polygonize", "polygonise", "raster to polygon", "raster to vector", "mask to polygon", "polygon from a raster", "polygon from raster", "polygon from a mask", "outline", "boundary polygon", "watershed polygon", "basin polygon", "trace the boundary"] },

  "raster.slope": { group: G.terrain, keywords: ["slope", "steepness", "gradient", "slope in degrees", "slope map", "terrain slope", "how steep"] },
  "raster.aspect": { group: G.terrain, keywords: ["aspect", "slope direction", "facing direction", "north facing", "south facing", "which way the slope faces", "orientation of slopes"] },
  "raster.hillshade": { group: G.terrain, keywords: ["hillshade", "shaded relief", "relief shading", "hill shading", "terrain shading"] },
  "raster.tri": { group: G.terrain, keywords: ["terrain ruggedness", "ruggedness", "ruggedness index", "tri", "rugged terrain"] },
  "raster.tpi": { group: G.terrain, keywords: ["topographic position", "topographic position index", "tpi", "ridges and valleys", "ridge or valley"] },
  "raster.roughness": { group: G.terrain, keywords: ["roughness", "terrain roughness", "surface roughness", "local relief", "elevation range in a neighbourhood"] },

  "raster.extractPoint": { group: G.grids, keywords: ["value at a point", "point value", "extract at a point", "sample at a point", "time series at a point", "timeseries at a point", "value at a location", "value at a gauge", "grid value at lat lon", "extract point", "point extraction", "netcdf at a point", "grib at a point"] },
  "raster.extractGrid": { group: G.grids, keywords: ["extract a grid", "grid from netcdf", "grid from grib", "netcdf to geotiff", "grib to geotiff", "zarr to geotiff", "netcdf", "grib", "grib2", "zarr", "subset a grid", "window of a grid", "one time step as a raster", "variable as a raster", "decode grib", "decode netcdf", "read netcdf", "read grib", "cut to a bounding box", "bounding box subset"] },
  "raster.aggregateGrid": { group: G.grids, keywords: ["aggregate over time", "temporal aggregation", "temporal mean", "time mean", "time average", "sum over time", "accumulate over time", "total over a period", "mean over a period", "average over time steps", "storm total", "accumulated precipitation grid", "maximum over time"] },
  "raster.trim": { group: G.grids, keywords: ["trim", "shrink a file", "reduce file size", "smaller file", "subset netcdf", "subset grib", "subset variables", "keep only some variables", "cut a netcdf", "cut a grib", "subset by time", "cut to a bounding box", "cut to a box"] },

  "vector.buffer": { group: G.vector, keywords: ["buffer", "buffer zone", "area within a distance", "distance around", "radius around", "zone around a point", "km around", "riparian buffer", "corridor", "within a distance of", "area near", "land near", "strip along", "along a river", "setback"] },
  "vector.clip-to-polygon": { group: G.vector, keywords: ["clip vector to polygon", "clip features to polygon", "clip a layer", "clip to polygon", "clip to basin", "features inside a polygon", "features inside the basin", "points in polygon", "points inside a polygon", "gauges inside the basin", "gauges in the basin", "streams inside the basin", "intersect layers", "intersection", "clip rivers", "clip streams", "clip lines to a polygon", "clip to study area", "features within the study area", "rivers inside", "inside the watershed", "inside the study area"] },
  "vector.clip-to-bbox": { group: G.vector, keywords: ["clip to a box", "clip to bbox", "clip to bounding box", "bounding box", "features in a box", "points in a box", "gauges in a box", "clip vector to extent", "subset by extent", "features within an extent", "within a lat lon box", "lat lon box", "inside a box"] },
  "vector.attribute-filter": { group: G.vector, keywords: ["filter features", "filter by attribute", "filter by property", "select features", "select by attribute", "attribute filter", "attribute query", "features where", "gauges where", "subset features", "query features", "keep features where", "select polygons by", "select by value", "filter features by value", "greater than"] },
  "vector.spatial-join": { group: G.vector, keywords: ["spatial join", "join by location", "point in polygon", "which polygon each point is in", "which basin each gauge is in", "assign basin to gauges", "attach attributes by location", "tag points with polygon", "overlay", "tag points", "tag stations", "tag gauges", "label points with a polygon", "polygon each point lies in", "basin of each station", "name of the basin each gauge is in"] },
  "vector.dissolve": { group: G.vector, keywords: ["dissolve", "merge polygons", "union of polygons", "union", "combine polygons", "merge features", "merge adjacent polygons", "merge sub-basins", "merge subbasins"] },
  "vector.centroid": { group: G.vector, keywords: ["centroid", "centroids", "centre point", "center point", "centre of a polygon", "center of a polygon", "polygon to point", "basin centroid"] },
  "vector.simplify": { group: G.vector, keywords: ["simplify", "simplification", "generalize", "generalise", "reduce vertices", "fewer vertices", "douglas peucker", "simplify geometry"] },
  "vector.reproject": { group: G.vector, keywords: ["reproject a layer", "reproject vector", "reproject", "reprojection", "change projection", "change crs", "change coordinate system", "transform coordinates", "convert coordinates", "to utm", "to albers", "lon lat to utm", "to epsg", "to wgs84", "transform a layer"] },
  "table.to-vector": {
    group: G.vector,
    keywords: [
      "table to points", "table to vector", "table to a layer", "table to layer", "points from a table", "make points", "create points", "stations to points",
      "gauges to points", "sites to points", "lat lon to points", "latitude longitude to points", "lon lat columns", "xy to points", "coordinates to points",
      "csv to points", "wkt to geometry", "wkt to vector", "geometry column", "make a layer from a table", "vertices to a line", "points to a line", "rows to a polygon",
      "extent to polygon", "bounding boxes to polygons", "station locations",
    ],
  },
  "vector.to-table": {
    group: G.vector,
    keywords: ["vector to table", "layer to table", "attribute table", "attributes to table", "feature properties", "properties as a table", "geojson to table", "export attributes", "features to rows", "coordinates of the points", "xy of points"],
  },

  "table.filter": { group: G.table, keywords: ["filter rows", "filter a table", "filter table", "rows where", "select rows", "keep rows", "subset rows", "rows above", "rows matching", "filter by value", "values above a threshold", "days above", "query a table", "greater than", "less than", "exceeds", "exceeds a threshold", "above a threshold", "below a threshold"] },
  "table.groupby-aggregate": { group: G.table, keywords: ["group by", "groupby", "group and aggregate", "aggregate", "aggregate by group", "mean per group", "sum per group", "count per group", "mean per site", "total per site", "average per site", "mean by site", "average by group", "total by group", "summarize by group", "summarise by group", "statistics per group", "roll up", "rollup", "monthly average", "monthly mean", "monthly total", "annual mean", "annual average", "annual total", "yearly total", "yearly mean", "count observations", "count records", "count rows per", "count in each year", "count per year", "average by month", "mean by month", "average by year", "average by gauge", "average by station", "mean by station", "average per station", "total per year"] },
  "table.join": { group: G.table, keywords: ["join tables", "join two tables", "join", "merge tables", "merge two tables", "combine tables", "left join", "inner join", "outer join", "join on", "merge on a key", "lookup", "join two series", "join series", "combine two timeseries", "align two series", "attach metadata", "attach columns", "attach attributes", "add columns from another table", "look up", "match records", "site metadata"] },
  "table.derive": { group: G.table, keywords: ["new column", "add a column", "computed column", "calculate a column", "derive a column", "column arithmetic", "multiply a column", "convert units of a column", "ratio of two columns", "difference of two columns", "sum of two columns"] },
  "table.pivot": { group: G.table, keywords: ["pivot", "long to wide", "wide table", "one column per site", "one column per", "cross tab", "crosstab", "reshape wide", "unstack", "spread", "spread into columns", "separate columns", "a column per station", "pivot wider"] },
  "table.unpivot": { group: G.table, keywords: ["unpivot", "wide to long", "long table", "melt", "fold columns", "stack columns", "reshape long", "gather columns", "pivot longer"] },
  "table.select": { group: G.table, keywords: ["select columns", "keep columns", "choose columns", "subset columns", "only some columns", "column subset"] },
  "table.rename": { group: G.table, keywords: ["rename columns", "rename a column", "rename", "change column names", "relabel columns"] },
  "table.sort": { group: G.table, keywords: ["sort", "sort rows", "sort a table", "sort by", "order rows", "rank", "ranking", "ascending", "descending", "largest first"] },
  "table.dedupe": { group: G.table, keywords: ["duplicates", "duplicate rows", "remove duplicates", "drop duplicates", "deduplicate", "dedupe", "distinct rows", "unique rows", "distinct values", "unique values", "repeated rows", "repeated records", "duplicate records", "remove repeats"] },
  "table.head": { group: G.table, keywords: ["first rows", "first n rows", "first few rows", "head", "top rows", "preview a table", "look at a table", "show rows"] },
};

// The internal ops are not listed, so they have no entry. Every other op must have one
// (test/server.test.mjs). `rank` carries this table's order to the server, which lists the ops
// and breaks ties by it.
Object.entries(SEARCH).forEach(([id, found], rank) => Object.assign(OP_META[id], found, { rank }));

// ── delisted: GDAL's twin does the same ─────────────────
// Left out of list_geo_ops and its search; describe_geo_op and run_geo_op still take the id, so
// stored lineage and existing calls keep working. The twin takes over the keywords. Not delisted,
// though decision 11 named them: raster.aspect (GDAL's takes a lon/lat DEM's cells as square, 4.5
// degrees off on the test valley) and vector.buffer (GDAL's distance is in degrees on a lon/lat
// layer; ours takes metres on any).
const DELISTED = {
  "raster.slope": { by: "gdal.raster.slope", why: "the same slope inside the DEM; GDAL interpolates the edge cells and the cells beside no-data, which this one leaves out or copies" },
  "raster.hillshade": { by: "gdal.raster.hillshade", why: "the same shading, within 0.6 of 255" },
  "raster.tri": { by: "gdal.raster.tri", why: "the same index with algorithm Wilson (GDAL's default is Riley)" },
  "raster.tpi": { by: "gdal.raster.tpi", why: "the same index inside the DEM" },
  "raster.roughness": { by: "gdal.raster.roughness", why: "the same roughness inside the DEM" },
  "raster.vectorize": { by: "gdal.raster.polygonize", why: "this one draws a hole in a mask as a second polygon over it; GDAL's polygon has the hole. Keep the DN = 1 polygons (gdal.vector.filter where 'DN = 1')" },
  "vector.simplify": { by: "gdal.vector.simplify", why: "the same Douglas-Peucker simplification, in the layer's units" },
};
Object.entries(DELISTED).forEach(([id, delisted]) => Object.assign(OP_META[id], { delisted }));

// The ops of our own added as files in added/, listed after the ones above, each with its own
// group and keywords; and the ones taken out in removed.mjs, which become internal: left out of
// list_geo_ops, and refused by describe_geo_op and run_geo_op, though the service's code can call them.
const RANKED = Object.keys(SEARCH).length;
ADDED_OPS.forEach((op, i) => {
  if (OP_META[op.id]) throw new Error(`${op.file}: ${op.id} is an op already.`);
  // An internal op is not listed, so it has no place in the list.
  OP_META[op.id] = op.internal ? metaOf(op) : { ...metaOf(op), group: op.group, keywords: op.keywords, rank: RANKED + i };
});
for (const [id, why] of Object.entries(REMOVED)) {
  if (id.startsWith("gdal.")) continue;
  if (!OP_META[id] || OP_META[id].internal) throw new Error(`removed.mjs: ${id} is not an op offered to callers.`);
  const { group, keywords, rank, delisted, ...rest } = OP_META[id];
  OP_META[id] = { ...rest, internal: true, removed: why };
}
