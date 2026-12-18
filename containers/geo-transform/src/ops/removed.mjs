// Geo ops taken out of what callers are offered: an op id, and why. One line takes out an op of
// either kind.
//
//   An op of ours ("table.unpivot"):         becomes internal. list_geo_ops leaves it out, and
//                                             describe_geo_op and run_geo_op no longer take it;
//                                             the service's own code can still call it.
//   One of GDAL's ("gdal.vector.buffer"):    is hidden, as if it had never been offered, with
//                                             "removed" as the reason (gdal/listing.mjs).
//
// An op added as a file in added/ is taken out by deleting its file instead.
// Results an op stored, and the records of its calls, stay in their sessions until gc deletes
// them; a stored result stays readable and usable by its handle.

export const REMOVED = {
  // "gdal.raster.color-map": "not used in our work",
};
