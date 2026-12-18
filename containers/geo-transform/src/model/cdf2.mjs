// A file in NetCDF's 64-bit offset format (CDF-2) made from its dimensions, attributes and
// variables: the inputs the model the service runs reads through netCDF's own library
// (noahmp.mjs). The counterpart of the reader in ../remote/netcdf3.mjs, and tested against it
// and against the model (test/noahmp.test.mjs).
//
// The format: https://docs.unidata.ucar.edu/netcdf-c/current/file_format_specifications.html
// Everything is big-endian. The header comes first, then each fixed variable's values, then
// the records, each holding one record's values of every record variable in turn.

const NC_DIMENSION = 10;
const NC_VARIABLE = 11;
const NC_ATTRIBUTE = 12;
const TYPE = { byte: 1, char: 2, short: 3, int: 4, float: 5, double: 6 };
const SIZE = { byte: 1, char: 1, short: 2, int: 4, float: 4, double: 8 };
const PUT = {
  byte: (v, p, x) => v.setInt8(p, x),
  short: (v, p, x) => v.setInt16(p, x),
  int: (v, p, x) => v.setInt32(p, x),
  float: (v, p, x) => v.setFloat32(p, x),
  double: (v, p, x) => v.setFloat64(p, x),
};
const pad4 = (n) => n + ((4 - (n % 4)) % 4);

/** Grows as fields are added to its end. */
class Out {
  constructor() {
    this.parts = [];
    this.length = 0;
  }
  add(bytes) {
    this.parts.push(bytes);
    this.length += bytes.length;
  }
  u32(...values) {
    const b = Buffer.alloc(4 * values.length);
    values.forEach((v, i) => b.writeUInt32BE(v, 4 * i));
    this.add(b);
  }
  /** Values of a type, then the padding to a 4-byte boundary. */
  values(type, values) {
    if (type === "char") {
      const text = Buffer.from(values, "utf8");
      const b = Buffer.alloc(pad4(text.length));
      text.copy(b);
      return this.add(b);
    }
    const size = SIZE[type];
    const b = Buffer.alloc(pad4(values.length * size));
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    for (let i = 0; i < values.length; i++) PUT[type](view, i * size, values[i]);
    this.add(b);
  }
  name(text) {
    this.u32(Buffer.byteLength(text, "utf8"));
    this.values("char", text);
  }
  /** Text as char; a whole number (or a list of them) as int and any other as float, unless
   *  given as { type, value }. An empty list of attributes is written as absent. */
  attributes(attrs = {}) {
    const entries = Object.entries(attrs);
    if (!entries.length) return this.u32(0, 0);
    this.u32(NC_ATTRIBUTE, entries.length);
    for (const [name, given] of entries) {
      const typed = given !== null && typeof given === "object" && !Array.isArray(given);
      const value = typed ? given.value : given;
      const list = typeof value === "string" ? value : [value].flat();
      const type = typed ? given.type : typeof value === "string" ? "char" : list.every(Number.isInteger) ? "int" : "float";
      if (!TYPE[type]) throw new Error(`attribute ${name}: no NetCDF type '${type}'`);
      this.name(name);
      this.u32(TYPE[type], type === "char" ? Buffer.byteLength(list, "utf8") : list.length);
      this.values(type, list);
    }
  }
}

/**
 * The bytes of a 64-bit offset file.
 *   dimensions  [{ name, size }], a `size` of null marking the record (unlimited) dimension
 *   attributes  { name: text | number | number[] | { type, value } }, the global ones
 *   variables   [{ name, type, dimensions: [names], attributes, data }], `data` the values in
 *               the stored order (the last dimension fastest), text for a char variable
 * A record variable's first dimension is the record one, and the number of records is what
 * its data holds.
 */
export function encodeCdf2({ dimensions, attributes = {}, variables }) {
  const dimIndex = new Map(dimensions.map((d, i) => [d.name, i]));
  if (dimensions.filter((d) => d.size === null).length > 1) throw new Error("a NetCDF file in this format has one record dimension at most");
  let records = 0;
  const vars = variables.map((v) => {
    if (!TYPE[v.type]) throw new Error(`${v.name}: no NetCDF type '${v.type}'`);
    const dims = v.dimensions.map((name) => {
      if (!dimIndex.has(name)) throw new Error(`${v.name} is on '${name}', which is not one of the file's dimensions`);
      return dimensions[dimIndex.get(name)];
    });
    if (dims.slice(1).some((d) => d.size === null)) throw new Error(`${v.name}: the record dimension must come first`);
    const record = dims.length > 0 && dims[0].size === null;
    const each = dims.slice(record ? 1 : 0).reduce((n, d) => n * d.size, 1);
    const count = v.type === "char" ? Buffer.byteLength(v.data, "utf8") : v.data.length;
    if (record ? count % each !== 0 : count !== each) {
      throw new Error(`${v.name} holds ${count} value(s), and its dimensions (${v.dimensions.join(", ")}) take ${record ? `a multiple of ${each}` : each}`);
    }
    if (record) {
      if (records && count / each !== records) throw new Error(`${v.name} holds ${count / each} record(s), and another variable ${records}`);
      records = count / each;
    }
    return { ...v, dims, record, bytes: each * SIZE[v.type] };
  });
  const perRecord = vars.filter((v) => v.record);
  // A file with one record variable does not pad its records.
  const stored = (v) => (v.record && perRecord.length === 1 ? v.bytes : pad4(v.bytes));

  const header = (offsets) => {
    const out = new Out();
    out.add(Buffer.from([0x43, 0x44, 0x46, 0x02]));
    out.u32(records);
    if (dimensions.length) out.u32(NC_DIMENSION, dimensions.length);
    else out.u32(0, 0);
    for (const d of dimensions) {
      out.name(d.name);
      out.u32(d.size ?? 0);
    }
    out.attributes(attributes);
    if (vars.length) out.u32(NC_VARIABLE, vars.length);
    else out.u32(0, 0);
    vars.forEach((v, i) => {
      out.name(v.name);
      out.u32(v.dimensions.length, ...v.dimensions.map((name) => dimIndex.get(name)));
      out.attributes(v.attributes);
      // vsize is too small a field for a variable over 4 GB; the format has it hold all ones then.
      out.u32(TYPE[v.type], Math.min(pad4(v.bytes), 0xffffffff));
      out.u32(Math.floor(offsets[i] / 2 ** 32), offsets[i] % 2 ** 32);
    });
    return out;
  };

  // Offsets need the header's length, which does not depend on them.
  let at = header(vars.map(() => 0)).length;
  const offsets = new Array(vars.length);
  vars.forEach((v, i) => {
    if (v.record) return;
    offsets[i] = at;
    at += stored(v);
  });
  vars.forEach((v, i) => {
    if (!v.record) return;
    offsets[i] = at;
    at += stored(v);
  });

  const out = header(offsets);
  const values = (v, from, count) => {
    const before = out.length;
    out.values(v.type, v.type === "char" ? Buffer.from(v.data, "utf8").subarray(from, from + count).toString("utf8") : Array.prototype.slice.call(v.data, from, from + count));
    // Out pads to 4 bytes; the one unpadded case takes the padding back off.
    const extra = out.length - before - stored(v);
    if (extra > 0) {
      const last = out.parts.pop();
      out.parts.push(last.subarray(0, last.length - extra));
      out.length -= extra;
    }
  };
  for (const v of vars) if (!v.record) values(v, 0, v.bytes / SIZE[v.type]);
  for (let r = 0; r < records; r++) for (const v of perRecord) values(v, r * (v.bytes / SIZE[v.type]), v.bytes / SIZE[v.type]);
  return Buffer.concat(out.parts, out.length);
}
