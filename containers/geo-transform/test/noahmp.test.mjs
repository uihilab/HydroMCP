// model.noahmp (src/model/noahmp.mjs): Noah-MP run as its driver HRLDAS runs it, on one column.
//
//   - The files the op writes for the model (src/model/cdf2.mjs), read back by the service's
//     reader and by GDAL, whose NetCDF driver is netCDF's own library.
//   - The model's answers: NCAR's single-point case (Bondville, Illinois, 1998), against what
//     NCAR's own build of the same commit wrote for it, compiled apart from the image's with
//     NCAR's flags and another compiler (test/generate/noahmp.sh wrote the fixture).
//   - What the op refuses, each before the model starts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gdal, tmp } from "../src/ops/rasterio.mjs";
import { getOp } from "../src/ops/index.mjs";
import { encodeCdf2 } from "../src/model/cdf2.mjs";
import { PHYSICS, HELD, FORCING } from "../src/model/noahmp.mjs";
import { openNetcdf3File, readVariable } from "../src/remote/netcdf3.mjs";

const B = JSON.parse(await readFile(new URL("./data/noahmp-bondville.json", import.meta.url), "utf8"));
const run = (params) => getOp("model.noahmp")({ params, inputs: {} });
const END = new Date(Date.parse(B.start) + B.days * 86400e3).toISOString().replace(".000Z", "Z");
const KEPT = Object.keys(B.runs[0].values);
/** The op's params for NCAR's example run, with `change` applied to a copy. */
function example(change = () => {}) {
  const params = structuredClone({
    forcing: { start: B.start, step: B.step, ...B.forcing },
    site: B.site,
    initial: B.initial,
    run: { start: B.start, end: END, spinupLoops: 0, outputStep: B.outputStep, outputs: KEPT },
    options: { timeStep: B.step, soilLayers: B.soilLayers, forcingHeight: B.forcingHeight, landUse: B.landUse, physics: Object.fromEntries(Object.keys(PHYSICS).map((n) => [n, B.namelist[n]])) },
  });
  change(params);
  return params;
}
const reference = (label) => B.runs.find((r) => r.label.startsWith(label));
/** A reference variable as the op's columns: its name, or name_1.. for one on layers. */
const columnsOf = (name, rows) => (Array.isArray(rows[0]) ? rows[0].map((_, k) => [`${name}_${k + 1}`, rows.map((r) => r[k])]) : [[name, rows]]);
/** Equal as 32-bit numbers written to nine figures: the last figure may differ by rounding. */
const same = (got, want, what) => assert.ok(Math.abs(got - want) <= 2e-7 * Math.max(Math.abs(want), 1e-30) || Math.abs(got - want) < 1e-12, `${what}: ${got} is not ${want}`);
const refused = (params, pattern) => assert.rejects(() => run(params), pattern);

// ── the files written for the model ──────────────────────────────────────────────────

const WRITTEN = {
  dimensions: [{ name: "west_east", size: 3 }, { name: "south_north", size: 2 }, { name: "layer", size: 4 }, { name: "Time", size: null }],
  attributes: { TITLE: "a test", MAP_PROJ: 1, DX: { type: "float", value: 1000 }, TRUELAT1: 30.5, corners: [1.5, 2.5, 3.5] },
  variables: [
    { name: "depth", type: "float", dimensions: ["layer"], attributes: { units: "m" }, data: [0.1, 0.3, 0.6, 1] },
    { name: "kind", type: "int", dimensions: ["south_north", "west_east"], attributes: { description: "a class" }, data: [1, 2, 3, 4, 5, -6] },
    { name: "flag", type: "byte", dimensions: ["west_east"], attributes: {}, data: [1, 0, -1] },
    { name: "level", type: "short", dimensions: ["Time", "west_east"], attributes: {}, data: [10, 20, 30, 40, 50, 60] },
    { name: "rain", type: "float", dimensions: ["Time", "south_north", "west_east"], attributes: { units: "mm/s" }, data: Float32Array.from({ length: 12 }, (_, k) => k / 8) },
    { name: "exact", type: "double", dimensions: ["Time"], attributes: {}, data: [Math.PI, Math.E] },
  ],
};

async function onDisk(spec, read) {
  const path = tmp(".nc");
  await writeFile(path, encodeCdf2(spec));
  try {
    return await read(path);
  } finally {
    await rm(path, { force: true });
  }
}

test("a written file reads back through the service's reader: dimensions, attributes and every type", async () => {
  await onDisk(WRITTEN, async (path) => {
    const file = await openNetcdf3File(path);
    assert.equal(file.records, 2);
    assert.deepEqual(file.dimensions.map((d) => [d.name, d.size, d.record]), [["west_east", 3, false], ["south_north", 2, false], ["layer", 4, false], ["Time", 2, true]]);
    assert.equal(file.attributes.TITLE, "a test");
    assert.equal(file.attributes.MAP_PROJ, 1);
    assert.equal(file.attributes.DX, 1000);
    assert.equal(file.attributes.TRUELAT1, 30.5);
    assert.deepEqual(file.attributes.corners, [1.5, 2.5, 3.5]);
    for (const v of WRITTEN.variables) {
      const got = await readVariable(file, v.name);
      assert.deepEqual(Array.from(got.data), Array.from(v.type === "float" ? Float32Array.from(v.data) : v.data), v.name);
      assert.deepEqual(file.variables.find((x) => x.name === v.name).attributes, v.attributes, `${v.name}'s attributes`);
    }
    // One record of a record variable: the second time's row.
    assert.deepEqual(Array.from((await readVariable(file, "rain", [1, 1])).data), [9 / 8, 10 / 8, 11 / 8]);
  });
});

test("a written file reads through netCDF's own library (GDAL): the same sizes, values and attributes", async () => {
  await onDisk(WRITTEN, async (path) => {
    const ds = gdal.open(path, "mr");
    try {
      for (const v of WRITTEN.variables) {
        const array = ds.root.arrays.get(v.name);
        const sizes = array.dimensions.map((d) => d.size);
        assert.deepEqual(sizes, v.dimensions.map((name) => WRITTEN.dimensions.find((d) => d.name === name).size ?? 2), v.name);
        // gdal-async has no array for NetCDF's signed byte: it is read as a short.
        const values = array.read({ origin: sizes.map(() => 0), span: sizes, ...(v.type === "byte" ? { data_type: gdal.GDT_Int16 } : {}) });
        assert.deepEqual(Array.from(values, Number), Array.from(v.type === "float" ? Float32Array.from(v.data) : v.data), v.name);
      }
      assert.equal(ds.root.arrays.get("rain").attributes.get("units").value, "mm/s");
      assert.equal(ds.root.attributes.get("TITLE").value, "a test");
      assert.equal(Number(ds.root.attributes.get("MAP_PROJ").value), 1);
    } finally {
      ds.close();
    }
  });
});

test("a file with one record variable does not pad its records, as the format has it", async () => {
  const spec = {
    dimensions: [{ name: "n", size: 3 }, { name: "Time", size: null }],
    variables: [{ name: "b", type: "byte", dimensions: ["Time", "n"], attributes: {}, data: [1, 2, 3, 4, 5, 6, 7, 8, 9] }],
  };
  await onDisk(spec, async (path) => {
    const file = await openNetcdf3File(path);
    assert.equal(file.recordBytes, 3);
    assert.deepEqual(Array.from((await readVariable(file, "b")).data), spec.variables[0].data);
    const ds = gdal.open(path, "mr");
    try {
      assert.deepEqual(Array.from(ds.root.arrays.get("b").read({ origin: [0, 0], span: [3, 3], data_type: gdal.GDT_Int16 }), Number), spec.variables[0].data);
    } finally {
      ds.close();
    }
  });
});

test("a written file's faults are refused: a wrong count of values, an unknown dimension, two record dimensions", () => {
  const one = (variable, dimensions = [{ name: "n", size: 3 }, { name: "Time", size: null }]) => () => encodeCdf2({ dimensions, variables: [variable] });
  assert.throws(one({ name: "a", type: "float", dimensions: ["n"], data: [1, 2] }), /a holds 2 value\(s\), and its dimensions \(n\) take 3/);
  assert.throws(one({ name: "a", type: "float", dimensions: ["Time", "n"], data: [1, 2, 3, 4] }), /take a multiple of 3/);
  assert.throws(one({ name: "a", type: "float", dimensions: ["m"], data: [1] }), /is on 'm', which is not one of the file's dimensions/);
  assert.throws(one({ name: "a", type: "float", dimensions: ["n", "Time"], data: [1, 2, 3] }), /the record dimension must come first/);
  assert.throws(one({ name: "a", type: "float", dimensions: ["n"], data: [1, 2, 3] }, [{ name: "n", size: null }, { name: "Time", size: null }]), /one record dimension at most/);
});

// ── the model's answers ──────────────────────────────────────────────────────────────

test("Bondville, NCAR's example: every kept output at every output time is what NCAR's own build wrote", async () => {
  const ref = reference("example");
  const { summary: s } = await run(example());
  assert.deepEqual(s.times, ref.times);
  assert.equal(s.times.length, 241, "30 days every 3 hours, and the starting state");
  for (const [name, rows] of Object.entries(ref.values)) {
    for (const [column, want] of columnsOf(name, rows)) {
      assert.equal(s.values[column].length, want.length, column);
      want.forEach((w, i) => same(s.values[column][i], w, `${column} at ${s.times[i]}`));
      const described = s.columns.find((c) => c.name === column);
      assert.equal(described.units, ref.units[name], `${column}'s units`);
      assert.equal(described.variable, name);
    }
  }
  // The run did something: snow melted, water ran off and the soil wetted.
  assert.ok(s.values.ACSNOM.at(-1) > 5 && s.values.SFCRNOFF.at(-1) > 1 && s.values.SOIL_M_1.at(-1) > s.values.SOIL_M_1[0]);
  assert.deepEqual(s.columns.filter((c) => c.accumulated).map((c) => c.name), ["SFCRNOFF", "UGDRNOFF", "ACSNOM"]);
  assert.deepEqual(s.columns.find((c) => c.name === "SOIL_M_3"), { name: "SOIL_M_3", variable: "SOIL_M", layer: 3, units: "m3/m3", description: "volumetric soil moisture", accumulated: false });
  assert.deepEqual(s.run, { start: B.start, report: B.start, end: END, steps: 1440, timeStep: 1800, outputStep: 10800, spinupLoops: 0, forcingFiles: 1441, seconds: s.run.seconds });
  assert.deepEqual(s.model, { hrldas: B.hrldas, noahmp: B.noahmp }, "the image's model is the commit the reference was built from");
});

test("spin-up passes: the result is the last pass over the period, its totals counted from the period's start", async () => {
  // NCAR's file holds the starting state and then every output time of all three passes: the
  // last pass is its rows 480 to 720, and row 480 the state that pass began from.
  const ref = reference("two spin-up loops");
  assert.equal(ref.steps, 721);
  const { summary: s } = await run(example((p) => { p.run.spinupLoops = 2; }));
  assert.deepEqual(s.times, reference("example").times, "the period's own times, not the ones the model repeats");
  assert.equal(s.run.steps, 4320);
  const totals = new Set(["SFCRNOFF", "UGDRNOFF", "ACSNOM"]);
  for (const [name, rows] of Object.entries(ref.values)) {
    for (const [column, all] of columnsOf(name, rows)) {
      const last = all.slice(480);
      last.forEach((w, i) => {
        const want = totals.has(name) ? w - last[0] : w;
        assert.ok(Math.abs(s.values[column][i] - want) <= 1e-6 * Math.max(1, Math.abs(want)), `${column} at ${s.times[i]}: ${s.values[column][i]} is not ${want}`);
      });
    }
  }
  assert.equal(s.values.SFCRNOFF[0], 0);
  // Spun up, the soil starts wetter than the setup file's state and more water drains.
  assert.ok(s.values.SOIL_M_1[0] > B.initial.soilMoisture[0] && s.values.UGDRNOFF.at(-1) > 5 * reference("example").values.UGDRNOFF.at(-1));
});

test("a warm-up: run from run.start, given back from run.report, as NCAR's own run has those rows", async () => {
  // Ten days in: row 80 of the example's 3-hourly rows.
  const ref = reference("example");
  const report = new Date(Date.parse(B.start) + 10 * 86400e3).toISOString().replace(".000Z", "Z");
  const { summary: s } = await run(example((p) => { p.run.report = report; }));
  assert.deepEqual(s.times, ref.times.slice(80));
  assert.equal(s.run.report, report);
  assert.equal(s.run.start, B.start);
  const totals = new Set(["SFCRNOFF", "UGDRNOFF", "ACSNOM"]);
  for (const [name, rows] of Object.entries(ref.values)) {
    for (const [column, all] of columnsOf(name, rows)) {
      const kept = all.slice(80);
      kept.forEach((w, i) => {
        const want = totals.has(name) ? w - kept[0] : w;
        assert.ok(Math.abs(s.values[column][i] - want) <= 1e-6 * Math.max(1, Math.abs(want)), `${column} at ${s.times[i]}: ${s.values[column][i]} is not ${want}`);
      });
    }
  }
  // The first row given back is a time the model stepped to: its fluxes are values, not the fill.
  assert.ok(s.values.LH[0] > -9999 && s.values.ETRAN[0] > -9999);
  assert.equal(s.drift, undefined, "no spin-up passes, no drift");
  await refused(example((p) => { p.run.report = "1998-01-02T01:00:00Z"; }), /run\.report \(1998-01-02T01:00:00Z\) must be one of the run's output times from its start \(1998-01-02T00:00:00Z, every 10800 s\)/);
  await refused(example((p) => { p.run.report = END; }), /run\.report .* before its end/);
});

test("spin-up drift: the column's water at the end of the last two passes, as NCAR's own run has it", async () => {
  // Passes end at rows 480 and 720 of NCAR's file of three passes.
  const ref = reference("two spin-up loops");
  const { summary: s } = await run(example((p) => { p.run.spinupLoops = 2; }));
  const water = (r) => B.soilLayers.reduce((a, t, k) => a + ref.values.SOIL_M[r][k] * t * 1000, 0) + ref.values.SNEQV[r];
  assert.equal(s.drift.units, "mm");
  [480, 720].forEach((r, i) => assert.ok(Math.abs(s.drift.water[i] - water(r)) < 1e-3, `water at row ${r}: ${s.drift.water[i]} is not ${water(r)}`));
  assert.ok(Math.abs(s.drift.change - (water(720) - water(480))) < 1e-3);
  assert.ok(Math.abs(s.drift.relative - (water(720) - water(480)) / water(480)) < 1e-6);
});

test("physics options reach the model: Xinanjiang runoff gives NCAR's answer for it, not the example's", async () => {
  const ref = reference("Xinanjiang");
  const { summary: s } = await run(example((p) => Object.assign(p.options.physics, Object.fromEntries(Object.entries(ref.namelist).map(([k, v]) => [k, Number(v)])))));
  for (const [name, rows] of Object.entries(ref.values)) {
    for (const [column, want] of columnsOf(name, rows)) same(s.values[column].at(-1), want[0], column);
  }
  assert.ok(s.values.SFCRNOFF.at(-1) < 0.2 * reference("example").values.SFCRNOFF.at(-1));
});

test("the output step: daily output has 31 rows and the example's totals", async () => {
  const ref = reference("an hourly model step");
  const { summary: s } = await run(example((p) => { p.run.outputStep = 86400; p.run.outputs = ["SFCRNOFF", "SOIL_M"]; }));
  assert.equal(s.times.length, 31);
  assert.deepEqual([s.times[0], s.times[1], s.times.at(-1)], [B.start, "1998-01-03T00:00:00Z", END]);
  same(s.values.SFCRNOFF.at(-1), ref.values.SFCRNOFF[0], "SFCRNOFF");
  ref.values.SOIL_M[0].forEach((w, k) => same(s.values[`SOIL_M_${k + 1}`].at(-1), w, `SOIL_M_${k + 1}`));
  assert.deepEqual(s.columns.map((c) => c.name), ["SFCRNOFF", "SOIL_M_1", "SOIL_M_2", "SOIL_M_3", "SOIL_M_4"]);
});

test("part of the forcing's period, and forcing coarser than the model's step, which the model interpolates", async () => {
  // Ten days from the fifth: the run's own times, and forcing files for those days only.
  const part = await run(example((p) => { p.run.start = "1998-01-06T00:00:00Z"; p.run.end = "1998-01-16T00:00:00Z"; p.run.outputs = ["TG"]; }));
  assert.deepEqual([part.summary.times[0], part.summary.times.at(-1), part.summary.times.length], ["1998-01-06T00:00:00Z", "1998-01-16T00:00:00Z", 81]);
  assert.equal(part.summary.run.forcingFiles, 481);

  // Hourly forcing (every second value) under the half-hourly model step.
  const hourly = await run(example((p) => {
    for (const name of Object.keys(FORCING)) p.forcing[name] = p.forcing[name].filter((_, i) => i % 2 === 0);
    p.forcing.step = 3600;
  }));
  assert.equal(hourly.summary.run.forcingFiles, 721);
  assert.equal(hourly.summary.run.steps, 1440);
  const ref = reference("example").values;
  // Close to the half-hourly run and not the same: the model filled the half hours itself.
  const tg = hourly.summary.values.TG;
  assert.ok(tg.some((v, i) => v !== ref.TG[i]));
  assert.ok(tg.every((v, i) => Math.abs(v - ref.TG[i]) < 3), "ground temperature within 3 K throughout");
  assert.ok(Math.abs(hourly.summary.values.SOIL_M_1.at(-1) - ref.SOIL_M.at(-1)[0]) < 0.02);
});

const folders = async () => (await readdir(tmpdir())).filter((f) => f.startsWith("noahmp-"));

test("the run's folder is removed, after a run and after an output the model does not write", async () => {
  await run(example((p) => { p.run.end = "1998-01-03T00:00:00Z"; p.run.outputs = ["TG"]; }));
  await refused(example((p) => { p.run.end = "1998-01-03T00:00:00Z"; p.run.outputs = ["NO_SUCH"]; }), /the model writes no output 'NO_SUCH'. It writes: .*SFCRNOFF.*SOIL_M/);
  assert.deepEqual(await folders(), []);
});

/** Run the op with `script` in the model's place: a stand-in that ends as the script says. */
async function withModel(script, timeoutMs, body) {
  const dir = await mkdtemp(join(tmpdir(), "stand-in-"));
  const before = [process.env.HYDRO_NOAHMP_DIR, process.env.HYDRO_GEO_OP_TIMEOUT_MS];
  try {
    await mkdir(join(dir, "tables"));
    await writeFile(join(dir, "hrldas.exe"), `#!/bin/sh
${script}
`);
    await chmod(join(dir, "hrldas.exe"), 0o755);
    process.env.HYDRO_NOAHMP_DIR = dir;
    if (timeoutMs) process.env.HYDRO_GEO_OP_TIMEOUT_MS = String(timeoutMs);
    await body();
  } finally {
    for (const [i, name] of ["HYDRO_NOAHMP_DIR", "HYDRO_GEO_OP_TIMEOUT_MS"].entries()) {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    }
    await rm(dir, { recursive: true, force: true });
  }
}

test("a run that ends badly: the model's own words when it stops, a fault of its own, and its time running out", async () => {
  const short = example((p) => { p.run.end = "1998-01-03T00:00:00Z"; p.run.outputs = ["TG"]; });
  // The model ends a run it cannot do with a line of its own and a clean exit.
  await withModel('echo " ***DATE=1998-01-02_00:00:00"; echo " STOP Error: Water budget problem in NoahMP LSM"', 0, () =>
    refused(short, /the model stopped before the end of the run\. It said: STOP Error: Water budget problem in NoahMP LSM$/));
  await withModel("echo reading the setup file; kill -SEGV $$", 0, () =>
    refused(short, /the model ended on a fault of its own \(SIGSEGV\) and gave no result\. It said: reading the setup file/));
  await withModel("sleep 30", 7000, () => refused(short, /the model was stopped after 2 s without finishing \(48 steps\)\. Shorten the period, or lengthen the model step\./));
  // Nothing installed where the model should be.
  process.env.HYDRO_NOAHMP_DIR = join(tmpdir(), "no-such-model");
  try {
    await refused(short, /the model is not installed at .*no-such-model/);
  } finally {
    delete process.env.HYDRO_NOAHMP_DIR;
  }
  assert.deepEqual(await folders(), []);
});

// ── what is refused, before the model starts ─────────────────────────────────────────

test("forcing: a gap is named with its time, and the series must agree in length", async () => {
  await refused(example((p) => { p.forcing.Q2D[100] = null; }), /forcing\.Q2D has no number at 1998-01-04T02:00:00Z \(null\): the model cannot run across a gap/);
  await refused(example((p) => { p.forcing.PSFC.pop(); }), /forcing\.PSFC has 1440 values, and the series before it 1441/);
  await refused(example((p) => { delete p.forcing.SWDOWN; }), /forcing\.SWDOWN \(downward shortwave radiation\) must be a list/);
  await refused(example((p) => { delete p.site; }), /'site' is missing/);
});

test("forcing in another unit runs as given and is warned of, and a model that then fails says it too", async () => {
  const scaled = (name, f) => example((p) => { p.forcing[name] = p.forcing[name].map(f); });
  /** The warning, with the run's result or, should the model fail on such forcing, its failure. */
  const warned = async (params, re) => {
    const r = await run(params).then((x) => x.summary.warnings.join(" "), (e) => (/Found before the run: /.test(e.message) ? e.message : assert.fail(e.message)));
    assert.match(r, re);
  };
  // In degrees Celsius the model stops on its own ("emitted longwave <0"), and its words come
  // with the warning; in hPa it runs to the end, and the warning comes with the result.
  await assert.rejects(() => run(scaled("T2D", (v) => Math.round(v - 273.15))), /the model stopped before the end of the run\. It said: .* Found before the run: forcing\.T2D has 1441 value\(s\) outside 170 to 340, the first 4 at 1998-01-02T00:00:00Z: the model takes air temperature in K, and ran it as given\.$/);
  const hpa = await run(scaled("PSFC", (v) => v / 100));
  assert.match(hpa.summary.warnings.join(" "), /^forcing\.PSFC has 1441 value\(s\) outside 20000 to 110000, the first 993 at 1998-01-02T00:00:00Z: the model takes surface pressure in Pa, and ran it as given\.$/);
  await warned(scaled("Q2D", () => 70), /forcing\.Q2D has 1441 value\(s\) outside 0 to 0\.1, the first 70 .* the model takes specific humidity in kg\/kg/);
  // Rain as a depth per half-hour step: the first step with over 0.1 mm is the one named.
  const wet = B.forcing.RAINRATE.findIndex((v) => v * 1800 > 0.1);
  const when = new Date(Date.parse(B.start) + wet * 1800e3).toISOString().slice(0, 16);
  await warned(scaled("RAINRATE", (v) => v * 1800), new RegExp(`forcing\\.RAINRATE has \\d+ value\\(s\\) outside 0 to 0\\.1, the first [\\d.]+ at ${when}`));
  await warned(scaled("SWDOWN", () => -50), /forcing\.SWDOWN has 1441 value\(s\) outside 0 to 1500, the first -50/);
  // Forcing within what weather takes has no warning.
  assert.equal((await run(example())).summary.warnings, undefined);
});

test("the period: inside the forcing, from one of its times, whole hours, whole steps", async () => {
  await refused(example((p) => { p.run.end = "1998-02-02T00:00:00Z"; }), /the run \(1998-01-02T00:00:00Z to 1998-02-02T00:00:00Z\) must lie inside the forcing \(1998-01-02T00:00:00Z to 1998-02-01T00:00:00Z\)/);
  await refused(example((p) => { p.run.start = "1998-01-02T00:10:00Z"; }), /run\.start .* must be one of the forcing's times, which are 1800 s apart/);
  await refused(example((p) => { p.run.end = "1998-01-05T00:30:00Z"; }), /must be a whole number of hours/);
  await refused(example((p) => { p.run.end = "next week"; }), /run\.end is not a date and time/);
  await refused(example((p) => { p.options.timeStep = 1200; }), /options\.timeStep \(1200 s\) must divide the forcing's step \(1800 s\)/);
  await refused(example((p) => { p.run.outputStep = 2700; }), /run\.outputStep \(2700 s\) must be a multiple of the model step \(1800 s\)/);
  await refused(example((p) => { p.run.spinupLoops = 400; }), /1440 model steps run 401 times over \(400 spin-up pass\(es\)\) is 577440, over the 300000 one call runs/);
});

test("the site and the options: classes of the table in use, land only, every physics option given", async () => {
  await refused(example((p) => { p.site.vegetation = 17; }), /site\.vegetation 17 is water in the MODIFIED_IGBP_MODIS_NOAH classes: the model runs on land/);
  await refused(example((p) => { p.site.vegetation = 21; }), /site\.vegetation is 21, outside 1 to 20/);
  await refused(example((p) => { p.options.landUse = "USGS"; p.site.vegetation = 16; }), /16 is water in the USGS classes/);
  await refused(example((p) => { p.site.soil = 14; }), /site\.soil 14 is water/);
  await refused(example((p) => { p.options.landUse = "NLCD"; }), /options\.landUse must be USGS or MODIS/);
  await refused(example((p) => { p.initial.soilMoisture = [0.3, 0.3]; }), /initial\.soilMoisture must be a list of 4 number\(s\), one per soil layer/);
  await refused(example((p) => { delete p.options.physics.TBOT_OPTION; }), /options\.physics\.TBOT_OPTION is missing/);
  await refused(example((p) => { p.options.physics.SURFACE_RUNOFF_OPTION = 99; }), /options.physics.SURFACE_RUNOFF_OPTION is 99, outside 1 to 8/);
  await refused(example((p) => { p.options.physics.GLACIER_OPTION = 0; }), /options.physics.GLACIER_OPTION is 0, outside 1 to 2/);
  // Settings that read an input the op does not write: the model ran each to the end.
  await refused(example((p) => { p.options.physics.DYNAMIC_VEG_OPTION = 1; }), /DYNAMIC_VEG_OPTION = 1 takes the green vegetation fraction as a series in the forcing/);
  await refused(example((p) => { p.options.physics.SUBSURFACE_RUNOFF_OPTION = 5; }), /SUBSURFACE_RUNOFF_OPTION = 5 is the Miguez-Macho and Fan groundwater scheme/);
  await refused(example((p) => { p.options.physics.PCP_PARTITION_OPTION = 4; }), /PCP_PARTITION_OPTION = 4 takes snowfall as a series in the forcing/);
  await refused(example((p) => { p.options.soilLayers = [0.1, 0.3]; }), /options.soilLayers must list 4 to 10 layer thicknesses in m, the top one first: the model's roots reach the fourth layer/);
  await refused(example((p) => { p.options.physics.RUNOFF_OPTION = 3; }), /no physics option 'RUNOFF_OPTION'; the options are DYNAMIC_VEG_OPTION/);
  await refused(example((p) => { p.options.physics.CROP_OPTION = 1; }), /CROP_OPTION is held at 0: its other settings read input fields this op does not write/);
  // A held option given at the value it is held at is taken.
  assert.equal(HELD.CROP_OPTION, 0);
  const { summary } = await run(example((p) => { p.options.physics.CROP_OPTION = 0; p.run.end = "1998-01-03T00:00:00Z"; p.run.outputs = ["TG"]; }));
  assert.equal(summary.times.length, 9);
});

test("the USGS classes: the same cropland as class 2 gives a run of its own", async () => {
  // Bondville is cropland: 12 in the MODIS classes NCAR's case uses, 2 (dryland cropland) in
  // USGS's, which the National Water Model's grid is in. The run under the other table stays
  // close to the example's.
  const { summary: s } = await run(example((p) => { p.options.landUse = "USGS"; p.site.vegetation = 2; }));
  const ref = reference("example").values;
  assert.ok(Math.abs(s.values.SOIL_M_1.at(-1) - ref.SOIL_M.at(-1)[0]) < 0.03);
  assert.ok(s.values.TG.every((v, i) => Math.abs(v - ref.TG[i]) < 5));
});

test("what the model makes of the starting state is said: snow depth from snow water, soil cut to saturation, a glacier frozen", async () => {
  const snowy = await run(example((p) => { p.initial.snowWater = 100; p.initial.snowDepth = 0; }));
  assert.ok(snowy.summary.adjusted.some((n) => /^initial\.snowDepth is 0 beside 100 mm of snow water: the model starts the snow 0\.5 m deep \(0\.005 m a mm\)\.$/.test(n)), JSON.stringify(snowy.summary.adjusted));
  // Wetter than any soil holds: cut to the class's saturation, read from the model's own table.
  const wet = await run(example((p) => { p.initial.soilMoisture = p.initial.soilMoisture.map(() => 0.9); }));
  assert.ok(wet.summary.adjusted.some((n) => /^initial\.soilMoisture is above 0\.\d+ m3\/m3, saturation for soil class \d+, in layer\(s\) 1, 2, 3, 4: the model starts them at 0\.\d+\.$/.test(n)), JSON.stringify(wet.summary.adjusted));
  const plain = await run(example());
  assert.equal(plain.summary.adjusted, undefined);
});

test("a run followed as a job: its steps from the model's dates, spin-up passes counted, no call's time limit, and a cancel ends it with nothing", async () => {
  // 48 half-hour steps a pass, two passes. The stand-in gets 18 h into the first and 6 h into the second, then waits.
  const params = example((p) => { p.run.end = "1998-01-03T00:00:00Z"; p.run.spinupLoops = 1; p.run.outputs = ["TG"]; });
  const script = 'for h in 00 06 12 18; do echo " ***DATE=1998-01-02_$h:00:00"; sleep 0.3; done; echo " ***DATE=1998-01-02_00:00:00"; echo " ***DATE=1998-01-02_06:00:00"; sleep 60';
  await withModel(script, 3000, async () => {
    let dir;
    let stop;
    const hooks = { waiting: () => {}, started: (d) => (dir = d), cancelled: new Promise((resolve) => (stop = resolve)) };
    const began = Date.now();
    const running = getOp("model.noahmp")({ params, inputs: {}, hooks });
    let seen;
    while (!(seen?.phase === "running" && seen.stepsDone === 60)) {
      assert.ok(Date.now() - began < 15_000, `progress never got to step 60: ${JSON.stringify(seen)}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
      seen = dir ? JSON.parse(await readFile(join(dir, "progress.json"), "utf8").catch(() => "null")) : null;
    }
    assert.deepEqual([seen.steps, seen.pass, seen.passes, seen.date], [96, 2, 2, "1998-01-02T06:00:00Z"]);
    // Past the 3 s a call is given here, and not stopped for it.
    while (Date.now() - began < 4000) await new Promise((resolve) => setTimeout(resolve, 200));
    stop();
    await assert.rejects(running, /^Error: model\.noahmp: the run was stopped by the user after \d+ s of the model, before its end, and gave nothing/);
  });
});
