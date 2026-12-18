// Which of GDAL's algorithms (catalog.json) list_geo_ops offers, decided by hand.
// The catalog is generated from the image's GDAL; this is not. Every algorithm in the catalog
// must have a decision here, and an algorithm a GDAL upgrade adds stays hidden until it gets
// one (test/gdal-catalog.test.mjs fails, naming it).
//
// An algorithm is offered when it reads a stored dataset and gives back a dataset or a report,
// and the task is one a hydrology caller has. Hidden, each for its reason:
//   files    works on files and folders, not data (copy, move, delete, list, sync)
//   driver   maintenance of one format's files (repack, validate, a tile index)
//   in-place edits the input where it is, and handles do not change
//   many     writes many files, and a run gives back one handle
//   empty    makes a dataset with no data
//   imagery  for photographs and satellite imagery, not hydrology grids
//   format   only changes the file format, which the service fixes
//   later    useful, waiting on a piece not built yet (said with each)

import { ADDED_GDAL, REMOVED } from "../ops/added.mjs";

const HIDE = (why, note) => ({ list: false, why, ...(note ? { note } : {}) });
const LIST = { list: true };

export const LISTING = {
  "dataset.check": HIDE("driver", "reading errors in a file; a run reports them"),
  "dataset.copy": HIDE("files"),
  "dataset.delete": HIDE("files"),
  "dataset.identify": HIDE("files"),
  "dataset.rename": HIDE("files"),
  "driver.cog.validate": HIDE("driver"),
  "driver.gpkg.repack": HIDE("driver"),
  "driver.gpkg.validate": HIDE("driver"),
  "driver.gti.create": HIDE("driver"),
  "driver.openfilegdb.repack": HIDE("driver"),
  "driver.parquet.create-metadata-file": HIDE("driver"),
  "driver.pdf.list-layers": HIDE("driver"),
  "driver.rpftoc.create": HIDE("driver"),

  "mdim.convert": LIST,
  "mdim.info": LIST,
  "mdim.mosaic": LIST,
  "pipeline": HIDE("later", "a chain of steps in one call"),

  "raster.as-features": LIST,
  "raster.aspect": LIST,
  "raster.blend": HIDE("imagery"),
  "raster.calc": LIST,
  "raster.clean-collar": HIDE("imagery"),
  "raster.clip": LIST,
  "raster.color-map": LIST,
  "raster.compare": LIST,
  "raster.contour": LIST,
  "raster.convert": HIDE("format"),
  "raster.create": HIDE("empty"),
  "raster.edit": HIDE("later", "edits in place: offered once a run edits a copy (set no-data, CRS, metadata)"),
  "raster.fill-nodata": LIST,
  "raster.footprint": LIST,
  "raster.hillshade": LIST,
  "raster.index": HIDE("many", "an index of many raster files"),
  "raster.info": LIST,
  "raster.mosaic": LIST,
  "raster.neighbors": LIST,
  "raster.nodata-to-alpha": HIDE("imagery"),
  "raster.overview.add": HIDE("in-place"),
  "raster.overview.delete": HIDE("in-place"),
  "raster.overview.refresh": HIDE("in-place"),
  "raster.pansharpen": HIDE("imagery"),
  "raster.pipeline": HIDE("later", "a chain of raster steps in one call"),
  "raster.pixel-info": LIST,
  "raster.polygonize": LIST,
  "raster.proximity": LIST,
  "raster.reclassify": LIST,
  "raster.reproject": LIST,
  "raster.resize": LIST,
  "raster.rgb-to-palette": HIDE("imagery"),
  "raster.roughness": LIST,
  "raster.scale": LIST,
  "raster.select": LIST,
  "raster.set-type": LIST,
  "raster.sieve": LIST,
  "raster.slope": LIST,
  "raster.stack": LIST,
  "raster.tile": HIDE("many"),
  "raster.tpi": LIST,
  "raster.tri": LIST,
  "raster.unscale": LIST,
  "raster.update": HIDE("in-place"),
  "raster.viewshed": LIST,
  "raster.zonal-stats": LIST,

  "vector.buffer": LIST,
  "vector.check-coverage": LIST,
  "vector.check-geometry": LIST,
  "vector.clean-coverage": LIST,
  "vector.clip": LIST,
  "vector.combine": LIST,
  "vector.concat": LIST,
  "vector.concave-hull": LIST,
  "vector.convert": HIDE("format"),
  "vector.convex-hull": LIST,
  "vector.create": HIDE("empty"),
  "vector.dissolve": LIST,
  "vector.edit": HIDE("later", "edits metadata; offered with raster.edit"),
  "vector.explode-collections": LIST,
  "vector.export-schema": LIST,
  "vector.filter": LIST,
  "vector.grid.average": LIST,
  "vector.grid.average-distance": LIST,
  "vector.grid.average-distance-points": LIST,
  "vector.grid.count": LIST,
  "vector.grid.invdist": LIST,
  "vector.grid.invdistnn": LIST,
  "vector.grid.linear": LIST,
  "vector.grid.maximum": LIST,
  "vector.grid.minimum": LIST,
  "vector.grid.nearest": LIST,
  "vector.grid.range": LIST,
  "vector.index": HIDE("many", "an index of many vector files"),
  "vector.info": LIST,
  "vector.layer-algebra": LIST,
  "vector.make-point": LIST,
  "vector.make-valid": LIST,
  "vector.partition": HIDE("many"),
  "vector.pipeline": HIDE("later", "a chain of vector steps in one call"),
  "vector.rasterize": LIST,
  "vector.rename-layer": HIDE("format", "a stored layer is one layer, so its name does not matter"),
  "vector.reproject": LIST,
  "vector.segmentize": LIST,
  "vector.select": LIST,
  "vector.set-field-type": LIST,
  "vector.set-geom-type": LIST,
  "vector.simplify": LIST,
  "vector.simplify-coverage": LIST,
  "vector.sort": HIDE("format", "orders features for spatial indexing, which a stored layer does not use"),
  "vector.sql": LIST,
  "vector.swap-xy": LIST,
  "vector.update": HIDE("in-place"),

  "vsi.copy": HIDE("files"),
  "vsi.delete": HIDE("files"),
  "vsi.list": HIDE("files"),
  "vsi.move": HIDE("files"),
  "vsi.sozip.create": HIDE("files"),
  "vsi.sozip.list": HIDE("files"),
  "vsi.sozip.optimize": HIDE("files"),
  "vsi.sozip.validate": HIDE("files"),
  "vsi.sync": HIDE("files"),
};

/** What the rules alone would say, for a new algorithm before a person decides (and as the
 *  check that a decision to list one does not contradict them): hidden unless it reads a
 *  dataset and gives back a dataset or a report, and is outside the file-system and driver groups. */
export function proposed(alg) {
  if (/^(vsi|driver|dataset)\./.test(alg.id)) return HIDE(alg.id.split(".")[0] === "vsi" ? "files" : "driver");
  const reads = alg.args.some((a) => a.dataset?.read && !a.dataset.written);
  const gives = alg.args.some((a) => a.dataset?.written) || alg.args.some((a) => a.name === "output-string");
  if (!reads) return HIDE("files");
  if (!gives) return HIDE("in-place");
  return LIST;
}

// Offered by a file in ops/added/, or taken out in ops/removed.mjs ("removed" is then the reason).
for (const op of ADDED_GDAL) {
  if (!(op.gdal in LISTING)) throw new Error(`${op.file}: GDAL has no algorithm '${op.gdal}' (gdal/catalog.json lists them).`);
  if (LISTING[op.gdal].list) throw new Error(`${op.file}: gdal.${op.gdal} is offered already.`);
  LISTING[op.gdal] = LIST;
}
for (const [id, why] of Object.entries(REMOVED)) {
  if (!id.startsWith("gdal.")) continue;
  const alg = id.slice("gdal.".length);
  if (!LISTING[alg]?.list) throw new Error(`ops/removed.mjs: ${id} is not an offered GDAL algorithm.`);
  LISTING[alg] = HIDE("removed", why);
}
