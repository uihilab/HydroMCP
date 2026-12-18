// NetCDF's 64-bit offset format (CDF-2) read in place: the header by one HTTP range, then
// only the rows a selection asks for. The format is uncompressed and row after row, so where
// a value sits is arithmetic on the header's offsets. A file on disk is read the same way, by
// its byte ranges (openNetcdf3File): the output of the model the service runs (model/noahmp.mjs).
//
// GDAL does not open this format over /vsicurl and zarrita has no reader for it, and the
// files that come in it are large: NOAA's geogrid of the National Water Model's 1 km grid,
// geo_em_CONUS.nc, is 9.6 GB with most of its variables past the 4 GB a 32-bit offset
// reaches. Only CDF-2 is read. The classic format (CDF-1), the 64-bit data format (CDF-5)
// and NetCDF-4 are refused by name: nothing here has needed them, and NetCDF-4 has readers
// of its own in dataset.mjs.
//
// The format: https://docs.unidata.ucar.edu/netcdf-c/current/file_format_specifications.html
// Everything is big-endian. A variable on the record (unlimited) dimension is stored a record
// at a time, the record variables one after another within each record.

import { open as openFile } from "node:fs/promises";
import { httpGet } from "./http.mjs";

const NC_DIMENSION = 10;
const NC_VARIABLE = 11;
const NC_ATTRIBUTE = 12;
const STREAMING = 0xffffffff;
const TYPES = { 1: "byte", 2: "char", 3: "short", 4: "int", 5: "float", 6: "double" };
const SIZE = { byte: 1, char: 1, short: 2, int: 4, float: 4, double: 8 };
const TYPED = { byte: Int8Array, char: Uint8Array, short: Int16Array, int: Int32Array, float: Float32Array, double: Float64Array };
const GET = {
  byte: (v, p) => v.getInt8(p),
  char: (v, p) => v.getUint8(p),
  short: (v, p) => v.getInt16(p),
  int: (v, p) => v.getInt32(p),
  float: (v, p) => v.getFloat32(p),
  double: (v, p) => v.getFloat64(p),
};
const pad4 = (n) => n + ((4 - (n % 4)) % 4);
const MiB = 1024 * 1024;
const MAX_HEAD_BYTES = 16 * MiB;
const sizeText = (n) => (n < 10_000 ? `${n} bytes` : `${(n / 1e6).toFixed(1)} MB`);

/** The bytes given end before the header does: fetch more and parse again. */
export class HeaderCutShort extends Error {}

/** Reads big-endian fields off the front of the file, and says when the bytes run out. */
class Cursor {
  constructor(bytes) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.bytes = bytes;
    this.pos = 0;
  }
  need(n) {
    if (this.pos + n > this.bytes.length) throw new HeaderCutShort(`the header runs past the first ${this.bytes.length} bytes`);
  }
  u32() {
    this.need(4);
    const v = this.view.getUint32(this.pos);
    this.pos += 4;
    return v;
  }
  /** `n` values of a type, then the padding to a 4-byte boundary. */
  values(type, n) {
    const size = SIZE[type];
    this.need(pad4(n * size));
    let out;
    if (type === "char") out = new TextDecoder().decode(this.bytes.subarray(this.pos, this.pos + n));
    else {
      out = new Array(n);
      for (let i = 0; i < n; i++) out[i] = GET[type](this.view, this.pos + i * size);
    }
    this.pos += pad4(n * size);
    return out;
  }
  name() {
    return this.values("char", this.u32());
  }
  /** A list's tag and length; an absent list is two zeros. */
  list(tag, what) {
    const got = this.u32();
    const n = this.u32();
    if (got === 0 && n === 0) return 0;
    if (got !== tag) throw new Error(`not a valid NetCDF header: the list of ${what} starts with tag ${got}, not ${tag}`);
    return n;
  }
  type() {
    const t = TYPES[this.u32()];
    if (!t) throw new Error("not a valid NetCDF header: a type that is none of byte, char, short, int, float, double");
    return t;
  }
  attributes() {
    const out = {};
    const n = this.list(NC_ATTRIBUTE, "attributes");
    for (let i = 0; i < n; i++) {
      const name = this.name();
      const type = this.type();
      const v = this.values(type, this.u32());
      // As netCDF's own readers give them: text without the NUL a C program ended it with,
      // one number as a number, several as a list.
      out[name] = type === "char" ? v.replace(/\0+$/, "") : v.length === 1 ? v[0] : v;
    }
    return out;
  }
}

/** Which format `bytes` begin, refusing every one but the 64-bit offset format. */
function assertCdf2(bytes) {
  if (bytes.length < 4) throw new HeaderCutShort("fewer than 4 bytes");
  const only = "this reader reads only the 64-bit offset format (CDF-2)";
  if (bytes[0] === 0x89 && bytes[1] === 0x48 && bytes[2] === 0x44 && bytes[3] === 0x46) throw new Error(`a NetCDF-4 (HDF5) file: ${only}`);
  if (bytes[0] !== 0x43 || bytes[1] !== 0x44 || bytes[2] !== 0x46) throw new Error("not a NetCDF file: it does not begin 'CDF'");
  if (bytes[3] === 1) throw new Error(`a file in NetCDF's classic format (CDF-1): ${only}`);
  if (bytes[3] === 5) throw new Error(`a file in NetCDF's 64-bit data format (CDF-5): ${only}`);
  if (bytes[3] !== 2) throw new Error(`a NetCDF file of an unknown version (${bytes[3]}): ${only}`);
}

/**
 * The header of a 64-bit offset file from its first bytes: the dimensions, the global
 * attributes, and each variable with its type, shape, attributes and where its values start.
 * Throws HeaderCutShort when `bytes` end before the header does.
 */
export function parseHeader(bytes) {
  assertCdf2(bytes);
  const c = new Cursor(bytes);
  c.pos = 4;
  const records = c.u32();
  if (records === STREAMING) throw new Error("a NetCDF file left without its record count (it was being written when it was copied)");

  const dimensions = [];
  for (let n = c.list(NC_DIMENSION, "dimensions"), i = 0; i < n; i++) {
    const name = c.name();
    const size = c.u32();
    // The record dimension is the one stored with length 0; its length is the record count.
    dimensions.push(size === 0 ? { name, size: records, record: true } : { name, size, record: false });
  }
  const attributes = c.attributes();

  const variables = [];
  for (let n = c.list(NC_VARIABLE, "variables"), i = 0; i < n; i++) {
    const name = c.name();
    const dims = [];
    for (let rank = c.u32(), d = 0; d < rank; d++) {
      const dim = dimensions[c.u32()];
      if (!dim) throw new Error(`not a valid NetCDF header: ${name} is on a dimension the file does not have`);
      dims.push(dim);
    }
    const attrs = c.attributes();
    const type = c.type();
    c.u32(); // vsize: too small a field for a variable over 4 GB, so sizes come from the shape
    const offset = c.u32() * 2 ** 32 + c.u32();
    const record = dims.length > 0 && dims[0].record;
    const shape = dims.map((d) => d.size);
    variables.push({
      name, type, dimensions: dims.map((d) => d.name), shape, attributes: attrs, record, offset,
      /** Bytes of values: of one record for a record variable, else of the whole variable. */
      bytes: shape.slice(record ? 1 : 0).reduce((a, b) => a * b, 1) * SIZE[type],
    });
  }

  // A record holds each record variable's values padded to 4 bytes; a file with one record
  // variable does not pad it.
  const perRecord = variables.filter((v) => v.record);
  const recordBytes = perRecord.length === 1 ? perRecord[0].bytes : perRecord.reduce((n, v) => n + pad4(v.bytes), 0);
  return { format: "64-bit offset", records, dimensions, attributes, variables, headerBytes: c.pos, recordBytes };
}

/** The header of the file `read` gives the bytes of: the first `headBytes`, and more only if it is longer. */
async function open(url, read, headBytes) {
  for (let n = headBytes; ; n *= 2) {
    const bytes = await read(0, n - 1);
    if (!bytes) throw new Error(`no file at ${url}`);
    try {
      return { url, read, ...parseHeader(bytes) };
    } catch (e) {
      if (!(e instanceof HeaderCutShort)) throw new Error(`${url} is ${e.message}`);
      if (bytes.length < n) throw new Error(`${url} is not a whole NetCDF file: it ends inside its header, at ${bytes.length} bytes`);
      if (n >= MAX_HEAD_BYTES) throw new Error(`${url} has a header longer than ${sizeText(MAX_HEAD_BYTES)}, which is not read`);
    }
  }
}

/**
 * Open the 64-bit offset file at `url`: its header, fetched by range (the first `headBytes`,
 * and more only if the header is longer). Nothing else of the file is read.
 */
export async function openNetcdf3(url, { headBytes = 65536, ttlMs } = {}) {
  return { ttlMs, ...(await open(url, (first, last) => httpGet(url, { range: [first, last], ttlMs }), headBytes)) };
}

/** Open the 64-bit offset file at `path` on disk. Its values are read by range, as a remote file's are. */
export async function openNetcdf3File(path, { headBytes = 65536 } = {}) {
  const read = async (first, last) => {
    const file = await openFile(path, "r");
    try {
      const bytes = Buffer.alloc(last - first + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, first);
      return bytes.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  };
  return open(path, read, headBytes);
}

/** One entry of a selection as [start, stop) on a dimension, and whether it was one index. */
function rangeOf(entry, dim, size, name) {
  if (entry === null || entry === undefined) {
    if (size === 0) throw new Error(`${name}: ${dim} has no entries in this file`);
    return [0, size, false];
  }
  if (Number.isInteger(entry)) {
    if (entry < 0 || entry >= size) throw new Error(`${name}: ${dim} has no index ${entry}; it runs 0 to ${size - 1}`);
    return [entry, entry + 1, true];
  }
  if (Array.isArray(entry) && entry.length === 2 && entry.every(Number.isInteger)) {
    const [a, b] = entry;
    if (a < 0 || b > size || a >= b) throw new Error(`${name}: ${dim} [${a}, ${b}) is not a range inside its ${size} entries (0 to ${size})`);
    return [a, b, false];
  }
  throw new Error(`${name}: ${dim} takes a whole-number index, [start, stop) or null for all of it; got ${JSON.stringify(entry)}`);
}

/**
 * Read part of a variable. `selection` has an entry per dimension, in the variable's order:
 * an index (which drops that dimension), [start, stop), or null for all of it; dimensions
 * left off the end are read whole. Returns { data, shape, dimensions } with `data` a typed
 * array in the stored order (text as its bytes).
 *
 * Only the selection's rows are fetched. Rows that lie within `gapBytes` of each other in the
 * file come as one request of at most `spanBytes`, so a window of a grid is a few requests
 * and not one per row. A read that would fetch over `maxBytes` is refused before it starts.
 */
export async function readVariable(file, name, selection = [], { maxBytes = 256 * MiB, gapBytes = 65536, spanBytes = 8 * MiB } = {}) {
  const v = file.variables.find((x) => x.name === name);
  if (!v) throw new Error(`no variable '${name}' in ${file.url}; it has: ${file.variables.map((x) => x.name).join(", ")}`);
  const rank = v.shape.length;
  if (selection.length > rank) {
    throw new Error(`${name} has ${rank} dimension(s) (${v.dimensions.join(", ")}), and the selection has ${selection.length} entries`);
  }
  const ranges = v.shape.map((size, d) => rangeOf(selection[d], v.dimensions[d], size, name));
  const counts = ranges.map(([a, b]) => b - a);
  const size = SIZE[v.type];
  const total = counts.reduce((a, b) => a * b, 1);
  const over = (fetch) =>
    new Error(`${name}: this selection is ${sizeText(total * size)} of values${fetch > total * size ? ` (${sizeText(fetch)} to fetch)` : ""}, over the limit of ${sizeText(maxBytes)}; select fewer rows, columns or records`);
  if (total * size > maxBytes) throw over(total * size);

  // Where each run of values along the last dimension starts in the file. A record variable's
  // first dimension steps by whole records; the rest index into one record's values. A
  // variable on the record dimension alone (a time coordinate) has no run: its values lie a
  // record apart.
  const first = v.record ? 1 : 0;
  const strides = new Array(rank).fill(size);
  for (let d = rank - 2; d >= first; d--) strides[d] = strides[d + 1] * v.shape[d + 1];
  if (v.record) strides[0] = file.recordBytes;
  const stepped = rank > first ? rank - 1 : rank;
  const runLength = rank > first ? counts[rank - 1] : 1;
  const runBytes = runLength * size;
  const spans = [];
  let fetch = 0;
  const index = ranges.map(([a]) => a);
  for (let out = 0; out < total; out += runLength) {
    let start = v.offset;
    for (let d = 0; d < rank; d++) start += index[d] * strides[d];
    const span = spans.at(-1);
    if (span && start - span.end <= gapBytes && start + runBytes - span.start <= spanBytes) {
      fetch += start + runBytes - span.end;
      span.end = start + runBytes;
      span.runs.push([start, out]);
    } else {
      fetch += runBytes;
      spans.push({ start, end: start + runBytes, runs: [[start, out]] });
    }
    // The next run: step the dimensions before the run's, the innermost first.
    for (let d = stepped - 1; d >= 0; d--) {
      if (++index[d] < ranges[d][1]) break;
      index[d] = ranges[d][0];
    }
  }
  if (fetch > maxBytes) throw over(fetch);

  const data = new TYPED[v.type](total);
  const get = GET[v.type];
  await Promise.all(spans.map(async (span) => {
    const bytes = await file.read(span.start, span.end - 1);
    if (!bytes || bytes.length !== span.end - span.start) {
      throw new Error(`${file.url} gave ${bytes ? bytes.length : "no"} bytes for ${name} at ${span.start} to ${span.end - 1}: the file is shorter than its header says`);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (const [start, out] of span.runs) {
      const at = start - span.start;
      for (let k = 0; k < runLength; k++) data[out + k] = get(view, at + k * size);
    }
  }));

  const kept = ranges.map(([, , one], d) => (one ? -1 : d)).filter((d) => d >= 0);
  return { data, shape: kept.map((d) => counts[d]), dimensions: kept.map((d) => v.dimensions[d]) };
}
