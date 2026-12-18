// A template for offering one of GDAL's algorithms as a geo op, gdal.<group>.<name>. Copy it to a
// file of your own in this folder (gdal.vector.sort.mjs) and change everything in it. GDAL runs
// the algorithm, with GDAL's own argument names, so there is no code here: the file says which
// algorithm, and what a caller needs to find and use it. The algorithm must be one GDAL has
// (src/gdal/catalog.json lists them) and one not offered yet; an algorithm that reads no dataset
// or gives nothing back is refused by the tests (src/gdal/listing.mjs, proposed).
//
// Import nothing in this file. To take out an algorithm that is offered already, add a line to
// ops/removed.mjs instead.

export const GDAL_VECTOR_SORT = {
  // The algorithm's id in GDAL's catalog, without "gdal.".
  gdal: "vector.sort",
  // One line, for a caller with a task: what it does to what, a use in hydrology, and the op of
  // ours a caller might want instead. 40 to 280 characters, ending with a full stop.
  summary: "Put a layer's features in spatial order, nearby features next to each other, so that a large layer of gauges or catchments is read faster by tools that page through it.",
  // The heading it is listed under: one of the groups in ops/meta.mjs (G), in its words.
  group: "Vector layers",
  keywords: ["spatial sort", "sort features spatially", "hilbert order", "spatially order features"],
  // A call that runs, shown by describe_geo_op.
  example: { params: { method: "hilbert" }, input: "a vector layer" },
  // What a caller gets wrong, seen by running it.
  pitfalls: "The features keep their attributes; only their order changes.",
  // Searches a user would make: each must list this op among the first five results.
  searches: ["sort features spatially", "spatially order a layer"],
  // At least one call with its known result, as in _template.mjs: an algorithm can read a dataset
  // and give one back and still fail to run, and a case is what runs it in the tests.
  cases: [
    {
      params: { method: "hilbert" },
      input: { type: "FeatureCollection", features: [0, 1].map((i) => ({ type: "Feature", properties: { id: i }, geometry: { type: "Point", coordinates: [-91.5 + i, 41.6] } })) },
      returns: { type: "FeatureCollection" },
    },
  ],
  // Optional: units of the output (RELAY_UNITS in ops/gdal-relay.mjs), background: true for an
  // algorithm that may run longer than a call waits, and overlay: { … } for more of
  // gdal/overlay.mjs's fields. Algorithms hidden as "later" in src/gdal/listing.mjs wait on
  // something not built yet, and may not run.
};
