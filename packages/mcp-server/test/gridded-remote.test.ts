// AORC, NLDAS-3 and NWM-retrospective adapters (retrievers/gridded/{aorc,nldas,nwm-zarr}.ts)
// and their host helpers (gridded/remote-zarr.ts): param parsing, store selection, result
// shaping and the refusals that happen before any request. No network, no container — the
// reads themselves are covered by the container's remote tests (containers/geo-transform
// test/remote*.test.mjs) and the live sweep.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bboxOf, binOf, locationsOf, rangeOf, rowsOf, seriesOf, tableOf, timeOf, toCsv, type PointResult,
} from "../src/gridded/remote-zarr.ts";
import { aorcStores, aorcVariables, retrieveAorc, AORC_VARS } from "../src/retrievers/gridded/aorc.ts";
import { NLDAS_PRODUCTS, nldasVariables, retrieveNldas } from "../src/retrievers/gridded/nldas.ts";
import { NWM_DATASETS, NWM_GEOGRID_URL, NWM_SETUP_URL, NWM_STATIC_FIELDS, retrieveNwmGridded } from "../src/retrievers/gridded/nwm-zarr.ts";

test("params: bbox, locations, times and time steps parse from HydroLang's loose shapes", () => {
  assert.deepEqual(bboxOf([-75, 40, -74.5, 40.5]), [-75, 40, -74.5, 40.5]);
  assert.deepEqual(bboxOf("-75, 40, -74.5, 40.5"), [-75, 40, -74.5, 40.5]);
  assert.throws(() => bboxOf([-74.5, 40, -75, 40.5]), /west <= east/);
  assert.throws(() => bboxOf([-200, 40, -74, 41]), /not in degrees/);
  assert.throws(() => bboxOf([1, 2, 3]), /west, south, east, north/);

  assert.deepEqual(locationsOf("40.7128,-74.006;34.0522,-118.2437"), [{ lat: 40.7128, lon: -74.006 }, { lat: 34.0522, lon: -118.2437 }]);
  assert.deepEqual(locationsOf([[40, -74]]), [{ lat: 40, lon: -74 }]);
  assert.deepEqual(locationsOf([40, -74]), [{ lat: 40, lon: -74 }]);
  assert.deepEqual(locationsOf([{ latitude: 1, longitude: 2 }]), [{ lat: 1, lon: 2 }]);
  assert.throws(() => locationsOf("40.7,-74;999,1"), /not a latitude,longitude pair/);

  assert.equal(timeOf("2020-01-01", "d"), Date.UTC(2020, 0, 1));
  assert.equal(timeOf("2020-01-01T05:00:00", "d"), Date.UTC(2020, 0, 1, 5));
  assert.equal(timeOf("20200102", "d"), Date.UTC(2020, 0, 2));
  assert.deepEqual(rangeOf({ startDate: "2020-01-01" }), [Date.UTC(2020, 0, 1), Date.UTC(2020, 0, 1)]);
  // A date with no time as the end: the whole of that day.
  assert.deepEqual(rangeOf({ startDate: "2020-01-01", endDate: "2020-01-02" }), [Date.UTC(2020, 0, 1), Date.UTC(2020, 0, 2, 23, 59, 59)]);
  assert.deepEqual(rangeOf({ startDate: "2020-01-01", endDate: "20200102" }), [Date.UTC(2020, 0, 1), Date.UTC(2020, 0, 2, 23, 59, 59)]);
  assert.deepEqual(rangeOf({ startDate: "2020-01-01", endDate: "2020-01-02T05:00:00Z" }), [Date.UTC(2020, 0, 1), Date.UTC(2020, 0, 2, 5)]);
  assert.throws(() => rangeOf({ startDate: "2020-01-02", endDate: "2020-01-01" }), /before/);

  assert.equal(binOf("3H"), "PT3H");
  assert.equal(binOf("1D"), "P1D");
  assert.equal(binOf(undefined), undefined);
  assert.throws(() => binOf("2W"), /timeStep/);
});

const RES: PointResult = {
  variables: [{ name: "APCP_surface", units: "kg/m^2", long_name: "Total Precipitation" }],
  times: ["2020-01-01T00:00:00Z", "2020-01-01T01:00:00Z"],
  step: "PT1H",
  points: [
    { requested: { lat: 40.71, lon: -74 }, lat: 40.716, lon: -74.002, values: { APCP_surface: [0, null] } },
    { requested: { lat: 34.05, lon: -118.24 }, lat: 34.049, lon: -118.242, values: { APCP_surface: [1.5, 2] } },
  ],
  chunks: 2,
  remote: { requests: 3, bytes: 1000, cacheHits: 0, files: 0 },
};

test("results: one point is a described timeseries, several are table rows or CSV", () => {
  const s = seriesOf({ ...RES, points: [RES.points[0]] }, "APCP_surface", AORC_VARS.APCP_surface, { siteName: "cell", step: "PT1H" });
  assert.deepEqual(s.points, [["2020-01-01T00:00:00Z", 0], ["2020-01-01T01:00:00Z", null]]);
  assert.equal(s.units, "mm");
  assert.equal(s.standard_name, "precipitation");
  assert.deepEqual(s.geometry, { type: "Point", coordinates: [-74.002, 40.716] });
  assert.deepEqual(s.temporal, { start: "2020-01-01T00:00:00Z", end: "2020-01-01T01:00:00Z", step: "PT1H" });
  assert.deepEqual(s.nodata, { sentinel: null, count: 1 });

  const rows = rowsOf(RES, ["APCP_surface"]);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[3], { location: 2, latitude: 34.049, longitude: -118.242, time: "2020-01-01T01:00:00Z", APCP_surface: 2 });
  assert.equal(toCsv(rows).split("\n")[0], "location,latitude,longitude,time,APCP_surface");
  const csv = tableOf(rows, "csv", "n").raw as { __binary__: boolean; contentType: string; bytes: Buffer };
  assert.equal(csv.contentType, "text/csv");
  assert.match(csv.bytes.toString(), /^location,/);
  assert.equal(tableOf(rows, "json", "n").raw, rows);
  assert.throws(() => tableOf([], "json", "n"), /no data/);
});

test("aorc: one store per year of the range; 'all' expands; unknown variables are named", () => {
  assert.deepEqual(aorcStores([Date.UTC(2019, 11, 31), Date.UTC(2020, 0, 1)]), {
    stores: [{ url: "https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com/2019.zarr" }, { url: "https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com/2020.zarr" }],
  });
  assert.equal(aorcVariables("all").length, 8);
  assert.deepEqual(aorcVariables("APCP_surface,TMP_2maboveground"), ["APCP_surface", "TMP_2maboveground"]);
  assert.throws(() => aorcVariables("precip"), /no variable precip/);
});

test("nldas: file URLs match NASA's layout; daily extremes only in the daily product", () => {
  const t = Date.UTC(2015, 0, 31);
  assert.equal(NLDAS_PRODUCTS["nldas-3-hourly"].fileUrl(t), "https://nasa-waterinsight.s3.amazonaws.com/NLDAS3/forcing/hourly/201501/NLDAS_FOR0010_H.A20150131.030.beta.nc");
  assert.equal(NLDAS_PRODUCTS["nldas-3-daily"].fileUrl(t), "https://nasa-waterinsight.s3.amazonaws.com/NLDAS3/forcing/daily/201501/NLDAS_FOR0010_D.A20150131.030.beta.nc");
  assert.equal(NLDAS_PRODUCTS["nldas-3-monthly"].fileUrl(t), "https://nasa-waterinsight.s3.amazonaws.com/NLDAS3/forcing/monthly/2015/NLDAS_FOR0010_M.A201501.030.beta.nc");
  assert.deepEqual(nldasVariables("Tair_max", "nldas-3-daily"), ["Tair_max"]);
  assert.throws(() => nldasVariables("Tair_max", "nldas-3-hourly"), /only in nldas-3-daily/);
  assert.throws(() => nldasVariables("Tmax", "nldas-3-daily"), /no variable Tmax/);
});

test("nwm: HydroLang's retired bucket names map to the stores that exist", () => {
  assert.equal(NWM_DATASETS["nwm-retrospective-2-0-pds"].stores[0].spec.url, "https://noaa-nwm-retro-v2-zarr-pds.s3.amazonaws.com");
  assert.match(NWM_DATASETS["nwm-retrospective-1-2-pds"].stores[0].spec.url, /^https:\/\/nwm-archive\.s3\.amazonaws\.com\/\{YYYY\}/);
  assert.equal(NWM_DATASETS["nwm-retrospective-1-2-pds"].coordsFrom?.url, "https://noaa-nwm-retro-v2-zarr-pds.s3.amazonaws.com");
  assert.equal(NWM_DATASETS["nwm-retrospective-3-0-pds"].last, Date.UTC(2023, 1, 1, 0));
});

test("requests outside coverage or over the caps are refused before any read", async () => {
  // A closed port: reaching the container would fail differently.
  process.env.GEO_CONTAINER_URL = "http://127.0.0.1:9";
  await assert.rejects(retrieveAorc("point-data", { dataset: "aorc-v1.1", variables: "APCP_surface", latitude: 40, longitude: -74, startDate: "1970-01-01", endDate: "1970-01-02" }), /covers 1979-02-01T00:00:00Z to 2025-12-31T23:00:00Z/);
  await assert.rejects(retrieveAorc("grid-data", { dataset: "aorc-v1.1", variables: "all", bbox: [-75, 40, -74.5, 40.5], startDate: "2020-01-01T00:00:00Z", endDate: "2020-01-01T10:00:00Z" }), /over 48/);
  await assert.rejects(retrieveAorc("bulk-extraction", { dataset: "aorc-v1.1", variables: "APCP_surface", bbox: [-77, 40, -74, 42], startDate: "2020-01-01", endDate: "2020-01-02" }), /capped at 4 square degrees per call \(asked 6\.00\)/);
  await assert.rejects(retrieveNldas("point-data", { dataset: "nldas-3-daily", variables: "Rainf", latitude: 40, longitude: -74, startDate: "1990-06-01", endDate: "1990-06-01" }), /NLDAS-3 daily covers 2001/);
  await assert.rejects(retrieveNwmGridded("point-data", { dataset: "nwm-retrospective-3-0-pds", variables: "streamflow", comid: 4512772, startDate: "2024-06-01", endDate: "2024-06-02" }), /covers 1979-02-01T01:00:00Z to 2023-02-01T00:00:00Z/);
  await assert.rejects(retrieveNwmGridded("point-data", { dataset: "nwm-retrospective-9-pds", variables: "streamflow", comid: 1, startDate: "2020-01-01" }), /dataset must be one of/);
  // In coverage: it gets as far as the container, and says it's unavailable.
  await assert.rejects(retrieveAorc("point-data", { dataset: "aorc-v1.1", variables: "APCP_surface", latitude: 40, longitude: -74, startDate: "2020-01-01", endDate: "2020-01-01" }), /needs the transform container/);
  delete process.env.GEO_CONTAINER_URL;
});

test("nwm static-fields: the geogrid's fields, a month for the monthly ones, a point or a box", async () => {
  // A closed port: reaching the container would fail differently.
  process.env.GEO_CONTAINER_URL = "http://127.0.0.1:9";
  const at = { latitude: 41.66, longitude: -91.54 };
  const ask = (params: Record<string, unknown>) => retrieveNwmGridded("static-fields", params);
  assert.equal(NWM_GEOGRID_URL, "https://www.nco.ncep.noaa.gov/pmb/codes/nwprod/nwm.v3.1.6/parm/domain/geo_em_CONUS.nc");
  assert.deepEqual(Object.entries(NWM_STATIC_FIELDS).filter(([, f]) => f.monthly).map(([k]) => k), ["GREENFRAC", "LAI12M", "ALBEDO12M"]);
  await assert.rejects(ask(at), /variables is required: one or more of LU_INDEX, SCT_DOM/);
  // A field on a staggered grid or split by category is not offered; the reply lists what is.
  await assert.rejects(ask({ ...at, variables: "LANDUSEF,HGT_M" }), /no variable 'LANDUSEF'\. It has: LU_INDEX \(land-use category \(USGS, 24 categories\)\), .*HGT_M \(elevation\)/);
  await assert.rejects(ask({ ...at, variables: "GREENFRAC,LAI12M" }), /GREENFRAC, LAI12M are monthly fields: give month, 1 \(January\) to 12/);
  await assert.rejects(ask({ ...at, variables: "GREENFRAC", month: 13 }), /month must be a whole number from 1 \(January\) to 12 \(got 13\)/);
  await assert.rejects(ask({ ...at, variables: "GREENFRAC", month: "July" }), /month must be a number/);
  await assert.rejects(ask({ variables: "HGT_M" }), /give latitude and longitude \(the cell there\), or bbox/);
  await assert.rejects(ask({ ...at, variables: "HGT_M", bbox: [-92, 41, -91, 42] }), /not both/);
  await assert.rejects(ask({ variables: "HGT_M", latitude: 141.66, longitude: -91.54 }), /not a latitude and longitude/);
  await assert.rejects(ask({ variables: "HGT_M", bbox: [-95, 40, -91, 43] }), /capped at 9 square degrees per call \(asked 12\.00\)/);
  await assert.rejects(ask({ variables: Object.keys(NWM_STATIC_FIELDS).slice(0, 9), bbox: [-92, 41, -91, 42] }), /at most 8 variables per call \(asked 9\)/);
  // A good request gets as far as the container, and says it's unavailable.
  await assert.rejects(ask({ ...at, variables: "LU_INDEX,SCT_DOM,HGT_M" }), /needs the transform container/);
  await assert.rejects(ask({ variables: ["GREENFRAC"], month: "7", bbox: "-91.8, 41.5, -91.4, 41.8" }), /needs the transform container/);
  // TMN and SHDMAX come from the model's setup file on the same grid: with the geogrid's at a
  // point, and in a call of their own over a box.
  assert.equal(NWM_SETUP_URL, "https://www.nco.ncep.noaa.gov/pmb/codes/nwprod/nwm.v3.1.6/parm/domain/wrfinput_CONUS.nc");
  assert.deepEqual(Object.entries(NWM_STATIC_FIELDS).filter(([, f]) => f.setup).map(([k]) => k), ["TMN", "SHDMAX"]);
  await assert.rejects(ask({ ...at, variables: "TMN,SHDMAX,HGT_M" }), /needs the transform container/);
  await assert.rejects(ask({ variables: "TMN,HGT_M", bbox: [-92, 41, -91, 42] }), /TMN comes from the model's setup file and HGT_M from its geogrid: over a bbox, ask for each file's fields in a call of their own/);
  await assert.rejects(ask({ variables: "TMN,SHDMAX", bbox: [-92, 41, -91, 42] }), /needs the transform container/);
  delete process.env.GEO_CONTAINER_URL;
});
