// Op registry, namespaced by workspace `kind`.
// Ids are "<namespace>.<op>", e.g. "raster.reproject", "vector.buffer",
// "table.groupby-aggregate". Each op: async ({ params, inputs }) => result, where
// inputs are resolved Buffers and result is
//   { descriptor, summary, bytes?, encoding? }   (bytes present ⇒ an output blob).

import { raster } from "./raster.mjs";
import { geoprocessor } from "./geoprocessor.mjs";
import { vector } from "./vector.mjs";
import { table } from "./table.mjs";
import { layers } from "./layers.mjs";
import { render } from "./picture.mjs";
import { extractPoint, extractGrid, aggregateGrid, trim, griddedFormat } from "./gridded.mjs";
import { remote } from "./remote.mjs";
import { OP_META } from "./meta.mjs";
import { ADDED_OPS } from "./added.mjs";
import { gdalOps } from "../gdal/ops.mjs";
import { noahmp } from "../model/noahmp.mjs";
import { nnTrain, nnPredict } from "../model/nn.mjs";
import { noaaLstm } from "../model/noaa-lstm.mjs";
import { mapLayer } from "./map.mjs";

// The raster namespace = GDAL ops (raster.mjs) + the ported geoprocessor
// (hydrology + terrain, geoprocessor.mjs) + the gridded-file ops for GRIB, NetCDF
// and Zarr (gridded.mjs) + raster.render (picture.mjs). vectorize is a raster op that emits
// vector output (the host keys the output kind off the returned descriptor.kind);
// render similarly emits an artifact (PNG), not a raster. The remote* ops (remote.mjs)
// read cloud-native stores by URL instead of an input blob.
const griddedOps = { extractPoint, extractGrid, trim, aggregateGrid };

const FORMAT_NAMES = { grib1: "GRIB1", grib2: "GRIB2", netcdf3: "NetCDF", netcdf4: "NetCDF-4", zarr: "Zarr" };
/**
 * An op that reads a GeoTIFF, refusing a GRIB, NetCDF or Zarr file. GDAL would open a GRIB and
 * run on its first field, whatever variable was wanted, and a NetCDF failed with an empty
 * message. `rasters` names the inputs that must be rasters (handleB is a polygon for some ops).
 */
function geotiffOnly(id, op, rasters = ["data"]) {
  return async (args) => {
    for (const which of rasters) {
      const bytes = args.inputs?.[which];
      const format = bytes && (await griddedFormat(bytes));
      if (format) {
        throw new Error(`raster.${id} reads a GeoTIFF, and ${which === "other" ? "handleB" : "this handle"} is a ${FORMAT_NAMES[format]} file. ` +
          "Take one variable at one time step out of it as a GeoTIFF with raster.extractGrid (or raster.aggregateGrid for a sum or mean over its steps), and pass that handle.");
      }
    }
    return op(args);
  };
}
const { info, ...geotiffRaster } = { ...raster, ...geoprocessor, render };
const geotiffOps = Object.fromEntries(Object.entries(geotiffRaster).map(([id, op]) => [id, geotiffOnly(id, op, id === "algebra" ? ["data", "other"] : ["data"])]));
// The host's gridded retrievers decode a GRIB2 field through GDAL's warp (MRMS's PNG-packed
// fields, ECMWF's CCSDS-packed ones), which the check above refuses to callers. Internal, so
// list_geo_ops leaves it out and run_geo_op can't reach it.
const decode = geotiffRaster.reproject;

// GDAL's own algorithms (gdal/ops.mjs) are `gdal.<group>.<name>`: the namespace
// "gdal", and the op the rest of the id.
// A table made a layer and a layer made a table (layers.mjs): each in the namespace of what it reads.
const NAMESPACES = {
  raster: { info, ...geotiffOps, decode, ...griddedOps, ...remote },
  vector: { ...vector, "to-table": layers.toTable },
  table: { ...table, "to-vector": layers.toVector },
  gdal: gdalOps,
  // A model the image holds as a compiled binary (model/noahmp.mjs). Internal: the
  // gateway function hydromcp:model.noahmp calls it, with series in place of an input handle.
  // nnTrain and nnPredict are the same for hydromcp:nn.train and nn.predict (model/nn.mjs):
  // a network trained and run by PyTorch, where the image holds it. noaaLstm is
  // NOAA's trained LSTM for streamflow, for hydromcp:model.noaaLstm (model/noaa-lstm.mjs).
  model: { noahmp, nnTrain, nnPredict, noaaLstm },
  // A layer of the host's make_map, made ready to draw (map.mjs). Internal.
  map: { layer: mapLayer },
};

// The ops of our own added as files in added/ (added.mjs), each in the namespace of its kind. A
// raster op refuses a GRIB, NetCDF or Zarr file, as the raster ops above do.
for (const op of ADDED_OPS) {
  const [ns, ...rest] = op.id.split(".");
  const name = rest.join(".");
  if (NAMESPACES[ns][name]) throw new Error(`${op.file}: ${op.id} is an op already.`);
  NAMESPACES[ns][name] = ns === "raster" ? geotiffOnly(name, op.run, op.handleBKind === "raster" ? ["data", "other"] : ["data"]) : op.run;
}

// Former ids, renamed so each clip op says what it clips to. They still resolve, so
// stored lineage and existing calls keep working, but /ops lists only the current ids.
const ALIASES = Object.fromEntries(
  Object.entries(OP_META).flatMap(([id, meta]) => (meta.aliases ?? []).map((old) => [old, id]))
);

/** The current id for an op id or a former one. */
export function canonicalId(id) {
  return ALIASES[id] ?? id;
}

export function getOp(id) {
  id = canonicalId(id);
  const dot = id.indexOf(".");
  if (dot < 0) return null;
  const ns = NAMESPACES[id.slice(0, dot)];
  return ns?.[id.slice(dot + 1)] ?? null;
}

/** All registered op ids, for /health and discovery. */
export function opIds() {
  return Object.entries(NAMESPACES).flatMap(([ns, ops]) => Object.keys(ops).map((op) => `${ns}.${op}`));
}
