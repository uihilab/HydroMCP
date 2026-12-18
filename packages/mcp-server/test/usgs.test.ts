// USGS adapter (retrievers/usgs.ts): NWIS-style params translated to the USGS Water Data
// OGC API, paging, and the values turned into a described series or a table. Against a
// stubbed fetch; no network.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { firstUrl, nwisRequest, nwisTime, retrieveUsgs } from "../src/retrievers/usgs.ts";
import { forgetAllowances } from "../src/lib/guard.ts";

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

test("nwis time: period, start/end, open end, latest; a date-only instant end covers the day", () => {
  assert.equal(nwisTime({ period: "P7D" }, false), "P7D");
  assert.equal(nwisTime({ startDT: "2024-06-01", endDT: "2024-06-07" }, false), "2024-06-01/2024-06-07");
  assert.equal(nwisTime({ startDT: "2024-06-01", endDT: "2024-06-01" }, true), "2024-06-01/2024-06-01T23:59:59Z");
  assert.equal(nwisTime({ startDT: "2024-06-01" }, false), "2024-06-01/..");
  assert.equal(nwisTime({}, false), undefined);
  assert.throws(() => nwisTime({ period: "P1D", startDT: "2024-06-01" }, false), /mutually exclusive/);
  assert.throws(() => nwisTime({ endDT: "2024-06-01" }, false), /needs startDT/);
  assert.throws(() => nwisTime({ startDT: "2024-06-07", endDT: "2024-06-01" }, false), /before startDT/);
});

test("nwis params become OGC params and CQL: sites, state, HUC prefix, county, bbox, minor filters", () => {
  const r = nwisRequest("daily-values", { site: "05454500,05455100", parameterCd: "00060", statCd: "00003", startDT: "2024-06-01", endDT: "2024-06-07" });
  assert.equal(r.collection, "daily");
  assert.deepEqual(r.query, { monitoring_location_id: "USGS-05454500,USGS-05455100", parameter_code: "00060", statistic_id: "00003", time: "2024-06-01/2024-06-07" });

  assert.deepEqual(nwisRequest("daily-values", { stateCd: "IA" }).filters, ["state_code IN ('19')"]);
  assert.throws(() => nwisRequest("daily-values", { stateCd: "zz" }), /not a US state/);
  assert.deepEqual(nwisRequest("daily-values", { huc: "07,10240001" }).filters, ["(hydrologic_unit_code LIKE '07%' OR hydrologic_unit_code LIKE '10240001%')"]);
  assert.deepEqual(nwisRequest("daily-values", { countyCd: "19103" }).filters, ["((state_code = '19' AND county_code = '103'))"]);
  assert.equal(nwisRequest("instant-values", { bBox: "-91.7, 41.6, -91.4, 41.8" }).query.bbox, "-91.7,41.6,-91.4,41.8");

  const minor = nwisRequest("instant-values", { site: "05454500", siteType: "ST,LK", agencyCd: "usgs", altMin: 500, drainAreaMax: 5000 });
  assert.deepEqual(minor.filters, ["site_type_code IN ('ST', 'LK')", "agency_code = 'USGS'", "altitude >= 500", "drainage_area <= 5000"]);
  // No time: the latest value, as NWIS answered.
  assert.equal(minor.collection, "latest-continuous");

  assert.throws(() => nwisRequest("daily-values", {}), /needs a major filter/);
  assert.throws(() => nwisRequest("daily-values", { site: "05454500", huc: "07" }), /only one major filter/);
  // site-information ANDs its major filters and matches names in any case.
  const s = nwisRequest("site-information", { sites: "05454500", stateCd: "ia", siteName: "Iowa River" });
  assert.equal(s.collection, "monitoring-locations");
  assert.equal(s.query.id, "USGS-05454500");
  assert.ok(s.filters.includes("CASEI(monitoring_location_name) LIKE CASEI('Iowa River%')"));
});

test("the request URL: CQL as cql2-text; no sortby, which would stop paging", () => {
  const u = new URL(firstUrl({ collection: "daily", query: { parameter_code: "00060" }, filters: ["a = 1", "b = 2"] }, 100));
  assert.equal(u.searchParams.get("filter"), "a = 1 AND b = 2");
  assert.equal(u.searchParams.get("filter-lang"), "cql2-text");
  assert.equal(u.searchParams.get("limit"), "100");
  // The API serves only the first page of a sorted request (HTTP 400 after it).
  assert.equal(u.searchParams.get("sortby"), null);
});

const feature = (id: string, time: string, value: string | null, extra: Record<string, unknown> = {}) => ({
  type: "Feature",
  geometry: { type: "Point", coordinates: [-91.541, 41.657] },
  properties: { monitoring_location_id: id, parameter_code: "00060", statistic_id: "00003", time, value, unit_of_measure: "ft^3/s", approval_status: "Approved", qualifier: null, ...extra },
});

/** A fake API: `pages` answer the items request in turn (each links the next); monitoring-locations answers the name. */
function fakeApi(pages: unknown[][]) {
  const calls: { url: string; key?: string }[] = [];
  let i = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, key: (init?.headers as Record<string, string> | undefined)?.["X-Api-Key"] });
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (url.includes("/monitoring-locations/items") && url.includes("id=")) {
      return json({ features: [{ properties: { monitoring_location_name: "Iowa River at Iowa City, IA" } }] });
    }
    const n = i++;
    const next = n + 1 < pages.length ? [{ rel: "next", href: `https://api.waterdata.usgs.gov/ogcapi/v1/collections/daily/items?page=${n + 1}` }] : [];
    return json({ type: "FeatureCollection", features: pages[n] ?? [], links: next });
  }) as typeof fetch;
  return calls;
}

test("one series: every page followed, sorted, described; the key goes to the API host only", async () => {
  const calls = fakeApi([
    [feature("USGS-05454500", "2024-06-02", "10400"), feature("USGS-05454500", "2024-06-01", "10300", { approval_status: "Provisional", qualifier: ["ESTIMATED"] })],
    [feature("USGS-05454500", "2024-06-03", null)],
  ]);
  const r = await retrieveUsgs("daily-values", { site: "05454500", parameterCd: "00060", startDT: "2024-06-01", endDT: "2024-06-03" }, { keyName: "X-Api-Key", key: "k-123" });
  assert.deepEqual(r.points, [["2024-06-01", 10300], ["2024-06-02", 10400], ["2024-06-03", null]]);
  assert.equal(r.units, "ft^3/s");
  assert.equal(r.siteName, "Iowa River at Iowa City, IA");
  assert.equal(r.standard_name, "discharge");
  assert.deepEqual(r.geometry, { type: "Point", coordinates: [-91.541, 41.657] });
  assert.deepEqual(r.quality, { Approved: 2, Provisional: 1, ESTIMATED: 1 });
  assert.deepEqual(r.nodata, { sentinel: null, count: 1 });
  assert.equal(calls.length, 3, "two pages and the name");
  assert.ok(calls.every((c) => c.key === "k-123"));
});

test("several series: a table, one row per location/parameter/statistic", async () => {
  fakeApi([[feature("USGS-05454500", "2024-06-01", "10300"), feature("USGS-05455100", "2024-06-01", "6.2"), feature("USGS-05454500", "2024-06-02", "10400")]]);
  const r = await retrieveUsgs("daily-values", { huc: "07080209", startDT: "2024-06-01", endDT: "2024-06-02" });
  const rows = r.raw as { monitoring_location_id: string; n: number }[];
  assert.equal(r.points.length, 0);
  assert.deepEqual(rows.map((x) => [x.monitoring_location_id, x.n]), [["USGS-05454500", 2], ["USGS-05455100", 1]]);
});

test("nothing matched is an error, and a 429 names the key to set", async () => {
  fakeApi([[]]);
  await assert.rejects(retrieveUsgs("daily-values", { site: "00000000", startDT: "2024-06-01" }), /matched no values/);
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: "OVER_RATE_LIMIT" } }), { status: 429 })) as typeof fetch;
  await assert.rejects(retrieveUsgs("daily-values", { site: "05454500", startDT: "2024-06-01" }), /rate limit.*sent no API key.*HYDRO_KEY_USGS/);
  // The API's own wait is passed on, and a server that sent its key is not told to set one.
  forgetAllowances();
  let sent = 0;
  globalThis.fetch = (async () => {
    sent++;
    return new Response(JSON.stringify({ error: { message: "OVER_RATE_LIMIT" } }), { status: 429, headers: { "retry-after": "1200", "x-ratelimit-limit": "1000", "x-ratelimit-remaining": "0" } });
  }) as typeof fetch;
  await assert.rejects(
    retrieveUsgs("daily-values", { site: "05454500", startDT: "2024-06-01" }, { keyName: "X-Api-Key", key: "k".repeat(40) }),
    (e: Error) => /retry after 1200 s/.test(e.message) && /sent its API key/.test(e.message) && !/signup/.test(e.message)
  );
  // The next request is held here, not sent, and says how long.
  await assert.rejects(retrieveUsgs("daily-values", { site: "05454500", startDT: "2024-06-01" }, { keyName: "X-Api-Key", key: "k".repeat(40) }), /rate limit reached: the source allows this server 1000 requests per hour and none are left.*holds usgs requests/);
  assert.equal(sent, 1);
  forgetAllowances();
});
