// HRRR and ECMWF gridded adapters (retrievers/gridded/{hrrr,ecmwf}.ts): message selection,
// request building, and the CDS job flow against a mocked fetch. No network, no container.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { parseNoaaIdx, parseEcmwfIndex } from "../src/gridded/grib-index.ts";
import { selectMessages, validOffsetMs, parseCycle, parseVariable, fileUrl } from "../src/retrievers/gridded/hrrr.ts";
import {
  CDS_TIMING,
  cdsInputs,
  constraintProblems,
  dataVariable,
  jobKey,
  openDataUrl,
  parseCdsCsv,
  pickField,
  retrieveEcmwfCds,
  unzip,
} from "../src/retrievers/gridded/ecmwf.ts";

// ------------------------------------------------------------------ HRRR

const idx = parseNoaaIdx(
  [
    "71:100:d=2024060112:TMP:2 m above ground:18 hour fcst:",
    "72:200:d=2024060112:TMP:850 mb:18 hour fcst:",
    "73:300:d=2024060112:TMP:surface:18 hour fcst:",
    "84:400:d=2024060112:APCP:surface:0-18 hour acc fcst:",
    "90:500:d=2024060112:APCP:surface:17-18 hour acc fcst:",
    "91:600:d=2024060112:WEASD:surface:18 hour fcst:",
    "92:700:d=2024060112:WEASD:surface:17-18 hour acc fcst:",
    "93:800:d=2024060112:VIS:surface:18 hour fcst:",
  ].join("\n")
);

test("hrrr: HydroLang names get the level they meant; accumulations take the hourly window", () => {
  assert.equal(selectMessages(idx, parseVariable("TMP"), "sfc")[0].offset, 100);
  assert.equal(selectMessages(idx, parseVariable("tmp:850 mb"), "sfc")[0].offset, 200);
  assert.equal(selectMessages(idx, parseVariable("APCP"), "sfc")[0].fields.forecast, "17-18 hour acc fcst");
  assert.equal(selectMessages(idx, parseVariable("WEASD"), "sfc")[0].fields.forecast, "18 hour fcst");
  assert.throws(() => selectMessages(idx, parseVariable("TMP:500 mb"), "sfc"), /TMP:<level>.*2 m above ground \| 850 mb \| surface/);
  assert.throws(() => selectMessages(idx, parseVariable("WDIR"), "sfc"), /no variable 'WDIR'.*APCP, TMP, VIS, WEASD/);
});

test("hrrr: a wrfsubh file gives one message per 15-minute slice", () => {
  const subh = parseNoaaIdx(
    [15, 30, 45, 60]
      .flatMap((m, i) => [`${i * 3 + 1}:${i * 300}:d=2024060112:TMP:2 m above ground:${m} min fcst:`, `${i * 3 + 2}:${i * 300 + 100}:d=2024060112:APCP:surface:${m - 15}-${m} min acc fcst:`])
      .join("\n")
  );
  assert.deepEqual(
    selectMessages(subh, parseVariable("TMP"), "subh").map((m) => validOffsetMs(m.fields.forecast)! / 60_000),
    [15, 30, 45, 60]
  );
  assert.equal(selectMessages(subh, parseVariable("APCP"), "subh").length, 4);
});

test("hrrr: valid times, cycles and file names", () => {
  assert.equal(validOffsetMs("anl"), 0);
  assert.equal(validOffsetMs("0-0 day acc fcst"), 0);
  assert.equal(validOffsetMs("17-18 hour acc fcst"), 18 * 3_600_000);
  assert.equal(validOffsetMs("75 min fcst"), 75 * 60_000);
  assert.throws(() => parseCycle("startDate", "2013-06-01T12:00:00Z"), /before the HRRR archive/);
  const c = parseCycle("startDate", "2024-06-01T12:34:00Z");
  assert.equal(new Date(c).toISOString(), "2024-06-01T12:00:00.000Z");
  assert.equal(fileUrl(c, "subh", 1), "https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.20240601/conus/hrrr.t12z.wrfsubhf01.grib2");
});

// ------------------------------------------------------------------ ECMWF open data

test("ecmwf open data: URL, field choice, ensemble member", () => {
  assert.equal(
    openDataUrl({ date: "2026-09-24", time: "0", step: "24", stream: "oper", type: "fc" }),
    "https://data.ecmwf.int/forecasts/20260924/00z/ifs/0p25/oper/20260924000000-24h-oper-fc.grib2"
  );
  const line = (o: Record<string, string>, off: number) => JSON.stringify({ ...o, _offset: off, _length: 10 });
  const msgs = parseEcmwfIndex(
    [
      line({ param: "2t", levtype: "sfc" }, 0),
      line({ param: "t", levtype: "pl", levelist: "850" }, 10),
      line({ param: "t", levtype: "pl", levelist: "500" }, 20),
    ].join("\n")
  );
  assert.equal(pickField(msgs, "t", "850").msg.offset, 10);
  assert.throws(() => pickField(msgs, "t"), /several pressure levels; add levelist, one of 500, 850/);
  assert.throws(() => pickField(msgs, "2t", "850"), /single-level field/);
  assert.throws(() => pickField(msgs, ""), /needs param.*2t, t/);
  const ens = parseEcmwfIndex([line({ param: "2t", type: "pf", number: "12" }, 0), line({ param: "2t", type: "pf", number: "1" }, 10)].join("\n"));
  assert.match(pickField(ens, "2t").note!, /member 1 of 2/);
});

test("cds constraints: the actionable problem is named with the values that exist", () => {
  // CDS's answer for CMIP6 ec_earth3 + historical + tas (live 2026-09-28): no historical run.
  const ecEarth = {
    temporal_resolution: [],
    experiment: ["ssp1_1_9", "ssp4_3_4", "ssp5_3_4os"],
    variable: [],
    model: ["ec_earth3", "miroc6"],
    year: [],
    month: [],
    area: [],
  };
  const inputs = { temporal_resolution: "monthly", experiment: "historical", variable: "near_surface_air_temperature", model: "ec_earth3", year: "2000", month: "01", area: [41, -5, 40, -4] };
  assert.deepEqual(constraintProblems(inputs, ecEarth), ["experiment 'historical' isn't available with the other selections; available: ssp1_1_9, ssp4_3_4, ssp5_3_4os"]);
  // A level on a surface variable: CDS offers no level at all.
  const tas = { temporal_resolution: ["monthly"], experiment: ["historical"], variable: ["near_surface_air_temperature"], level: [], model: ["mpi_esm1_2_hr"], year: ["2000"], month: ["01"], area: [] };
  assert.deepEqual(constraintProblems({ ...inputs, model: "mpi_esm1_2_hr", level: "850" }, tas), ["level isn't offered with the other selections; leave it out"]);
  // Same value, different spelling; area and date are never judged.
  assert.deepEqual(constraintProblems({ ...inputs, model: "mpi_esm1_2_hr", month: "1" }, tas), []);
  assert.deepEqual(constraintProblems({ date: "2024-01-01/2024-01-03", variable: ["2m_temperature"] }, { date: ["1940-01-01/2026-09-23"], variable: ["2m_temperature"] }), []);
  // Nothing offered for anything: the whole combination is missing.
  assert.match(constraintProblems({ variable: "x", year: "1800" }, { variable: [], year: [] })[0], /^no data for variable=x, year=1800/);
});

test("cds files: the data variable, not coordinates or cell bounds", () => {
  // A CMIP6 file lists its bounds first and names the variable by its short name.
  assert.equal(dataVariable(["time_bnds", "lat_bnds", "lon_bnds", "mrro", "time", "lat", "lon"], "total_runoff"), "mrro");
  assert.equal(dataVariable(["valid_time", "tp"], "total_precipitation"), "tp");
  assert.equal(dataVariable(["t2m", "d2m"], "d2m"), "d2m");
  assert.equal(dataVariable([], "x"), undefined);
});

// ------------------------------------------------------------------ CDS

test("cds inputs: area and location decoded; a window refuses several values", () => {
  const i = cdsInputs("era5", { variable: "2m_temperature", year: "2024", time: "12:00", area: "[41,-5,40,-4]" });
  assert.deepEqual(i.area, [41, -5, 40, -4]);
  assert.throws(() => cdsInputs("era5", { variable: ["2m_temperature", "runoff"], year: "2024" }), /one window.*variable has several values/);
  const p = cdsInputs("point-data", { variable: "2m_temperature", location: '{"longitude":-4.5,"latitude":40.5}', date: "2024-01-01/2024-01-03" });
  assert.deepEqual(p.location, { longitude: -4.5, latitude: 40.5 });
  assert.equal(p.date, "2024-01-01/2024-01-03");
  assert.equal(jobKey("d", { a: 1, b: [1, 2] }), jobKey("d", { b: [1, 2], a: 1 }));
});

test("cds CSV → series; zip entries (stored and deflated)", () => {
  const csv = parseCdsCsv("valid_time,t2m,latitude,longitude\n2024-01-01 00:00:00,275.5,40.5,-4.5\n2024-01-01 01:00:00,,40.5,-4.5\n");
  assert.equal(csv.variable, "t2m");
  assert.deepEqual(csv.points, [["2024-01-01T00:00:00Z", 275.5], ["2024-01-01T01:00:00Z", null]]);
  const entries = unzip(makeZip([{ name: "a.json", data: Buffer.from("{}"), deflate: false }, { name: "data.nc", data: Buffer.from("CDF\x01".repeat(50)), deflate: true }]));
  assert.deepEqual(entries.map((e) => e.name), ["a.json", "data.nc"]);
  assert.equal(entries[1].data.toString(), "CDF\x01".repeat(50));
});

let blobRoot: string;
const realFetch = globalThis.fetch;
const oldRoot = process.env.HYDRO_BLOB_ROOT;
before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "cds-test-"));
  process.env.HYDRO_BLOB_ROOT = blobRoot;
});
after(async () => {
  globalThis.fetch = realFetch;
  if (oldRoot === undefined) delete process.env.HYDRO_BLOB_ROOT;
  else process.env.HYDRO_BLOB_ROOT = oldRoot;
  await rm(blobRoot, { recursive: true, force: true });
});

interface Call {
  method: string;
  url: string;
  token?: string;
}

/** A fake CDS: job statuses come from `statuses` in turn (the last one repeats). */
function fakeCds(statuses: string[], opts: { submitStatus?: number; submitBody?: unknown; constraints?: unknown; failure?: unknown } = {}) {
  const calls: Call[] = [];
  let polls = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const token = (init?.headers as Record<string, string> | undefined)?.["PRIVATE-TOKEN"];
    calls.push({ method, url, token });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (method === "POST" && url.endsWith("/constraints")) {
      return opts.constraints ? json(opts.constraints) : new Response("no constraints", { status: 404 });
    }
    if (method === "POST" && url.endsWith("/execution")) {
      return json(opts.submitBody ?? { jobID: "job-1", status: "accepted" }, opts.submitStatus ?? 201);
    }
    if (url.endsWith("/jobs/job-1")) return json({ jobID: "job-1", status: statuses[Math.min(polls++, statuses.length - 1)] });
    if (url.endsWith("/jobs/job-1/results")) {
      if (opts.failure) return json(opts.failure, 400);
      return json({ asset: { value: { href: "https://object-store.example.int/cache/x.csv", type: "text/csv", "file:size": 90 } } });
    }
    if (url.startsWith("https://object-store.example.int/")) {
      return new Response("valid_time,t2m,latitude,longitude\n2024-01-01 00:00:00,275.5,40.5,-4.5\n2024-01-01 01:00:00,275.0,40.5,-4.5\n");
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return calls;
}

const AUTH = { keyName: "PRIVATE-TOKEN", key: "secret-token-123" };
const POINT = { variable: "2m_temperature", location: '{"longitude":-4.5,"latitude":40.5}', date: "2024-01-01/2024-01-01" };

test("cds job flow: submit, poll, download without the token; a repeat is served from the cache", async () => {
  Object.assign(CDS_TIMING, { pollMs: 1, maxWaitMs: 5_000 });
  const calls = fakeCds(["accepted", "running", "successful"]);
  const r = await retrieveEcmwfCds("point-data", POINT, AUTH);
  assert.deepEqual(r.points, [["2024-01-01T00:00:00Z", 275.5], ["2024-01-01T01:00:00Z", 275.0]]);
  assert.equal(r.units, "K");
  assert.equal(calls.filter((c) => c.url.endsWith("/execution")).length, 1);
  for (const c of calls) {
    const host = new URL(c.url).hostname;
    assert.equal(!!c.token, host === "cds.climate.copernicus.eu", `token sent to ${host}? ${!!c.token}`);
  }
  const again = fakeCds(["successful"]);
  const r2 = await retrieveEcmwfCds("point-data", POINT, AUTH);
  assert.equal(r2.points.length, 2);
  assert.equal(again.length, 0, "a finished request is answered from the cached result");
});

test("cds job flow: a job still queued fails with its id, and the repeat resumes it instead of resubmitting", async () => {
  Object.assign(CDS_TIMING, { pollMs: 1, maxWaitMs: 20 });
  const params = { ...POINT, date: "2024-02-01/2024-02-01" };
  const first = fakeCds(["accepted"]);
  await assert.rejects(retrieveEcmwfCds("point-data", params, AUTH), /job job-1 is still accepted .*not resubmitted/);
  assert.equal(first.filter((c) => c.url.endsWith("/execution")).length, 1);
  Object.assign(CDS_TIMING, { maxWaitMs: 5_000 });
  const second = fakeCds(["running", "successful"]);
  const r = await retrieveEcmwfCds("point-data", params, AUTH);
  assert.equal(r.points.length, 2);
  assert.equal(second.filter((c) => c.url.endsWith("/execution")).length, 0, "the queued job is picked up, not resubmitted");
});

test("cds: license not accepted surfaces the vendor message and what to do", async () => {
  fakeCds([], { submitStatus: 403, submitBody: { title: "required licences not accepted", detail: "Not all the required licences have been accepted." } });
  await assert.rejects(
    retrieveEcmwfCds("point-data", { ...POINT, date: "2024-03-01/2024-03-01" }, AUTH),
    (e: Error) => /HTTP 403: required licences not accepted/.test(e.message) && /Accept the license of 'reanalysis-era5-single-levels-timeseries'/.test(e.message) && !e.message.includes(AUTH.key)
  );
  await assert.rejects(retrieveEcmwfCds("point-data", POINT, undefined), /HYDRO_KEY_ECMWF/);
});

test("cds: a combination the constraints rule out is refused before a job is submitted", async () => {
  const calls = fakeCds([], { constraints: { variable: ["2m_temperature"], date: ["1940-01-01/2026-09-23"] } });
  await assert.rejects(
    retrieveEcmwfCds("point-data", { ...POINT, variable: "sea_ice_cover", date: "2024-04-01/2024-04-01" }, AUTH),
    /has no data for this request: variable 'sea_ice_cover' isn't available.*available: 2m_temperature/
  );
  assert.equal(calls.filter((c) => c.url.endsWith("/execution")).length, 0);
});

test("cds: a failed job gives CDS's reason from its traceback", async () => {
  Object.assign(CDS_TIMING, { pollMs: 1, maxWaitMs: 5_000 });
  fakeCds(["running", "failed"], {
    failure: { title: "The job has failed", traceback: "Traceback (most recent call last):\n  ...\nThe job failed with: RoocsValueError" },
  });
  await assert.rejects(
    retrieveEcmwfCds("point-data", { ...POINT, date: "2024-05-01/2024-05-01" }, AUTH),
    /job job-1 failed: The job has failed: The job failed with: RoocsValueError/
  );
});

test("cds: a point series is always fetched as CSV", async () => {
  Object.assign(CDS_TIMING, { pollMs: 1, maxWaitMs: 5_000 });
  fakeCds(["successful"]);
  const fake = globalThis.fetch;
  const bodies: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/execution")) bodies.push(String(init?.body));
    return fake(input, init);
  }) as typeof fetch;
  const r = await retrieveEcmwfCds("point-data", { ...POINT, date: "2024-06-01/2024-06-01", data_format: "netcdf" }, AUTH);
  assert.equal(r.points.length, 2);
  assert.equal(JSON.parse(bodies[0]).inputs.data_format, "csv");
});

/** A minimal zip writer for the unzip test. */
function makeZip(files: { name: string; data: Buffer; deflate: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const body = f.deflate ? deflateRawSync(f.data) : f.data;
    const name = Buffer.from(f.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(f.deflate ? 8 : 0, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(f.deflate ? 8 : 0, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(f.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
