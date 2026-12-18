// GDAL's own algorithms as geo ops: each algorithm the listing
// offers (listing.mjs) becomes the op `gdal.<group>.<name>`, described from the catalog GDAL
// gives of itself (catalog.json) and run with the `gdal` command line in the image.
//
// A caller never sees a path. The dataset an algorithm reads first (`input`) is the run's handle;
// any other dataset it reads (`zones`, `like`, `mask`, `reference`, ...) is a param whose value is
// a handle, and further inputs of an algorithm that takes several are `params.input`. The host
// writes each handle's bytes to the shared volume; here they become files in a folder of the
// run's own, named for their role, and the folder is cut out of everything GDAL says. The
// dataset written is the service's, stored as a new handle: a GeoTIFF, a GeoJSON or a NetCDF.
// Format, creation and open options, overwrite, append and layer names are the service's too,
// and hidden. A text value that would read a file (`@file`, a path, a URL) is refused.

import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { offered, roles, hidden, FORCED, DEFAULTS, DEFAULTS_IF, REPROJECT, OUT } from "./describe.mjs";
import { gdal, descriptorOf, datasetStats, epsgOf } from "../ops/rasterio.mjs";
import { geojsonCrs, normalizeCrs } from "../ops/crs.mjs";
import { progressMarks } from "./progress.mjs";

const runTimeoutMs = () => Number(process.env.HYDRO_GDAL_TIMEOUT_MS ?? 110_000);

/** The descriptors, for GET /ops. */
export { GDAL_META } from "./describe.mjs";


/** A text value that would make GDAL read a file: `@file`, a path, a URL, a /vsi name. */
function readsFile(v) {
  return typeof v === "string" && (/^\s*@/.test(v) || /^\s*[/\\]/.test(v) || /\/vsi|:\/\/|\.\.[/\\]/i.test(v) || /\bATTACH\b|load_extension/i.test(v));
}

/** The file name a dataset gets, from its first bytes. */
function extensionOf(bytes) {
  const head = bytes.subarray(0, 8).toString("latin1");
  if (/^(II\*\0|MM\0\*|II\+\0|MM\0\+)/.test(head)) return ".tif";
  if (/^\s*[{[]/.test(head)) return ".geojson";
  if (/^CDF[\x01\x02\x05]|^\x89HDF/.test(head)) return ".nc";
  if (/^GRIB/.test(head)) return ".grib2";
  if (/^PK\x03\x04/.test(head)) return ".zip";
  return ".dat";
}

/** Run `gdal` with `argv`; its output, or a refusal in GDAL's words with our folder cut out.
 *  For a job (`progress`), no time limit, and GDAL's progress marks ("0...10...20") read as they
 *  come and reported as per cent. */
function runGdal(argv, dir, { exitIsCount = false, progress } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile("gdal", argv, { timeout: progress ? 0 : runTimeoutMs(), maxBuffer: 64 << 20, cwd: dir }, (err, stdout, stderr) => {
      const clean = (s) => String(s ?? "").split(`${dir}/`).join("").split(dir).join("").replace(/0\.\.\.10\.\.\..*?done\.?/g, "").trim();
      // gdal raster compare exits with the number of differences it found.
      const counted = exitIsCount && err && !err.killed && typeof err.code === "number" && clean(stdout);
      if (err && !counted) {
        const said = clean(stderr).split("\n").filter((l) => l.trim()).slice(-4).join(" ").replace(/\s+/g, " ").replace(/^ERROR \d+: /, "");
        // Node's own message is the command line, with the service's folder in it: never shown.
        // Killed by the system, not by the timeout: the container's memory ran out.
        const outOfMemory = !err.killed && err.signal === "SIGKILL";
        return reject(new Error(err.killed ? `GDAL did not finish within ${runTimeoutMs() / 1000} s`
          : outOfMemory ? "GDAL ran out of memory (the system stopped it)"
          : `GDAL: ${said || `it stopped (exit ${err.code}) without saying why`}`));
      }
      const lines = clean(stderr).split("\n");
      resolve({
        exit: err ? err.code : 0,
        stdout: clean(stdout),
        warnings: lines.filter((l) => /^Warning/.test(l)).map((l) => l.replace(/^Warning \d+: /, "")),
        // Some algorithms report a failure and still exit 0.
        errors: lines.filter((l) => /^ERROR/.test(l)).map((l) => l.replace(/^ERROR \d+: /, "")),
      });
    });
    if (progress) child.stdout?.on("data", progressMarks(progress));
  });
}

/** `--name=value` arguments for a param's value. */
function flags(arg, v) {
  if (arg.type === "boolean") return v ? [`--${arg.name}`] : [];
  if (Array.isArray(v)) {
    // One comma-separated value where GDAL takes the flag once, or for numbers; otherwise the flag
    // repeated, since a text value may hold commas (an SQL statement, a calc expression).
    if (arg.repeated === false || (arg.packed !== false && /^(integer|real)_list$/.test(arg.type))) return [`--${arg.name}=${v.join(",")}`];
    return v.map((x) => `--${arg.name}=${x}`);
  }
  return [`--${arg.name}=${v}`];
}

/**
 * GDAL's grid interpolators take a cell size (resolution) only with the box it covers (extent),
 * and refuse it alone, in words that say the reverse; with a size in cells they cover the points'
 * own box. So with resolution and no extent, the extent is the points' box, widened to whole cells
 * the way gdal vector rasterize widens it: the east and south edges move out so the last point
 * falls in a cell. Sets params.extent and returns the note saying so, or null.
 */
function fillExtent(algId, params, data) {
  if (!algId.startsWith("vector.grid.") || params.resolution === undefined || params.extent !== undefined) return null;
  const [rx, ry] = Array.isArray(params.resolution) ? params.resolution.map(Number) : [Number(params.resolution), Number(params.resolution)];
  if (!(rx > 0 && ry > 0)) return null; // GDAL refuses it in its own words
  let gj;
  try { gj = JSON.parse(Buffer.from(data).toString("utf8")); } catch { return null; }
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  const walk = (c) => {
    if (typeof c?.[0] === "number") { box[0] = Math.min(box[0], c[0]); box[1] = Math.min(box[1], c[1]); box[2] = Math.max(box[2], c[0]); box[3] = Math.max(box[3], c[1]); } else if (Array.isArray(c)) c.forEach(walk);
  };
  for (const f of gj?.type === "FeatureCollection" ? gj.features ?? [] : [gj]) walk((f?.type === "Feature" ? f.geometry : f)?.coordinates);
  if (!Number.isFinite(box[0])) return null;
  const cols = Math.floor((box[2] - box[0]) / rx) + 1, rows = Math.floor((box[3] - box[1]) / ry) + 1;
  params.extent = [box[0], box[3] - rows * ry, box[0] + cols * rx, box[3]];
  const r = (v) => Number(v.toPrecision(10));
  return `extent: the points' box, widened to whole cells: [${params.extent.map(r).join(", ")}], ${cols} x ${rows} cells.`;
}

/** The op for one offered algorithm: ({ params, inputs }) -> { bytes?, descriptor, summary }. */
function gdalOp(alg) {
  const id = `gdal.${alg.id}`;
  const { input, output, report } = roles(alg);
  const byName = new Map(alg.args.map((a) => [a.name, a]));
  return async ({ params: given = {}, inputs, hooks }) => {
    const params = { ...(DEFAULTS[alg.id] ?? {}), ...(DEFAULTS_IF[alg.id]?.(given) ?? {}), ...given };
    // The host checks names, types and handles; these are what only the service sees.
    for (const [name, v] of Object.entries(params)) {
      const arg = byName.get(name);
      if (!arg || hidden(alg, name) || arg === output) throw new Error(`${id} has no param '${name}'. describe_geo_op("${id}") lists them.`);
      if (!arg.dataset && name !== "color-map" && (Array.isArray(v) ? v : [v]).some(readsFile)) {
        throw new Error(`${id} '${name}' looks like a file name or a URL (${JSON.stringify(v).slice(0, 80)}). Files reach an op only as handles; give the value itself.`);
      }
    }
    const mutex = new Map();
    for (const name of Object.keys(params)) {
      const g = byName.get(name)?.mutex;
      if (g) mutex.set(g, [...(mutex.get(g) ?? []), name]);
    }
    for (const names of mutex.values()) if (names.length > 1) throw new Error(`${id} takes one of ${names.map((n) => `'${n}'`).join(" and ")}, not both.`);
    const extentNote = fillExtent(alg.id, params, inputs.data);

    const dir = await mkdtemp(join(tmpdir(), "gdal-"));
    try {
      const argv = alg.id.split(".");
      // Quiet, but for a job, whose progress marks are read as they come.
      if (byName.has("quiet") && !hooks?.progress) argv.push("--quiet");
      const put = async (role, bytes) => {
        const path = join(dir, `${role}${extensionOf(bytes)}`);
        await writeFile(path, bytes);
        return path;
      };
      // The inputs: the run's handle, then any further ones.
      const extra = Object.keys(inputs).filter((k) => /^input\.\d+$/.test(k)).sort((a, b) => Number(a.split(".")[1]) - Number(b.split(".")[1]));
      const named = alg.id === "raster.calc";
      const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
      argv.push(`--${input.name}=${named ? "A=" : ""}${await put("input", inputs.data)}`);
      for (const [i, k] of extra.entries()) argv.push(`--${input.name}=${named ? `${letters[i + 1]}=` : ""}${await put(`input${i + 2}`, inputs[k])}`);
      // A dataset param arrives as the host's input `param.<name>` (`param.<name>.<i>` in a list).
      const datasetKeys = Object.keys(inputs).filter((k) => k.startsWith("param.")).sort();
      const notes = extentNote ? [extentNote] : [];
      for (const k of datasetKeys) {
        const [, name, i] = k.split(".");
        if (!byName.get(name)?.dataset) throw new Error(`${id} has no dataset param '${name}'.`);
        let path = await put(`${name}${i ?? ""}`, inputs[k]);
        if (REPROJECT[alg.id]?.includes(name) && path.endsWith(".geojson")) {
          const moved = await toInputCrs(path, inputs.data, dir, name);
          if (moved) { path = moved.path; notes.push(`The ${name} were reprojected from ${moved.from} to the input's ${moved.to}.`); }
        }
        argv.push(`--${name}=${path}`);
      }
      for (const [name, v] of Object.entries(params)) {
        const arg = byName.get(name);
        if (name === "input" || arg.dataset) continue;
        if (name === "color-map") {
          if (readsFile(v) && !/\n/.test(v)) throw new Error(`${id} 'color-map' is the colour map's text, not a file name.`);
          const path = join(dir, "colors.txt");
          await writeFile(path, String(v).replace(/\\n/g, "\n"));
          argv.push(`--color-map=${path}`);
        } else argv.push(...flags(arg, v));
      }
      argv.push(...(FORCED[alg.id] ?? []));
      let outPath = null, outKind = null;
      if (output) {
        outKind = output.dataset.kinds[0];
        const out = OUT[outKind];
        outPath = join(dir, `result${out.ext}`);
        argv.push(`--${output.name}=${outPath}`);
        if (byName.has("output-format")) argv.push(`--output-format=${out.format}`);
        if (outKind === "multidim_raster" && byName.has("creation-option")) argv.push("--creation-option=FORMAT=NC4");
        if (byName.has("overwrite")) argv.push("--overwrite");
      } else if (report && byName.get("output-format")?.choices?.includes("json")) {
        argv.push("--output-format=json");
      }
      const { stdout, warnings, errors, exit } = await runGdal(argv, dir, { exitIsCount: alg.id === "raster.compare", progress: hooks?.progress });
      if (warnings.length) notes.push(`GDAL warned: ${[...new Set(warnings)].slice(0, 3).join(" ")}`);
      const note = notes.length ? notes.join(" ") : undefined;
      if (!output) return reportResult(stdout, note, alg.id === "raster.compare" ? { differences: exit } : {});
      const bytes = await readFile(outPath).catch(() => null);
      if (!bytes) throw new Error(`GDAL wrote no result${errors.length ? `: ${[...new Set(errors)].slice(0, 3).join(" ")}` : "."}`);
      if (outKind === "vector") return vectorResult(bytes, note);
      if (outKind === "multidim_raster") {
        return { bytes, encoding: "binary", descriptor: { kind: "raster", dtype: OUT.multidim_raster.dtype }, summary: { bytes: bytes.length, ...(note ? { note } : {}) } };
      }
      return rasterResult(outPath, bytes, note);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

/** Reproject the layer at `path` to the CRS of the input bytes, when they differ: { path, from, to },
 *  or null when they are the same or either is unknown. */
async function toInputCrs(path, inputBytes, dir, role) {
  const layer = JSON.parse(await readFile(path, "utf8"));
  const from = normalizeCrs(geojsonCrs(layer));
  let to;
  if (extensionOf(inputBytes) === ".geojson") to = normalizeCrs(geojsonCrs(JSON.parse(inputBytes.toString("utf8"))));
  else {
    const tif = join(dir, "crs-probe.tif");
    await writeFile(tif, inputBytes);
    const ds = gdal.open(tif);
    try { to = epsgOf(ds) ?? (ds.srs ? ds.srs.toWKT() : null); } finally { ds.close(); await rm(tif, { force: true }); }
  }
  if (!to || from === to) return null;
  const out = join(dir, `${role}-reprojected.geojson`);
  await runGdal(["vector", "reproject", `--input=${path}`, `--output=${out}`, "--output-format=GeoJSON", `--output-crs=${to}`, "--overwrite"], dir);
  return { path: out, from, to: /^EPSG:/.test(to) ? to : "CRS" };
}

/** A report (info, compare, schema): GDAL's JSON when it gives JSON, else its text. */
function reportResult(stdout, note, extra = {}) {
  let value;
  try {
    value = JSON.parse(stdout);
  } catch {
    value = { report: stdout };
  }
  if (value && typeof value === "object") {
    delete value.files;
    if (typeof value.description === "string" && /^input/.test(value.description)) delete value.description;
  }
  return { descriptor: null, summary: { ...extra, ...value, ...(note ? { note } : {}) } };
}

/** A raster GDAL wrote: its descriptor and band 1's statistics, as our own raster ops give them. */
function rasterResult(path, bytes, note) {
  const ds = gdal.open(path);
  try {
    const descriptor = { kind: "raster", dtype: OUT.raster.dtype, ...descriptorOf(ds) };
    const stats = datasetStats(ds);
    const notes = [ds.bands.count() > 1 ? `${ds.bands.count()} bands; the values are band 1's.` : null, note].filter(Boolean);
    return { bytes, encoding: "binary", descriptor, summary: { ...descriptor, stats, ...(notes.length ? { note: notes.join(" ") } : {}) } };
  } finally {
    ds.close();
  }
}

/** A layer GDAL wrote as GeoJSON: features, geometry types, extent and properties. */
function vectorResult(bytes, note) {
  const gj = JSON.parse(bytes.toString("utf8"));
  delete gj.name; // the layer is named for the service's file
  const features = gj.features ?? [];
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  const walk = (c) => {
    if (typeof c[0] === "number") { b[0] = Math.min(b[0], c[0]); b[1] = Math.min(b[1], c[1]); b[2] = Math.max(b[2], c[0]); b[3] = Math.max(b[3], c[1]); }
    else for (const x of c) walk(x);
  };
  for (const f of features) {
    const g = f.geometry;
    if (g?.coordinates) walk(g.coordinates);
    else if (g?.geometries) for (const p of g.geometries) if (p.coordinates) walk(p.coordinates);
  }
  const bbox = Number.isFinite(b[0]) ? b : null;
  const crs = normalizeCrs(geojsonCrs(gj));
  const summary = {
    features: features.length,
    geometryTypes: [...new Set(features.map((f) => f.geometry?.type).filter(Boolean))],
    bbox,
    properties: [...new Set(features.flatMap((f) => Object.keys(f.properties ?? {})))].slice(0, 20),
    ...(note ? { note } : {}),
  };
  if (!features.length) summary.note = ["The result has no features.", note].filter(Boolean).join(" ");
  else if (features.every((f) => !f.geometry)) {
    // Rows without geometry (zonal statistics): the reply is the only place a caller sees them.
    const rows = features.slice(0, 20).map((f) => f.properties);
    summary.rows = rows;
    summary.note = [`No feature has a geometry; the rows${features.length > 20 ? " (first 20)" : ""}: ${JSON.stringify(rows)}.`, note].filter(Boolean).join(" ");
  }
  return { bytes: Buffer.from(JSON.stringify(gj), "utf8"), encoding: "json", descriptor: { kind: "vector", dtype: OUT.vector.dtype, bbox, crs }, summary };
}

/** The ops, by the name after `gdal.`: "raster.slope" -> its op. */
export const gdalOps = Object.fromEntries(offered().map((a) => [a.id, gdalOp(a)]));
