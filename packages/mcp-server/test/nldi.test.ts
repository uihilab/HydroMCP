// Offline: the NLDI adapter builds NLDI v3 URLs (not HydroLang's older ones), fails with
// a clear message before any request when a required value is missing, and turns the
// bad requests NLDI answers with HTTP 200 into errors.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { retrieveNldi, supportedDatatypes } from "../src/retrievers/nldi.ts";

const BASE = "https://api.water.usgs.gov/nldi";
const realFetch = globalThis.fetch;
let requested: string[] = [];

const SOURCES = [{ source: "comid" }, { source: "nwissite" }, { source: "WQP" }];
const ONE = { type: "FeatureCollection", features: [{ type: "Feature", properties: { comid: 11916315 }, geometry: null }] };
const EMPTY = { type: "FeatureCollection", features: [] };

/** Answer by URL: the source list, 404 for ids in `missing`, `body` for everything else. */
function stubFetch(body: unknown = ONE, opts: { status?: number; missing?: string[] } = {}) {
  requested = [];
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    requested.push(u);
    const reply = (status: number, b: unknown) =>
      new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (u === `${BASE}/linked-data`) return reply(200, SOURCES);
    const id = u.slice(BASE.length).split("?")[0].split("/")[3];
    if (opts.missing?.includes(id) && u.split("?")[0].split("/").length === 7) {
      return reply(404, { status: 404, detail: `Feature ${id} not found in source nwissite.` });
    }
    return reply(opts.status ?? 200, body);
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

const gauge = { featureSource: "nwissite", featureId: "USGS-05454500" };

test("each datatype requests its NLDI v3 path", async () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["linkedData", {}, "/linked-data"],
    ["features", { featureSource: "nwissite" }, "/linked-data/nwissite?limit=100"],
    ["features", { featureSource: "huc12pp", limit: 5, offset: 10 }, "/linked-data/huc12pp?limit=5&offset=10"],
    ["getComid", { comid: "11916315" }, "/linked-data/comid/11916315"],
    ["getFeatureByCoordinates", { coords: "POINT(-91.541 41.657)" }, "/linked-data/comid/position?coords=POINT%28-91.541+41.657%29"],
    ["getHydrologicLocation", { coords: "POINT(-91.541 41.657)" }, "/linked-data/hydrolocation?coords=POINT%28-91.541+41.657%29"],
    ["getBasin", gauge, "/linked-data/nwissite/USGS-05454500/basin"],
    ["getBasin", { ...gauge, simplified: false }, "/linked-data/nwissite/USGS-05454500/basin?simplified=false"],
    ["getNavigationTypes", gauge, "/linked-data/nwissite/USGS-05454500/navigation"],
    // distance is a query parameter in v3; HydroLang put it in the path, which 404s.
    ["getNavigationFeatures", { ...gauge, navigationMode: "ut", dataSource: "nwissite", distance: 100 },
      "/linked-data/nwissite/USGS-05454500/navigation/UT/nwissite?distance=100"],
    ["getFlowlines", { comid: "11916315", navigationMode: "UM", distance: 50 },
      "/linked-data/comid/11916315/navigation/UM/flowlines?distance=50"],
    ["getFlowlines", { comid: "11916315", navigationMode: "DM" }, "/linked-data/comid/11916315/navigation/DM/flowlines"],
  ];
  for (const [datatype, params, path] of cases) {
    stubFetch();
    await retrieveNldi(datatype, params);
    assert.ok(requested.includes(BASE + path), `${datatype}: ${requested.join(" | ")}`);
  }
});

test("GeoJSON comes back as raw, for the retrieve tool to store as a vector", async () => {
  stubFetch(ONE);
  const res = await retrieveNldi("getComid", { comid: "11916315" });
  assert.deepEqual(res.points, []);
  assert.deepEqual(res.raw, ONE);
});

test("a missing path value fails before any request, instead of sending 'undefined'", async () => {
  stubFetch();
  await assert.rejects(retrieveNldi("getBasin", { featureSource: "nwissite" }), /requires params\.featureId/);
  await assert.rejects(retrieveNldi("getComid", {}), /must be an NHDPlus COMID/);
  assert.deepEqual(requested, []);
});

test("navigation mode, coords and COMIDs are checked before any request", async () => {
  stubFetch();
  await assert.rejects(retrieveNldi("getFlowlines", { comid: "1", navigationMode: "XX" }), /UM, UT, DM, DD/);
  await assert.rejects(retrieveNldi("getFeatureByCoordinates", { coords: "41.657,-91.541" }), /POINT\(longitude latitude\)/);
  // 99999999999 makes NLDI answer "Database is temporarily unavailable" (503).
  await assert.rejects(retrieveNldi("getComid", { comid: "99999999999" }), /whole number from 1 to 2147483647/);
  await assert.rejects(retrieveNldi("getBasin", { featureSource: "comid", featureId: "abc" }), /params\.featureId must be an NHDPlus COMID/);
  assert.deepEqual(requested, []);
});

test("an unknown navigation dataSource is an error, not an empty result; case is forgiven", async () => {
  stubFetch();
  await assert.rejects(
    retrieveNldi("getNavigationFeatures", { ...gauge, navigationMode: "UM", dataSource: "nwissites" }),
    /unknown dataSource "nwissites"\. Use flowlines or one of: comid, nwissite, WQP/
  );
  stubFetch();
  await retrieveNldi("getNavigationFeatures", { ...gauge, navigationMode: "UM", dataSource: "wqp" });
  assert.ok(requested.some((u) => u.includes("/navigation/UM/WQP")), "sent as NLDI's canonical name");
  stubFetch();
  await retrieveNldi("getNavigationFeatures", { ...gauge, navigationMode: "UM", dataSource: "Flowlines" });
  assert.ok(requested.some((u) => u.includes("/navigation/UM/flowlines")), "Flowlines normalised to flowlines");
});

test("an empty walk from a feature that does not exist is an error", async () => {
  stubFetch(EMPTY, { missing: ["USGS-00000000"] });
  await assert.rejects(
    retrieveNldi("getNavigationFeatures", { featureSource: "nwissite", featureId: "USGS-00000000", navigationMode: "UM", dataSource: "nwissite" }),
    /HTTP 404: Feature USGS-00000000 not found/
  );
  stubFetch(EMPTY);
  const res = await retrieveNldi("getNavigationFeatures", { ...gauge, navigationMode: "UM", dataSource: "nwissite" });
  assert.deepEqual(res.raw, EMPTY, "an existing feature with nothing along the path is a real empty result");
});

test("getNavigationTypes checks the feature exists first", async () => {
  stubFetch({ upstreamMain: "x" }, { missing: ["NOTAGAUGE"] });
  await assert.rejects(retrieveNldi("getNavigationTypes", { featureSource: "nwissite", featureId: "NOTAGAUGE" }), /HTTP 404/);
});

test("NLDI's problem+json detail is what the error reports", async () => {
  stubFetch({ type: "about:blank", title: "Not Found", status: 404, detail: "COMID 1 not found." }, { status: 404 });
  await assert.rejects(retrieveNldi("getComid", { comid: "1" }), /HTTP 404: COMID 1 not found\./);
});

test("endpoints removed in NLDI v3 are not supported", async () => {
  assert.ok(!supportedDatatypes().includes("lookups"));
  assert.ok(!supportedDatatypes().includes("characteristics"));
  await assert.rejects(retrieveNldi("lookups", {}), /not 'lookups'/);
});
