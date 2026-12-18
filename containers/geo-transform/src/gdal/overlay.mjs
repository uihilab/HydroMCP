// What a hydrology caller needs about GDAL's offered algorithms that GDAL's own catalog doesn't
// say: the group it is listed in beside our ops, the words it is found by,
// a call that works, and its pitfalls; and, where GDAL's description hides it, what a hydrology
// caller uses it for (`use`, added to the summary). Written by hand, like meta.mjs's keyword table; the rest
// of each descriptor comes from the catalog (ops.mjs).
//
// Every pitfall here was seen by running the algorithm on the spec suite's fixtures, and the
// spec suite holds it (packages/mcp-server/geo-specs/specs/gdal.ts). Every example runs there.
// An example's handle-valued params are written "<...>": a model puts a handle there.
//
// Keywords follow meta.mjs's rules: whole phrases a task is searched by, a single word only when
// it names the op or its result. GDAL's twin of one of our ops gets the same words, and is
// listed after ours (ties go by this table's order, after meta.mjs's).

import { G, NOT_ELEVATION } from "../ops/meta.mjs";
import { ADDED_GDAL, REMOVED } from "../ops/added.mjs";

/** GDAL's no-data handling, said once: most algorithms keep a raster's tag. */
const NO_TAG_ZERO = "A 3DEP DEM carries no no-data value, so cells GDAL can't fill come out 0 with nothing marking them missing";
/** The grid methods that take the points within a window around each cell. */
const WINDOW = new Set(["invdistnn", "average", "average-distance", "average-distance-points", "count", "maximum", "minimum", "range"]);
const LONLAT_DISTANCE = "Distances are in the layer's CRS units: degrees on a lon/lat layer (a distance of 100 is 100 degrees). Reproject to a projected CRS first (gdal.vector.reproject, e.g. EPSG:5070)";

export const OVERLAY = {
  // ── inspect and draw ──
  "raster.info": {
    group: G.look,
    keywords: ["raster metadata", "inspect a raster", "raster statistics", "band statistics", "histogram of a raster", "crs of the raster", "extent of the raster", "gdalinfo"],
    example: { params: { stats: true }, input: "a GeoTIFF raster" },
    pitfalls: "A NetCDF or HDF5 file with several variables opens as a container: its size is 512 x 512 and its variables are subdatasets (choose one with subdataset). raster.info of ours lists a gridded file's variables and time steps.",
  },
  "raster.compare": {
    group: G.look,
    keywords: ["compare two rasters", "raster differences", "are two rasters the same", "difference report", "rasters identical", "same raster", "two rasters identical"],
    example: { params: { reference: "<the raster to compare against>" }, input: "a raster" },
    pitfalls: "The reply's differences is the number of differences found (0: the same), and report lists them.",
  },
  "raster.pixel-info": {
    group: G.look,
    keywords: ["value at a pixel", "raster value at a point", "sample a raster at a point", "query a pixel", "pixel value", "gdallocationinfo", "value of a raster at a point", "value at a cell"],
    example: { params: { position: [-91.541, 41.65668], "position-crs": "EPSG:4326" }, input: "a DEM" },
    pitfalls: "position is a column and a row unless position-crs says otherwise: give position-crs EPSG:4326 for a lon/lat point.",
  },
  "raster.color-map": {
    group: G.look,
    keywords: ["apply a colour map", "apply a color map", "colour relief", "color relief", "colourize a raster", "colorize a raster", "rgb from values"],
    example: { params: { "color-map": "200 0 128 0\n250 139 69 19\n300 255 255 255" }, input: "a DEM" },
  },
  "raster.footprint": {
    group: G.look,
    keywords: ["raster footprint", "footprint", "extent polygon", "outline of the data", "coverage polygon", "valid data area"],
    example: { params: {}, input: "a raster" },
    pitfalls: "The outline of the cells that are not no-data: on a raster without a no-data value (a 0/1 mask, a 3DEP DEM) it is the whole rectangle. To outline a mask's 1-cells use gdal.raster.polygonize.",
  },

  // ── reproject, clip, resample ──
  "raster.reproject": {
    group: G.shape,
    keywords: ["reproject", "reproject a raster", "warp", "gdalwarp", "change projection", "change crs", "resample", "regrid", "change resolution", "match another grid"],
    example: { params: { "output-crs": "EPSG:5070", resampling: "bilinear" }, input: "a DEM" },
    pitfalls: "resampling defaults to nearest; use bilinear or cubic for a continuous surface such as a DEM. Cells the source doesn't cover are no-data only if the raster has a no-data value; " + NO_TAG_ZERO + " (raster.reproject of ours marks them NaN).",
  },
  "raster.clip": {
    group: G.shape,
    keywords: ["clip a raster", "clip raster", "clip to polygon", "clip to basin", "clip to watershed", "crop raster", "crop to polygon", "clip to bbox", "clip to a box", "cutline"],
    example: { params: { like: "<the basin outline (vector handle)>" }, input: "a DEM" },
    pitfalls: "Give one of bbox, window, geometry or like. bbox is in the raster's CRS unless bbox-crs says otherwise (raster.clipToPolygon of ours takes a polygon in any CRS). With a polygon (like or geometry) the cells outside it are masked; with only-bbox, just cut to its bounding box. Masked cells are no-data only if the raster has a no-data value: " + NO_TAG_ZERO + ", which reads as elevation 0 (raster.clipToPolygon of ours marks them NaN).",
  },
  "raster.resize": {
    group: G.shape,
    keywords: ["resize a raster", "change raster size", "resample to a size", "coarsen a raster", "downsample", "upsample"],
    example: { params: { size: ["50%", "50%"], resampling: "average" }, input: "a DEM" },
    pitfalls: "resampling defaults to nearest, which samples rather than averages: use average to coarsen a continuous surface. Sizes in % round down.",
  },
  "raster.mosaic": {
    group: G.shape,
    keywords: ["mosaic", "merge rasters", "mosaic tiles", "combine tiles", "join adjacent rasters", "gdal_merge"],
    example: { params: { input: ["<a neighbouring tile (raster handle)>"], "output-nodata": [-9999] }, input: "a raster tile" },
    pitfalls: "The tiles must share a CRS (reproject first). resolution is same (the default: the tiles must share a cell size), highest, lowest, average, common, or 'xres,yres'. " +
      `Ground no tile covers (the corners of lon/lat tiles mosaicked in UTM) is the tiles' no-data value; ${NO_TAG_ZERO}: pass output-nodata (e.g. [-9999]).`,
  },
  "raster.stack": {
    group: G.shape,
    keywords: ["stack rasters", "layer stack", "multiband raster", "stack bands", "combine rasters as bands"],
    example: { params: { input: ["<another raster on the same grid>"] }, input: "a raster" },
    pitfalls: "The result has one band per input; the reply's values are band 1's.",
  },
  "raster.select": {
    group: G.shape,
    keywords: ["select bands", "extract a band", "band subset", "reorder bands", "one band of a multiband raster", "pick a band"],
    example: { params: { band: ["1"] }, input: "a multiband raster" },
  },
  "raster.set-type": {
    group: G.shape,
    keywords: ["change data type", "convert data type", "set raster type", "to float32", "to integer"],
    example: { params: { "output-data-type": "Float32" }, input: "a raster" },
    pitfalls: "A type that can't hold a value clamps it, the no-data value too: -9999 cells cast to UInt16 become 0 while the tag stays -9999, so they read as 0. Cast to a type that holds the no-data value, or set it first.",
  },
  "raster.scale": {
    group: G.shape,
    keywords: ["rescale values", "stretch values", "scale pixel values", "linear stretch", "rescale raster values"],
    example: { params: { "input-min": 200, "input-max": 300, "output-min": 0, "output-max": 255, "output-data-type": "UInt8" }, input: "a DEM" },
    pitfalls: "input-min and input-max go together. No-data cells are scaled like values: -9999 clamps to output-min while the tag stays -9999. Not the inverse of gdal.raster.unscale, which applies a scale and offset stored in the file.",
  },
  "raster.unscale": {
    group: G.shape,
    keywords: ["apply scale and offset", "unpack values", "unscale"],
    example: { params: {}, input: "a raster stored with a scale and offset" },
    pitfalls: "Changes nothing on a raster without a stored scale and offset (a GeoTIFF from our ops).",
  },

  // ── arithmetic, statistics, cleaning ──
  "raster.calc": {
    group: G.math,
    keywords: ["raster calculator", "map algebra", "raster expression", "band math", "raster arithmetic", "combine rasters with an expression", "gdal_calc"],
    example: { params: { calc: ["A * 0.3048"], "propagate-nodata": true }, input: "a DEM in feet (A)" },
    pitfalls: "No-data cells are computed like any value (a -9999 cell times 2 is -19998) unless propagate-nodata is true. The run's handle is A; params.input adds B, C, ... in order.",
  },
  "raster.zonal-stats": {
    group: G.math,
    keywords: ["zonal statistics", "zonal stats", "basin average", "areal average", "mean areal precipitation", "average over a polygon", "statistics within a polygon", "watershed average", "statistics per zone"],
    example: { params: { zones: "<the basins (vector handle)>", stat: ["mean", "min", "max"], "include-field": ["name"] }, input: "a precipitation or elevation raster" },
    pitfalls: "One row per zone, with the statistics only, and the reply lists the rows: include-field carries the zones' attributes (a basin's name) and include-geom its polygon. Polygon zones in another CRS are reprojected to the raster's by the service (GDAL itself would give no cells). The zones may be a raster of zone ids. pixels: fractional weighs cells by how much of them is inside, all-touched counts every cell a polygon touches. weighted_* need weights. raster.zonalStats of ours gives one zone's count, sum, mean, min and max inline.",
  },
  "raster.reclassify": {
    group: G.math,
    keywords: ["reclassify", "reclassification", "classify values", "value ranges to classes", "recode a raster", "slope classes", "elevation classes"],
    example: { params: { mapping: "[0,5)=1; [5,15)=2; [15,inf]=3; NO_DATA=NO_DATA" }, input: "a slope raster" },
    pitfalls: "mapping is written in place: '[low,high)=value' entries separated by ';'. A range from -inf catches the no-data value (-9999 becomes a class): start the ranges above it and add NO_DATA=NO_DATA (which needs the raster to have a no-data value, as GDAL's slope does). A value no entry covers is refused unless 'default=' is given.",
  },
  "raster.neighbors": {
    group: G.math,
    keywords: ["focal statistics", "moving window", "neighbourhood statistics", "neighborhood statistics", "smooth a raster", "convolution", "kernel filter", "low pass filter"],
    example: { params: { kernel: ["equal"], size: 5, method: ["mean"] }, input: "a DEM" },
    pitfalls: "kernel is a name (equal, gaussian, u, v, edge1, edge2, sharpen, unsharp-masking) or a matrix '[[1,1,1],[1,1,1],[1,1,1]]'; size is odd, and gaussian takes 3 or 5.",
  },
  "raster.proximity": {
    group: G.math,
    keywords: ["proximity", "distance raster", "distance to", "euclidean distance", "distance to streams", "distance to nearest"],
    example: { params: { "target-values": [1], "distance-units": "geo" }, input: "a 0/1 stream mask (raster.streamExtract)" },
    pitfalls: "Distances are in pixels unless distance-units is geo (the CRS's units). target-values names the cells measured to; without it, every non-zero cell. Cells beyond max-distance are no-data: -9999 unless nodata says otherwise (GDAL would write 65535, untagged).",
  },
  "raster.fill-nodata": {
    group: G.math,
    keywords: ["fill no-data", "fill nodata", "fill gaps", "fill holes", "interpolate missing cells", "fill missing values"],
    example: { params: { "max-distance": 50 }, input: "a DEM with no-data holes" },
    pitfalls: "Only cells tagged no-data are filled, from up to max-distance pixels away (default 100). A raster without a no-data value has nothing to fill. mask is a raster.",
  },
  "raster.sieve": {
    group: G.math,
    keywords: ["sieve", "remove small regions", "remove speckle", "minimum mapping unit", "remove small patches"],
    example: { params: { "size-threshold": 10 }, input: "a 0/1 mask or a classified raster" },
  },

  // ── watersheds, streams, terrain ──
  "raster.polygonize": {
    group: G.hydro,
    keywords: ["polygonize", "polygonise", "raster to polygon", "raster to vector", "mask to polygon", "polygon from a mask", "watershed polygon", "gdal_polygonize"],
    example: { params: {}, input: "a 0/1 mask (raster.watershed, raster.mask with binary)" },
    pitfalls: "Each region of equal value becomes a polygon with the value in DN (attribute-name): give it a mask or classes, not a continuous raster, where every cell is its own polygon (441 of them on a 21 x 21 DEM). The 0 cells are polygons too: keep DN = 1 with gdal.vector.filter (where 'DN = 1'). Cells touching at a corner are one region (connect-diagonal-pixels, the service's default), as a D8 stream network needs.",
  },
  "raster.slope": {
    group: G.terrain,
    notFrom: NOT_ELEVATION,
    keywords: ["slope", "steepness", "gradient", "slope in degrees", "slope in percent", "terrain slope", "gdaldem slope"],
    example: { params: { unit: "degree" }, input: "a DEM in a projected CRS (metres)" },
    pitfalls: "Elevations must be in metres (the cells' unit): feet give a wrong slope, so convert first (gdal.raster.calc 'A * 0.3048'). Edge cells are interpolated unless no-edges. On a lon/lat DEM the cell size is converted to metres, but gdal.raster.aspect's is not. xscale and yscale go together.",
  },
  "raster.aspect": {
    group: G.terrain,
    notFrom: NOT_ELEVATION,
    keywords: ["aspect", "slope direction", "facing direction", "north facing", "south facing", "gdaldem aspect"],
    example: { params: {}, input: "a DEM in a projected CRS" },
    pitfalls: "Degrees clockwise from north. On a lon/lat DEM the cells are taken as square, so directions are off too: a wall facing 104.0 degrees on the ground at 41.7 N reads 108.4. Reproject first, or use raster.aspect of ours.",
  },
  "raster.hillshade": {
    group: G.terrain,
    notFrom: NOT_ELEVATION,
    keywords: ["hillshade", "shaded relief", "relief shading", "hill shading", "gdaldem hillshade"],
    example: { params: {}, input: "a DEM in a projected CRS" },
  },
  "raster.tri": {
    group: G.terrain,
    notFrom: NOT_ELEVATION,
    keywords: ["terrain ruggedness", "ruggedness index", "tri"],
    example: { params: { algorithm: "Wilson" }, input: "a DEM" },
    pitfalls: "algorithm defaults to Riley (the root of the summed squared differences: 7.75 on the test valley's wall), not Wilson (their mean: 2.5).",
  },
  "raster.tpi": {
    group: G.terrain,
    notFrom: NOT_ELEVATION,
    keywords: ["topographic position", "topographic position index", "tpi", "ridges and valleys"],
    example: { params: {}, input: "a DEM" },
  },
  "raster.roughness": {
    group: G.terrain,
    notFrom: NOT_ELEVATION,
    keywords: ["roughness", "terrain roughness", "local relief"],
    example: { params: {}, input: "a DEM" },
  },
  "raster.contour": {
    group: G.terrain,
    notFrom: NOT_ELEVATION,
    keywords: ["contour", "contours", "contour lines", "isolines", "elevation contours", "isohyets", "gdal_contour"],
    example: { params: { interval: 10, "elevation-name": "elev" }, input: "a DEM" },
    pitfalls: "Give one of interval, levels or exp-base. The lines carry only an ID unless elevation-name names a field for their value. polygonize gives the bands between contours instead of lines, with their range in min-name and max-name.",
  },
  "raster.viewshed": {
    group: G.terrain,
    notFrom: NOT_ELEVATION,
    keywords: ["viewshed", "line of sight", "visibility", "visible area", "what can be seen from"],
    example: { params: { position: [631280, 4614640], height: 10 }, input: "a DEM in a projected CRS" },
    pitfalls: "position is x,y in the DEM's CRS (metres on a UTM DEM; degrees only on a lon/lat one). An observer off the DEM still runs, with a warning.",
  },

  // ── gridded files ──
  "mdim.info": {
    group: G.grids,
    keywords: ["netcdf structure", "list arrays", "multidimensional info", "dimensions of a netcdf", "inspect a netcdf", "ncdump"],
    example: { params: {}, input: "a NetCDF file" },
    pitfalls: "NetCDF and HDF5 handles; not Zarr (raster.info of ours reads Zarr). The coordinate values (time as stored) come only with detailed and array, e.g. array: 'time'.",
  },
  "mdim.convert": {
    group: G.grids,
    keywords: ["convert netcdf", "subset a netcdf", "netcdf subset by value", "select an array", "multidimensional subset", "convert netcdf to zarr", "netcdf to zarr", "zarr to netcdf", "convert a netcdf file"],
    example: { params: { array: ["APCP_surface"], subset: ["time(442632,442637)"] }, input: "a NetCDF file" },
    pitfalls: "subset bounds are coordinate values in the file's own units (time as stored, e.g. hours since 1970), not dates: gdal.mdim.info with detailed and array gives them. raster.trim of ours cuts by step number, date and lon/lat box. NetCDF and HDF5 handles; not Zarr.",
  },
  "mdim.mosaic": {
    group: G.grids,
    keywords: ["mosaic netcdf", "join netcdf files", "concatenate netcdf", "merge netcdf files"],
    example: { params: { input: ["<a NetCDF of the next period>"] }, input: "a NetCDF file" },
    pitfalls: "The files must follow one another on a regularly spaced time axis, without overlap; a file of one step is refused. The result is a NetCDF.",
  },

  // ── vector layers ──
  "vector.info": {
    group: G.vector,
    keywords: ["layer information", "inspect a layer", "fields of a layer", "feature count", "ogrinfo", "what is in a vector layer", "vector layer contents", "inspect a vector layer"],
    example: { params: {}, input: "a vector layer" },
  },
  "vector.export-schema": {
    group: G.vector,
    keywords: ["layer schema", "field types", "attribute schema"],
    example: { params: {}, input: "a vector layer" },
  },
  "vector.buffer": {
    group: G.vector,
    keywords: ["buffer", "buffer zone", "area within a distance", "riparian buffer", "corridor"],
    example: { params: { distance: 100 }, input: "a stream layer in a projected CRS" },
    pitfalls: LONLAT_DISTANCE + ", or use vector.buffer of ours, which takes metres or kilometres on any layer. The result is MultiPolygon.",
  },
  "vector.clip": {
    group: G.vector,
    keywords: ["clip a layer", "clip features", "clip vector to polygon", "clip to basin", "clip to bbox", "features inside a polygon"],
    example: { params: { like: "<the basin outline (vector handle)>" }, input: "a stream or gauge layer" },
    pitfalls: "Give one of bbox, geometry or like; a like layer in another CRS is reprojected. bbox is in the layer's CRS unless bbox-crs says otherwise (vector.clip-to-bbox of ours takes lon/lat). In like-sql the layer is named like, quoted: SELECT * FROM \"like\". A cut feature's properties are kept as they were: a length or area field (NHDPlus lengthkm) is the whole feature's, not the part kept; gdal.vector.sql measures the part (ST_Length(geometry, 1)).",
  },
  "vector.layer-algebra": {
    group: G.vector,
    keywords: ["intersection", "union of layers", "overlay", "identity", "erase", "difference of layers", "symmetric difference", "intersect layers"],
    example: { params: { operation: "intersection", method: "<the other layer>" }, input: "a vector layer" },
    pitfalls: "A method layer in another CRS is reprojected to the input's by the service (GDAL itself would compare the coordinates as they are).",
  },
  "vector.dissolve": {
    group: G.vector,
    keywords: ["dissolve", "dissolve internal boundaries", "union the parts of a feature", "merge multipart features", "multipart features"],
    example: { params: {}, input: "a polygon layer" },
    pitfalls: "Unions the parts within each feature, not separate features: three adjacent sub-basins stay three. Run gdal.vector.combine first, or use vector.dissolve of ours, to merge features.",
  },
  "vector.combine": {
    group: G.vector,
    keywords: ["combine features", "multipart features", "collect geometries"],
    example: { params: {}, input: "a vector layer" },
  },
  "vector.concat": {
    group: G.vector,
    keywords: ["concatenate layers", "append layers", "merge layers", "combine layers"],
    example: { params: { input: ["<another layer>"] }, input: "a vector layer" },
  },
  "vector.explode-collections": {
    group: G.vector,
    keywords: ["explode", "multipart to singlepart", "split multipolygons"],
    example: { params: {}, input: "a layer of multipart features" },
  },
  "vector.convex-hull": {
    group: G.vector,
    keywords: ["convex hull", "hull around points"],
    example: { params: {}, input: "a layer made one feature by gdal.vector.combine" },
    pitfalls: "One hull per feature: on a layer of points each point is its own hull. Run gdal.vector.combine first for one hull around all of them.",
  },
  "vector.concave-hull": {
    group: G.vector,
    keywords: ["concave hull", "outline of points"],
    example: { params: { ratio: 0.3 }, input: "a layer made one feature by gdal.vector.combine" },
    pitfalls: "One hull per feature: on a layer of points each point is its own hull. Run gdal.vector.combine first for one hull around all of them.",
  },
  "vector.filter": {
    group: G.vector,
    keywords: ["filter features", "where clause", "features in a bbox"],
    example: { params: { where: "DN = 1" }, input: "a vector layer" },
  },
  "vector.select": {
    group: G.vector,
    keywords: ["select fields", "keep fields", "drop fields", "drop attribute fields", "remove fields"],
    example: { params: { fields: ["DN", "_ogr_geometry_"] }, input: "a vector layer" },
    pitfalls: "The geometry is kept only if _ogr_geometry_ is in fields (or with exclude, which drops the fields named).",
  },
  "vector.sql": {
    group: G.vector,
    use: "e.g. the area or length of features on the ground",
    keywords: [
      "sql on a layer", "query a layer with sql", "ogr sql", "spatialite sql",
      "polygon area", "area of a polygon", "area of a basin", "basin area", "watershed area", "measure area", "calculate area", "area in km2",
      "line length", "length of lines", "length of a line", "stream length", "total length", "measure length", "length in km", "perimeter",
    ],
    example: { params: { sql: ["SELECT DN, ST_Area(geometry, 1) / 1e6 AS area_km2 FROM input"], dialect: "SQLITE" }, input: "a polygon layer" },
    pitfalls:
      "The layer is named input. One statement: a second would be a second layer, which a result can't hold. dialect SQLITE gives SpatiaLite's functions (ST_Area, ST_Length, ST_Buffer). " +
      "Area and length on the ground, in any CRS: ST_Area(geometry, 1) in m² and ST_Length(geometry, 1) in m (without the 1, in the layer's units: square degrees on a lon/lat layer). " +
      "A query that leaves out the geometry ('SELECT SUM(ST_Length(geometry, 1)) / 1000 AS km FROM input') has its rows in the reply. A clipped line keeps its attributes whole: sum ST_Length, not a length field.",
  },
  "vector.reproject": {
    group: G.vector,
    keywords: ["reproject a layer", "reproject vector", "change projection", "transform coordinates", "ogr2ogr"],
    example: { params: { "output-crs": "EPSG:5070" }, input: "a vector layer" },
  },
  "vector.simplify": {
    group: G.vector,
    keywords: ["simplify", "generalize", "generalise", "reduce vertices", "douglas peucker"],
    example: { params: { tolerance: 30 }, input: "a polygon layer in a projected CRS" },
    pitfalls: "tolerance is in the layer's CRS units: degrees on a lon/lat layer.",
  },
  "vector.simplify-coverage": {
    group: G.vector,
    keywords: ["simplify a coverage", "simplify adjacent polygons", "simplify sub-basins"],
    example: { params: { tolerance: 30 }, input: "a layer of adjacent polygons" },
    pitfalls: "Keeps shared edges shared, unlike gdal.vector.simplify; tolerance in the layer's CRS units.",
  },
  "vector.segmentize": {
    group: G.vector,
    keywords: ["densify", "segmentize", "add vertices"],
    example: { params: { "max-length": 100 }, input: "a line or polygon layer" },
  },
  "vector.make-valid": {
    group: G.vector,
    keywords: ["make valid", "fix geometry", "repair geometry", "invalid polygons"],
    example: { params: {}, input: "a polygon layer" },
  },
  "vector.check-geometry": {
    group: G.vector,
    keywords: ["check geometry", "validate geometry", "find invalid geometry"],
    example: { params: {}, input: "a polygon layer" },
    pitfalls: "The result is the problems, a point each with its reason in error, not the layer: a valid layer gives no features.",
  },
  "vector.check-coverage": {
    group: G.vector,
    keywords: ["check coverage", "gaps and overlaps", "find gaps between polygons"],
    example: { params: { "maximum-gap-width": 5 }, input: "a layer of adjacent polygons" },
    pitfalls: "Gaps are found only with maximum-gap-width (in the layer's CRS units): without it only overlaps are. The result is the faulty edges as lines; a valid coverage gives no features.",
  },
  "vector.clean-coverage": {
    group: G.vector,
    keywords: ["clean coverage", "fix gaps and overlaps", "snap adjacent polygons"],
    example: { params: { "maximum-gap-width": 5 }, input: "a layer of adjacent polygons" },
    pitfalls: "Gaps are closed only up to maximum-gap-width (in the layer's CRS units): without it only overlaps are resolved.",
  },
  "vector.set-field-type": {
    group: G.vector,
    keywords: ["change field type", "convert field type", "field to number"],
    example: { params: { "field-name": "DN", "field-type": "Real" }, input: "a vector layer" },
  },
  "vector.set-geom-type": {
    group: G.vector,
    keywords: ["change geometry type", "polygon to multipolygon", "force multi"],
    example: { params: { multi: true }, input: "a vector layer" },
  },
  "vector.make-point": {
    group: G.vector,
    keywords: ["points from coordinates", "xy to points", "table to points", "make points"],
    example: { params: { x: "lon", y: "lat", "output-crs": "EPSG:4326" }, input: "a layer with lon and lat fields" },
    pitfalls: "output-crs is the CRS the x and y fields are in (it is assigned, not reprojected to): without it the points are taken as lon/lat, so UTM fields land as lon/lat. It takes a vector layer, not a table.",
  },
  "vector.swap-xy": {
    group: G.vector,
    keywords: ["swap x and y", "swap lat lon", "flip coordinates", "latitude and longitude swapped", "lat lon swapped", "coordinates swapped", "swapped coordinates"],
    example: { params: {}, input: "a vector layer with latitude and longitude swapped" },
  },
  "raster.as-features": {
    group: G.vector,
    keywords: ["raster to points", "cells as points", "pixels to points", "cells as polygons"],
    example: { params: { "geometry-type": "point" }, input: "a raster" },
    pitfalls: "One feature per cell, with each band's value in BAND_1, BAND_2, ...: shrink a large raster first (gdal.raster.resize). geometry-type defaults to none, which writes no geometry: give point or polygon.",
  },
  "vector.rasterize": {
    group: G.vector,
    keywords: ["rasterize", "rasterise", "vector to raster", "polygon to raster", "burn polygons"],
    example: { params: { burn: [1], resolution: [30, 30] }, input: "a polygon layer in a projected CRS" },
    pitfalls: "Needs a resolution or a size (in the layer's CRS units). burn a value or attribute-name a field's; with neither it burns 255. 0 is the result's no-data value, so a burned 0 reads as missing: give nodata (e.g. -9999) and init the same to keep 0s.",
  },

  // ── points to a grid ──
  ...Object.fromEntries([
    ["invdist", ["inverse distance weighting", "idw", "interpolate points", "interpolate gauges", "rainfall interpolation", "points to grid"]],
    ["invdistnn", ["inverse distance to nearest neighbours", "idw with a search radius"]],
    ["linear", ["linear interpolation", "triangulation", "tin interpolation"]],
    ["nearest", ["nearest neighbour grid", "nearest neighbor grid", "thiessen grid", "voronoi grid"]],
    ["average", ["moving average grid", "average of nearby points"]],
    ["average-distance", ["average distance to points", "distance to gauges grid"]],
    ["average-distance-points", ["average distance between points", "spacing between gauges", "spacing between points", "gauge spacing"]],
    ["count", ["count points per cell", "point density"]],
    ["maximum", ["maximum of nearby points", "highest gauge value within a radius", "maximum within a radius", "highest value within a radius"]],
    ["minimum", ["minimum of nearby points", "lowest gauge value within a radius", "minimum within a radius", "lowest value within a radius"]],
    ["range", ["range of nearby points", "range of gauge values within a radius", "range within a radius"]],
  ].map(([name, keywords]) => [`vector.grid.${name}`, {
    group: G.points,
    keywords,
    example: { params: { zfield: "precip", size: [200, 200], ...(WINDOW.has(name) ? { radius: 20000 } : {}) }, input: "a point layer of gauges with a precip field, in a projected CRS" },
    pitfalls: `zfield names the value to grid; without it every cell is no-data. Without size or resolution the grid is 256 x 256 cells over the points' extent; with resolution (cells in the layer's CRS units, e.g. [5000, 5000] m in EPSG:5070) and no extent, it covers the points' box widened to whole cells. Cells with no estimate are -9999, tagged no-data (the service's default; GDAL's 0 would hide a real 0).${WINDOW.has(name) ? " Without radius (in the layer's CRS units) every point is in every cell's window, so every cell gets one value." : ""}`,
  }])),
};

// A GDAL algorithm offered by a file in ops/added/ carries its own entry; one taken out in
// ops/removed.mjs has none.
for (const op of ADDED_GDAL) {
  if (OVERLAY[op.gdal]) throw new Error(`${op.file}: gdal/overlay.mjs has an entry for ${op.gdal} already.`);
  OVERLAY[op.gdal] = {
    group: op.group,
    keywords: op.keywords,
    example: op.example,
    ...(op.pitfalls ? { pitfalls: op.pitfalls } : {}),
    ...(op.notFrom ? { notFrom: op.notFrom } : {}),
    ...(op.overlay ?? {}),
  };
}
for (const id of Object.keys(REMOVED)) if (id.startsWith("gdal.")) delete OVERLAY[id.slice("gdal.".length)];
