// A template for a geo op of our own. Copy it to a file of your own in this folder, named for the
// op (table.tail.mjs), and change everything in it. Every .mjs file here is loaded when the
// service starts and must export one op; a file whose name starts with "_", like this one, is
// left out. Nothing else needs changing: the op is listed by list_geo_ops under its group, found
// by its keywords, described by describe_geo_op and run by run_geo_op, and its cases and
// searches are run by the tests (containers/geo-transform/test/added-ops.test.mjs, and
// packages/mcp-server/test/added-geo-ops.test.ts).
//
// Import nothing at the top of the file: the op descriptions are read where the service's
// packages (GDAL, turf, arquero) are not installed. run imports what it needs, with await import.
// For one of GDAL's algorithms instead of code of our own, see _template-gdal.mjs.

export const TABLE_TAIL = {
  // <kind>.<name>: the kind is what the op takes (raster, vector or table).
  id: "table.tail",
  summary: "The last rows of a table, such as the most recent readings of a station.",
  returns: "table handle",
  consumes: { kind: "table", description: "a table: JSON records, or CSV with a header row" },
  produces: { kind: "table", description: "the last n rows, in their order" },
  example: { params: { n: 5 }, input: "a table" },
  // When GDAL has an argument for the same setting, use GDAL's name (output-crs, distance).
  params: [{ name: "n", type: "integer", required: false, default: 10, min: 1, units: "rows", example: 5, description: "How many rows." }],
  // A two-input op also needs handleB (what the second input must be) and handleBKind (its kind),
  // and reads the second input as inputs.other. Other fields: OpDescriptor in
  // packages/mcp-server/src/geo/ops-registry.ts.

  // The heading it is listed under: one of the groups in ops/meta.mjs (G), in its words:
  // "Tables", "Vector layers", "Terrain", "Watersheds and streams", ….
  group: "Tables",
  // Phrases a user would search for it by; a single word only when it names the op or its result.
  keywords: ["last rows", "tail", "end of a table", "most recent rows"],
  // Searches a user would make: each must list this op among the first five results.
  searches: ["last rows of a table", "most recent rows of a table"],
  // Calls with known results. input (and other, for handleB) is a table as JSON records, a layer
  // as GeoJSON, or { file: "<name>" } for a file in containers/geo-transform/test/data. returns
  // is the output read back (records, or GeoJSON); summary, fields the summary must have.
  cases: [
    {
      params: { n: 2 },
      input: [{ day: 1, q: 10 }, { day: 2, q: 12 }, { day: 3, q: 9 }],
      returns: [{ day: 2, q: 12 }, { day: 3, q: 9 }],
      summary: { rows: 2 },
    },
  ],

  // inputs.data is the input file as a Buffer (inputs.other the second one). Return
  // { bytes, encoding, descriptor, summary }: table.mjs's tableResult and vector.mjs's jsonResult
  // build one. A summary's note is said in the reply. On bad params, throw an Error that says what
  // was wrong and what to give; the server puts the op's id before it. A layer may carry a projected
  // CRS (crs.mjs: geojsonCrs, parseCrs, transformer); a two-input vector op brings the second layer
  // into the first's CRS with vector.mjs's otherIn, as vector.spatial-join does.
  async run({ params, inputs }) {
    const { parseRecords, tableResult } = await import("../table.mjs");
    const n = params?.n ?? 10;
    if (!Number.isInteger(n) || n < 1) throw new Error(`n must be a whole number of rows, 1 or more (got ${JSON.stringify(n)})`);
    return tableResult(parseRecords(inputs.data).slice(-n));
  },
};
