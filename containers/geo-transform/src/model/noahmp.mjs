// Noah-MP, NCAR's land surface model, run as its offline driver HRLDAS runs it.
// The image holds the model compiled from source (Dockerfile, stage `noahmp`): one binary,
// which reads a namelist, a setup file of where each cell is and its starting state, and one
// forcing file per forcing time, and writes its output as one NetCDF file. A run here is a
// folder of those files made from the call's params, the binary run in it, the output read
// back and the folder removed.
//
// The op is the mechanism and takes every setting it runs with: it has no defaults of its own.
// The gateway function that calls it (the server's src/hydromcp/noahmp.ts) holds them, so
// they are in one place and each is stated in a reply.
//
// One column: a grid of one cell. The model's cells do not exchange water, so a column is the
// model whole; a grid is the same run over more cells, and takes files this op does not read
// yet.

import { spawn } from "node:child_process";
import { mkdtemp, mkdir, open, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNetcdf3File, readVariable } from "../remote/netcdf3.mjs";
import { opTimeoutMs } from "../pool.mjs";
import { encodeCdf2 } from "./cdf2.mjs";

const home = () => process.env.HYDRO_NOAHMP_DIR || "/opt/noahmp";

/**
 * The forcing the model reads, by the names HRLDAS gives them, in the units it takes them in.
 * `min` and `max` are the widest values weather at the ground takes in those units, and a
 * series outside them is warned of, and run as given (the user, 2026-10-14: wrong units are
 * warned of, not refused): the model checks none of this. It ran pressure in hPa and rain in
 * mm a step to the end and gave an answer, and humidity in percent gave a ground at 470 K. The
 * limits catch a series in another unit; they are not a check of the weather.
 */
export const FORCING = {
  T2D: { what: "air temperature", units: "K", min: 170, max: 340 },
  Q2D: { what: "specific humidity", units: "kg/kg", min: 0, max: 0.1 },
  PSFC: { what: "surface pressure", units: "Pa", min: 20000, max: 110000 },
  U2D: { what: "eastward wind", units: "m/s", min: -150, max: 150 },
  V2D: { what: "northward wind", units: "m/s", min: -150, max: 150 },
  LWDOWN: { what: "downward longwave radiation", units: "W/m2", min: 0, max: 900 },
  SWDOWN: { what: "downward shortwave radiation", units: "W/m2", min: 0, max: 1500 },
  RAINRATE: { what: "precipitation rate", units: "mm/s", min: 0, max: 0.1 },
};

const GREEN = "takes the green vegetation fraction as a series in the forcing, which this op does not write: the model would run with next to no vegetation";
const GROUNDWATER = "is the Miguez-Macho and Fan groundwater scheme, which reads water table and river fields this op does not write";
/**
 * The physics options of HRLDAS's namelist that a run sets, by its names: each takes 1 to
 * `max` (the settings its namelist guide lists, hrldas/run/README.namelist), less the ones in
 * `not`, which read an input the files written here do not carry. The model itself checks
 * few of them: a setting it has no scheme for ran on into a water balance error, and the
 * ones in `not` ran and gave an answer for inputs that were not there.
 */
export const PHYSICS = {
  DYNAMIC_VEG_OPTION: { max: 9, not: { 1: GREEN, 6: GREEN, 7: GREEN } },
  CANOPY_STOMATAL_RESISTANCE_OPTION: { max: 2 },
  BTR_OPTION: { max: 3 },
  SURFACE_RUNOFF_OPTION: { max: 8, not: { 5: GROUNDWATER } },
  SUBSURFACE_RUNOFF_OPTION: { max: 8, not: { 5: GROUNDWATER } },
  DVIC_INFILTRATION_OPTION: { max: 3 },
  SURFACE_DRAG_OPTION: { max: 2 },
  FROZEN_SOIL_OPTION: { max: 2 },
  SUPERCOOLED_WATER_OPTION: { max: 2 },
  RADIATIVE_TRANSFER_OPTION: { max: 3 },
  SNOW_COMPACTION_OPTION: { max: 2 },
  SNOW_ALBEDO_OPTION: { max: 3 },
  SNOW_COVER_OPTION: { max: 2 },
  PCP_PARTITION_OPTION: { max: 5, not: { 4: "takes snowfall as a series in the forcing, which this op does not write" } },
  SNOW_THERMAL_CONDUCTIVITY: { max: 5 },
  TBOT_OPTION: { max: 2 },
  TEMP_TIME_SCHEME_OPTION: { max: 3 },
  GLACIER_OPTION: { max: 2 },
  SURFACE_RESISTANCE_OPTION: { max: 4 },
  PEDOTRANSFER_OPTION: { max: 1 },
};
/** Namelist options this op holds at one value: each of the others reads input fields that the
 *  files written here do not carry (crop calendars, irrigated fractions, drain and wetland
 *  maps, soil composition by layer, urban canopy parameters). */
export const HELD = {
  SOIL_DATA_OPTION: 1, CROP_OPTION: 0, IRRIGATION_OPTION: 0, IRRIGATION_METHOD: 0, TILE_DRAINAGE_OPTION: 0, WETLAND_OPTION: 0,
  SF_URBAN_PHYSICS: 0, USE_WUDAPT_LCZ: 0,
};
/** The two land-use schemes the model's table holds, with the classes it treats apart
 *  (NoahmpTable.TBL). */
export const LAND_USE = {
  USGS: { name: "USGS", classes: 27, water: 16, urban: 1, ice: 24 },
  MODIS: { name: "MODIFIED_IGBP_MODIS_NOAH", classes: 20, water: 17, urban: 13, ice: 15 },
};
const SOIL_CLASSES = 19;
const SOIL_WATER = 14;

/** Each STAS soil class's saturated soil moisture (m3/m3), as the model's table has it
 *  (NoahmpTable.TBL, &noahmp_soil_stas_parameters, MAXSMC; SLTYPE is "STAS"). Read once. */
let saturations;
async function saturation(soil) {
  saturations ??= readFile(join(home(), "tables", "NoahmpTable.TBL"), "utf8")
    .then((text) => {
      const block = text.slice(text.indexOf("&noahmp_soil_stas_parameters"));
      const row = /^\s*MAXSMC\s*=\s*(.+)$/m.exec(block.slice(0, block.indexOf("\n/")));
      return row ? row[1].split(",").map((v) => Number(v.trim())) : [];
    })
    .catch(() => []);
  const values = await saturations;
  return Number.isFinite(values[soil - 1]) ? values[soil - 1] : null;
}

/**
 * What the model makes of the starting state, which it changes without a word
 * (NoahmpInitMainMod.F90 at the image's commit): a glacier starts frozen; soil wetter than its
 * class's saturation is cut to it; a snow depth or snow water left at 0 beside the other is
 * made from it at 0.005 m a mm; snow water over 2000 mm is cut to it. Said, so the reply's
 * starting state is the one the model ran from.
 */
async function adjustedStart(p) {
  const out = [];
  const { site, initial, landUse } = p;
  if (site.vegetation === landUse.ice) {
    out.push(`site.vegetation ${site.vegetation} is ice in the ${landUse.name} classes: the model starts every soil layer frozen, at 263.15 K or colder, under 10 mm of snow water or more, whatever initial.soilMoisture, initial.soilTemperature and initial.snowWater are.`);
    return out;
  }
  const most = await saturation(site.soil);
  if (most !== null) {
    const over = initial.soilMoisture.map((v, i) => (v > most ? i + 1 : 0)).filter(Boolean);
    if (over.length) out.push(`initial.soilMoisture is above ${most} m3/m3, saturation for soil class ${site.soil}, in layer(s) ${over.join(", ")}: the model starts them at ${most}.`);
  }
  let { snowWater: swe, snowDepth: depth } = initial;
  if (swe > 0 && depth === 0) {
    depth = swe * 0.005;
    out.push(`initial.snowDepth is 0 beside ${swe} mm of snow water: the model starts the snow ${round(depth)} m deep (0.005 m a mm).`);
  } else if (depth > 0 && swe === 0) {
    swe = depth / 0.005;
    out.push(`initial.snowWater is 0 beside snow ${depth} m deep: the model starts it at ${round(swe)} mm of water (0.005 m a mm).`);
  }
  if (swe > 2000) out.push(`initial.snowWater is ${swe} mm: the model starts it at 2000 mm, the most it takes, and the depth in proportion (${round((depth * 2000) / swe)} m).`);
  return out;
}
/** Roots reach the fourth layer in the vegetation table's forest and crop classes, and the
 *  model does not check that the layer is there: with two it ended on a memory fault. HRLDAS
 *  holds ten at most. */
const MIN_SOIL_LAYERS = 4;
const MAX_SOIL_LAYERS = 10;

/** How many model steps one call may run, spin-up passes counted. Where this was measured
 *  a column ran 4,900 steps a second with a forcing file to write for each, so
 *  the limit is about a minute of the op's time: 34 years of hourly steps. A run followed as a
 *  job (../jobs.mjs) has no call's time, and no limit: the machine's disk and memory are its. */
const maxSteps = () => Number(process.env.HYDRO_NOAHMP_MAX_STEPS) || 300_000;

const fail = (message) => new Error(`model.noahmp: ${message}`);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const two = (n) => String(n).padStart(2, "0");
const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");

function time(text, what) {
  const ms = typeof text === "string" ? Date.parse(text) : NaN;
  if (!Number.isFinite(ms)) throw fail(`${what} is not a date and time (${JSON.stringify(text)}); give it as 2020-01-31T00:00:00Z`);
  return ms;
}
function number(v, what, { min = -Infinity, max = Infinity, whole = false } = {}) {
  if (typeof v !== "number" || !Number.isFinite(v)) throw fail(`${what} must be a number (got ${JSON.stringify(v)})`);
  if (whole && !Number.isInteger(v)) throw fail(`${what} must be a whole number (got ${v})`);
  if (v < min || v > max) throw fail(`${what} is ${v}, outside ${min} to ${max}`);
  return v;
}
function list(v, what, length, limits) {
  if (!Array.isArray(v) || v.length !== length) throw fail(`${what} must be a list of ${length} number(s), one per soil layer`);
  return v.map((x, i) => number(x, `${what}[${i}]`, limits));
}

/** Everything a run needs, checked, or a refusal that names what is wrong. */
function plan(params, background = false) {
  for (const part of ["forcing", "site", "initial", "run", "options"]) {
    if (!isObject(params[part])) throw fail(`'${part}' is missing; the op takes forcing, site, initial, run and options`);
  }
  const { forcing, site, initial, run, options } = params;

  const step = number(forcing.step, "forcing.step", { min: 1, whole: true });
  const first = time(forcing.start, "forcing.start");
  const series = {};
  const warnings = [];
  let count;
  for (const [name, { what, units, min, max }] of Object.entries(FORCING)) {
    const values = forcing[name];
    if (!Array.isArray(values) || values.length < 2) throw fail(`forcing.${name} (${what}) must be a list of two or more numbers`);
    if (count !== undefined && values.length !== count) throw fail(`forcing.${name} has ${values.length} values, and the series before it ${count}`);
    count = values.length;
    const bad = values.findIndex((v) => typeof v !== "number" || !Number.isFinite(v));
    if (bad >= 0) throw fail(`forcing.${name} has no number at ${iso(first + bad * step * 1000)} (${JSON.stringify(values[bad])}): the model cannot run across a gap`);
    const out = values.findIndex((v) => v < min || v > max);
    if (out >= 0) {
      const n = values.filter((v) => v < min || v > max).length;
      warnings.push(`forcing.${name} has ${n} value(s) outside ${min} to ${max}, the first ${values[out]} at ${iso(first + out * step * 1000)}: the model takes ${what} in ${units}, and ran it as given.`);
    }
    series[name] = values;
  }
  const last = first + (count - 1) * step * 1000;

  const timeStep = number(options.timeStep, "options.timeStep", { min: 1, whole: true });
  if (step % timeStep !== 0) throw fail(`options.timeStep (${timeStep} s) must divide the forcing's step (${step} s)`);
  const start = time(run.start, "run.start");
  const end = time(run.end, "run.end");
  if (start < first || end > last) throw fail(`the run (${iso(start)} to ${iso(end)}) must lie inside the forcing (${iso(first)} to ${iso(last)})`);
  if ((start - first) % (step * 1000) !== 0) throw fail(`run.start (${iso(start)}) must be one of the forcing's times, which are ${step} s apart from ${iso(first)}`);
  const seconds = (end - start) / 1000;
  // HRLDAS takes a run's length in whole hours.
  if (seconds < 3600 || seconds % 3600 !== 0) throw fail(`the run must be a whole number of hours, and one or more (${iso(start)} to ${iso(end)} is ${seconds / 3600})`);
  if ((start - first) / 1000 + Math.ceil(seconds / step) * step > (count - 1) * step) throw fail(`the forcing must reach the first of its times at or after the run's end (${iso(end)}), and it stops at ${iso(last)}`);
  if (seconds % timeStep !== 0) throw fail(`the run's length (${seconds} s) must be a whole number of model steps (${timeStep} s)`);
  const outputStep = number(run.outputStep, "run.outputStep", { min: 1, whole: true });
  if (outputStep % timeStep !== 0 || seconds % outputStep !== 0) throw fail(`run.outputStep (${outputStep} s) must be a multiple of the model step (${timeStep} s) and divide the run's length (${seconds} s)`);
  // The first time given back: the run's start, or a later output time, the hours before it a warm-up.
  const report = run.report === undefined || run.report === null ? start : time(run.report, "run.report");
  if (report < start || report >= end || ((report - start) / 1000) % outputStep !== 0) {
    throw fail(`run.report (${iso(report)}) must be one of the run's output times from its start (${iso(start)}, every ${outputStep} s) and before its end (${iso(end)})`);
  }
  const loops = number(run.spinupLoops, "run.spinupLoops", { min: 0, whole: true });
  const steps = (seconds / timeStep) * (1 + loops);
  if (!background && steps > maxSteps()) {
    throw fail(`${seconds / timeStep} model steps${loops ? ` run ${1 + loops} times over (${loops} spin-up pass(es))` : ""} is ${steps}, over the ${maxSteps()} one call runs. Shorten the period, or lengthen the model step.`);
  }
  if (!Array.isArray(run.outputs) || !run.outputs.length || run.outputs.some((o) => typeof o !== "string")) throw fail("run.outputs must be a list of the model's output names, such as SFCRNOFF");

  const thick = options.soilLayers;
  if (!Array.isArray(thick) || thick.length < MIN_SOIL_LAYERS || thick.length > MAX_SOIL_LAYERS) {
    throw fail(`options.soilLayers must list ${MIN_SOIL_LAYERS} to ${MAX_SOIL_LAYERS} layer thicknesses in m, the top one first: the model's roots reach the fourth layer`);
  }
  thick.forEach((t, i) => number(t, `options.soilLayers[${i}]`, { min: 0.001 }));
  const height = number(options.forcingHeight, "options.forcingHeight", { min: 0.1 });
  const landUse = LAND_USE[String(options.landUse).toUpperCase()] ?? Object.values(LAND_USE).find((l) => l.name === options.landUse);
  if (!landUse) throw fail(`options.landUse must be USGS or MODIS (got ${JSON.stringify(options.landUse)})`);

  if (!isObject(options.physics)) throw fail("options.physics must hold the namelist's physics options");
  const physics = {};
  for (const [name, { max, not = {} }] of Object.entries(PHYSICS)) {
    if (options.physics[name] === undefined) throw fail(`options.physics.${name} is missing`);
    physics[name] = number(options.physics[name], `options.physics.${name}`, { min: 1, max, whole: true });
    if (not[physics[name]]) throw fail(`${name} = ${physics[name]} ${not[physics[name]]}`);
  }
  for (const name of Object.keys(options.physics)) {
    if (name in HELD) {
      if (options.physics[name] !== HELD[name]) throw fail(`${name} is held at ${HELD[name]}: its other settings read input fields this op does not write`);
    } else if (!(name in PHYSICS)) throw fail(`no physics option '${name}'; the options are ${Object.keys(PHYSICS).join(", ")}`);
  }

  const vegetation = number(site.vegetation, "site.vegetation", { min: 1, max: landUse.classes, whole: true });
  if (vegetation === landUse.water) throw fail(`site.vegetation ${vegetation} is water in the ${landUse.name} classes: the model runs on land`);
  const soil = number(site.soil, "site.soil", { min: 1, max: SOIL_CLASSES, whole: true });
  if (soil === SOIL_WATER) throw fail(`site.soil ${soil} is water: the model runs on land`);
  return {
    series, warnings, step, first, count, start, report, end, seconds, timeStep, outputStep, loops, steps, outputs: [...new Set(run.outputs)],
    thick, height, landUse, physics,
    site: {
      latitude: number(site.latitude, "site.latitude", { min: -90, max: 90 }),
      longitude: number(site.longitude, "site.longitude", { min: -180, max: 360 }),
      elevation: number(site.elevation, "site.elevation", { min: -500, max: 9000 }),
      vegetation, soil,
      deepSoilTemperature: number(site.deepSoilTemperature, "site.deepSoilTemperature", { min: 150, max: 350 }),
      greenMax: number(site.greenMax, "site.greenMax", { min: 0, max: 100 }),
      greenMin: number(site.greenMin, "site.greenMin", { min: 0, max: 100 }),
      lai: number(site.lai, "site.lai", { min: 0, max: 20 }),
    },
    initial: {
      soilMoisture: list(initial.soilMoisture, "initial.soilMoisture", thick.length, { min: 0, max: 1 }),
      soilTemperature: list(initial.soilTemperature, "initial.soilTemperature", thick.length, { min: 150, max: 350 }),
      snowWater: number(initial.snowWater, "initial.snowWater", { min: 0 }),
      snowDepth: number(initial.snowDepth, "initial.snowDepth", { min: 0 }),
      canopyWater: number(initial.canopyWater, "initial.canopyWater", { min: 0 }),
      skinTemperature: number(initial.skinTemperature, "initial.skinTemperature", { min: 150, max: 350 }),
    },
  };
}

const CELL = ["Time", "south_north", "west_east"];
const field = (name, type, description, units, data, dimensions = CELL) => ({ name, type, dimensions, attributes: { description, units }, data });

/** The setup file of one cell, as HRLDAS's create_point_data writes it. */
function setupFile(p) {
  const { site: s, initial: i, thick, landUse } = p;
  // Each layer's node is at its middle.
  let top = 0;
  const nodes = thick.map((t) => (top += t) - t / 2);
  const layer = ["Time", "soil_layers_stag"];
  const column = ["Time", "soil_layers_stag", "south_north", "west_east"];
  return encodeCdf2({
    dimensions: [{ name: "west_east", size: 1 }, { name: "south_north", size: 1 }, { name: "soil_layers_stag", size: thick.length }, { name: "Time", size: null }],
    attributes: {
      TITLE: "HydroMCP model.noahmp: one cell", GRID_ID: 1, MMINLU: landUse.name, ISWATER: landUse.water, ISURBAN: landUse.urban, ISICE: landUse.ice,
      DX: { type: "float", value: 0 }, DY: { type: "float", value: 0 }, TRUELAT1: { type: "float", value: 0 }, TRUELAT2: { type: "float", value: 0 },
      STAND_LON: { type: "float", value: 0 }, MAP_PROJ: 0,
    },
    variables: [
      field("XLAT", "float", "latitude", "degrees_north", [s.latitude]),
      field("XLONG", "float", "longitude", "degrees_east", [s.longitude]),
      field("TMN", "float", "soil temperature lower boundary", "K", [s.deepSoilTemperature]),
      field("HGT", "float", "elevation", "m", [s.elevation]),
      field("SEAICE", "float", "sea ice fraction", "-", [0]),
      field("MAPFAC_MX", "float", "map factor", "-", [1]),
      field("MAPFAC_MY", "float", "map factor", "-", [1]),
      field("SHDMAX", "float", "maximum annual vegetation cover", "%", [s.greenMax]),
      field("SHDMIN", "float", "minimum annual vegetation cover", "%", [s.greenMin]),
      field("LAI", "float", "leaf area index", "m2/m2", [s.lai]),
      field("XLAND", "int", "land mask: 1=land/ice", "-", [1]),
      field("IVGTYP", "int", "vegetation type", "-", [s.vegetation]),
      field("ISLTYP", "int", "soil texture type", "-", [s.soil]),
      field("SNOW", "float", "snow water equivalent", "mm", [i.snowWater]),
      field("SNODEP", "float", "snow depth", "m", [i.snowDepth]),
      field("CANWAT", "float", "canopy surface water", "mm", [i.canopyWater]),
      field("TSK", "float", "surface skin temperature", "K", [i.skinTemperature]),
      field("DZS", "float", "soil layer thicknesses", "m", thick, layer),
      field("ZS", "float", "soil node depths", "m", nodes, layer),
      field("TSLB", "float", "soil temperature", "K", i.soilTemperature, column),
      field("SMOIS", "float", "volumetric soil moisture", "m3/m3", i.soilMoisture, column),
    ],
  });
}

/** The forcing file of one time. */
const forcingFile = (p, k) =>
  encodeCdf2({
    dimensions: [{ name: "west_east", size: 1 }, { name: "south_north", size: 1 }, { name: "Time", size: null }],
    attributes: { TITLE: "HydroMCP model.noahmp: one cell" },
    variables: Object.entries(FORCING).map(([name, { what, units }]) => field(name, "float", what, units, [p.series[name][k]])),
  });

/** HRLDAS's name for the forcing file of a time: to the hour, the minute or the second, as the
 *  forcing's step needs. */
function forcingName(ms, step) {
  const d = new Date(ms);
  const hour = `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}${two(d.getUTCHours())}`;
  const stamp = step % 3600 === 0 ? hour : step % 60 === 0 ? hour + two(d.getUTCMinutes()) : hour + two(d.getUTCMinutes()) + two(d.getUTCSeconds());
  return `${stamp}.LDASIN_DOMAIN1`;
}

function namelist(p) {
  const d = new Date(p.start);
  const lines = [
    `HRLDAS_SETUP_FILE = "./setup.nc"`, `INDIR = "./forcing"`, `OUTDIR = "./out"`,
    `START_YEAR = ${d.getUTCFullYear()}`, `START_MONTH = ${two(d.getUTCMonth() + 1)}`, `START_DAY = ${two(d.getUTCDate())}`,
    `START_HOUR = ${two(d.getUTCHours())}`, `START_MIN = ${two(d.getUTCMinutes())}`,
    `KHOUR = ${p.seconds / 3600}`, `SPINUP_LOOPS = ${p.loops}`,
    ...Object.keys(FORCING).map((name) => `FORCING_NAME_${{ T2D: "T", Q2D: "Q", U2D: "U", V2D: "V", PSFC: "P", LWDOWN: "LW", SWDOWN: "SW", RAINRATE: "PR" }[name]} = "${name}"`),
    ...Object.entries({ ...p.physics, ...HELD }).map(([name, v]) => `${name} = ${v}`),
    `FORCING_TIMESTEP = ${p.step}`, `NOAH_TIMESTEP = ${p.timeStep}`, `OUTPUT_TIMESTEP = ${p.outputStep}`,
    // Every output time in one file, the starting state among them; no restart files.
    `SPLIT_OUTPUT_COUNT = 0`, `SKIP_FIRST_OUTPUT = .false.`, `RESTART_FREQUENCY_HOURS = 0`,
    `NSOIL = ${p.thick.length}`, ...p.thick.map((t, i) => `soil_thick_input(${i + 1}) = ${t}`),
    `ZLVL = ${p.height}`,
  ];
  return `&NOAHLSM_OFFLINE\n${lines.map((l) => ` ${l}`).join("\n")}\n/\n`;
}

/** Run the binary in `dir`, its words going to run.log. Resolves with how it ended; `stop`, a
 *  promise, ends it (a job's cancel). */
function execute(dir, timeoutMs, stop) {
  return new Promise((resolve, reject) => {
    open(join(dir, "run.log"), "w").then((log) => {
      const child = spawn(join(home(), "hrldas.exe"), [], { cwd: dir, stdio: ["ignore", log.fd, log.fd], timeout: timeoutMs, killSignal: "SIGKILL" });
      let stopped = false;
      stop?.then(() => {
        stopped = true;
        child.kill("SIGKILL");
      });
      child.once("error", (e) => log.close().then(() => reject(e)));
      child.once("close", (code, signal) => log.close().then(() => resolve({ code, signal, stopped })));
    }, reject);
  });
}

/** Where a run followed as a job is, for the job's view (../jobs.mjs reads progress.json):
 *  replaced whole, so no reader sees half of it. */
async function report(dir, progress) {
  await writeFile(join(dir, "progress.tmp"), JSON.stringify(progress)).catch(() => {});
  await rename(join(dir, "progress.tmp"), join(dir, "progress.json")).catch(() => {});
}

/** The model's steps done, read every 2 s from the date of each line it writes (" ***DATE=..."):
 *  a date earlier than the last is the next spin-up pass. Gives the function that stops it. */
function follow(dir, p, began) {
  const perPass = p.seconds / p.timeStep;
  const passes = 1 + p.loops;
  let offset = 0;
  let rest = "";
  let pass = 0;
  let last = -Infinity;
  let done = 0;
  const tick = async () => {
    const fh = await open(join(dir, "run.log"), "r").catch(() => null);
    if (fh) {
      try {
        const { size } = await fh.stat();
        if (size > offset) {
          const buf = Buffer.alloc(size - offset);
          await fh.read(buf, 0, buf.length, offset);
          offset = size;
          const lines = (rest + buf.toString("latin1")).split("\n");
          rest = lines.pop();
          for (const line of lines) {
            const m = /DATE=\s*(\d{4})-(\d\d)-(\d\d)_(\d\d):(\d\d):(\d\d)/.exec(line);
            if (!m) continue;
            const t = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
            if (t < last) pass++;
            last = t;
            done = Math.min(p.steps, pass * perPass + Math.max(0, Math.round((t - p.start) / 1000 / p.timeStep)));
          }
        }
      } finally {
        await fh.close();
      }
    }
    await report(dir, { phase: "running", steps: p.steps, stepsDone: done, pass: Math.min(passes, pass + 1), passes, date: Number.isFinite(last) ? iso(last) : null, runSeconds: (Date.now() - began) / 1000 });
  };
  const timer = setInterval(() => void tick(), 2000);
  return () => clearInterval(timer);
}

/** What the model said last that is not its line per step: the reason a run stopped. */
async function lastWords(dir) {
  const text = await readFile(join(dir, "run.log"), "utf8").catch(() => "");
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("***DATE="));
  return lines.slice(-4).join(" | ").slice(0, 600);
}

const round = (v) => Number(v.toPrecision(9));

/** The asked-for outputs of the last pass over the period, from run.report, a column each (one
 *  per layer for a variable on layers). The model writes the starting state and then every
 *  output time of every pass, so the last pass is the file's last rows, and the row before them
 *  its start. With spin-up passes, the column's water (soil and snow) at the end of the last
 *  two passes: how far the last one moved it. */
async function readOutput(dir, p) {
  const name = (await readdir(join(dir, "out"))).find((f) => f.includes(".LDASOUT_DOMAIN"));
  if (!name) return null;
  const file = await openNetcdf3File(join(dir, "out", name));
  const perPass = p.seconds / p.outputStep;
  if (file.records !== perPass * (1 + p.loops) + 1) return null;
  const skip = (p.report - p.start) / 1000 / p.outputStep;
  const kept = perPass - skip;
  const rows = [file.records - kept - 1, file.records];
  const stamps = await readVariable(file, "Times", [rows]);
  const width = stamps.shape[1];
  const lastStamp = Buffer.from(stamps.data.subarray(kept * width, (kept + 1) * width)).toString("latin1");
  if (Date.parse(`${lastStamp.replace("_", "T")}Z`) !== p.end) throw new Error(`the model's last output is at ${lastStamp}, and the run ends ${iso(p.end)}`);

  const onTime = file.variables.filter((v) => v.record && v.type !== "char" && v.dimensions.length >= 3);
  const columns = [];
  const values = {};
  for (const asked of p.outputs) {
    const v = onTime.find((x) => x.name === asked) ?? onTime.find((x) => x.name.toLowerCase() === asked.toLowerCase());
    if (!v) throw fail(`the model writes no output '${asked}'. It writes: ${onTime.map((x) => x.name).join(", ")}`);
    const { data } = await readVariable(file, v.name, [rows]);
    const layers = data.length / (kept + 1);
    const description = String(v.attributes.description ?? "").trim();
    // A total the model adds to at every step: counted here from the period's start, so the
    // spin-up passes before it are not in it.
    const accumulated = /accumulat/i.test(description);
    for (let k = 0; k < layers; k++) {
      const column = layers > 1 ? `${v.name}_${k + 1}` : v.name;
      const base = accumulated ? data[k] : 0;
      values[column] = Array.from({ length: kept + 1 }, (_, t) => round(data[t * layers + k] - base));
      columns.push({ name: column, variable: v.name, ...(layers > 1 ? { layer: k + 1 } : {}), units: String(v.attributes.units ?? "").trim(), description, accumulated });
    }
  }
  let drift;
  if (p.loops > 0) {
    const ends = [file.records - perPass - 1, file.records - 1];
    const water = [];
    for (const r of ends) {
      const soil = (await readVariable(file, "SOIL_M", [[r, r + 1]])).data;
      const snow = (await readVariable(file, "SNEQV", [[r, r + 1]])).data;
      water.push(p.thick.reduce((a, t, k) => a + soil[k] * t * 1000, 0) + snow[0]);
    }
    drift = { water: water.map((w) => round(w)), units: "mm", change: round(water[1] - water[0]), relative: water[0] ? round((water[1] - water[0]) / water[0]) : null };
  }
  return { times: Array.from({ length: kept + 1 }, (_, t) => iso(p.report + t * p.outputStep * 1000)), columns, values, ...(drift ? { drift } : {}) };
}

/** The commits the binary was compiled from. */
async function version() {
  const text = await readFile(join(home(), "VERSION"), "utf8").catch(() => "");
  return Object.fromEntries(text.trim().split("\n").filter(Boolean).map((l) => l.split(" ")));
}

export async function noahmp({ params, hooks }) {
  const p = plan(params ?? {}, Boolean(hooks));
  try {
    return await runModel(p, hooks);
  } catch (e) {
    // Forcing in another unit runs as given: should the model then fail, the warning may be why.
    if (p.warnings.length && e instanceof Error) e.message += ` Found before the run: ${p.warnings.join(" ")}`;
    throw e;
  }
}

async function runModel(p, hooks) {
  const began = Date.now();
  const adjusted = await adjustedStart(p);
  const dir = await mkdtemp(join(tmpdir(), "noahmp-"));
  // A job: its progress from here, a cancel ending the model. Asked before the model starts,
  // the forcing is not written on.
  let cancelled = false;
  hooks?.cancelled?.then(() => (cancelled = true));
  hooks?.started(dir);
  try {
    await mkdir(join(dir, "forcing"));
    await mkdir(join(dir, "out"));
    for (const table of await readdir(join(home(), "tables")).catch(() => { throw new Error(`the model is not installed at ${home()}`); })) {
      await symlink(join(home(), "tables", table), join(dir, table));
    }
    await writeFile(join(dir, "namelist.hrldas"), namelist(p));
    await writeFile(join(dir, "setup.nc"), setupFile(p));
    const from = (p.start - p.first) / (p.step * 1000);
    const files = Math.ceil(p.seconds / p.step) + 1;
    let reported = 0;
    for (let k = 0; k < files; k += 256) {
      if (cancelled) throw fail("the run was stopped by the user before the model started, and gave nothing");
      await Promise.all(Array.from({ length: Math.min(256, files - k) }, (_, j) =>
        writeFile(join(dir, "forcing", forcingName(p.start + (k + j) * p.step * 1000, p.step)), forcingFile(p, from + k + j))));
      if (hooks && Date.now() - reported >= 2000) {
        reported = Date.now();
        await report(dir, { phase: "forcing", files, filesDone: Math.min(files, k + 256), steps: p.steps, stepsDone: 0 });
      }
    }
    if (cancelled) throw fail("the run was stopped by the user before the model started, and gave nothing");

    const left = hooks ? 0 : Math.max(1000, opTimeoutMs() - (Date.now() - began) - 5000);
    const started = Date.now();
    const unfollow = hooks ? follow(dir, p, started) : () => {};
    const ended = await execute(dir, left, hooks?.cancelled).finally(unfollow);
    // The model writes its output whole at the end, so a run stopped partway has none to give.
    if (ended.stopped) throw fail(`the run was stopped by the user after ${Math.round((Date.now() - started) / 1000)} s of the model, before its end, and gave nothing: the model writes its output when the run is done`);
    if (ended.signal && left && Date.now() - started >= left) throw fail(`the model was stopped after ${Math.round(left / 1000)} s without finishing (${p.steps} steps). Shorten the period, or lengthen the model step.`);
    if (ended.signal) throw new Error(`model.noahmp: the model ended on a fault of its own (${ended.signal}) and gave no result. It said: ${(await lastWords(dir)) || "nothing"}`);
    const output = await readOutput(dir, p);
    if (!output) throw fail(`the model stopped before the end of the run. It said: ${(await lastWords(dir)) || "nothing"}`);
    return {
      descriptor: null,
      summary: {
        ...output,
        run: { start: iso(p.start), report: iso(p.report), end: iso(p.end), steps: p.steps, timeStep: p.timeStep, outputStep: p.outputStep, spinupLoops: p.loops, forcingFiles: files, seconds: (Date.now() - began) / 1000 },
        model: await version(),
        ...(p.warnings.length ? { warnings: p.warnings } : {}),
        ...(adjusted.length ? { adjusted } : {}),
      },
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
