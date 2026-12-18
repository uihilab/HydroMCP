// The endpoint-definition engine's request building (sources/engine.ts buildRequest).
// Pure — no network: each test builds a request from a small definition and checks the
// URL, headers and body a vendor would receive.

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRequest } from "../src/sources/engine.ts";
import type { SourceDef, DatatypeDef } from "../src/sources/types.ts";

const src = (dt: DatatypeDef, extra: Partial<SourceDef> = {}): SourceDef => ({ source: "t", datatypes: [dt], ...extra });
const build = (dt: DatatypeDef, params: Record<string, unknown>, extra: Partial<SourceDef> = {}, key?: string) =>
  buildRequest(src(dt, extra), dt, params, key ? { keyName: "k", key } : undefined);

test("path params fill every slot; query params use vendor names and repeat arrays on request", () => {
  const dt: DatatypeDef = {
    datatype: "d",
    description: "",
    url: "https://x.test/{a}/files/{a}_{b}.nc",
    params: [
      { name: "a" },
      { name: "b" },
      { name: "lon", as: "long" },
      { name: "subset", array: "repeat" },
      { name: "cols" },
    ],
    fixed: { f: "json" },
  };
  const r = build(dt, { a: "2024", b: "x y", lon: -91.5, subset: ["X(1,2)", "Y(3,4)"], cols: ["a", "b"] });
  const u = new URL(r.url);
  assert.equal(u.pathname, "/2024/files/2024_x%20y.nc");
  assert.equal(u.searchParams.get("f"), "json");
  assert.equal(u.searchParams.get("long"), "-91.5");
  assert.deepEqual(u.searchParams.getAll("subset"), ["X(1,2)", "Y(3,4)"]);
  assert.equal(u.searchParams.get("cols"), "a,b");
  assert.equal(r.method, "GET");
  assert.equal(r.body, undefined);
  assert.equal(r.headers["content-type"], undefined, "no content-type on a GET (SILO's firewall rejects it)");
});

test("defaults fill absent params; optional path slots drop out with their separator", () => {
  const dt: DatatypeDef = {
    datatype: "d",
    description: "",
    url: "https://x.test/tiles/{layer}/{year?}/{id}.csv",
    params: [{ name: "layer", default: "change" }, { name: "year" }, { name: "id" }],
  };
  assert.equal(new URL(build(dt, { id: "7" }).url).pathname, "/tiles/change/7.csv");
  assert.equal(new URL(build(dt, { id: "7", year: "2024", layer: "occurrence" }).url).pathname, "/tiles/occurrence/2024/7.csv");
  assert.throws(() => build(dt, {}), /needs params\.id/);
});

test("oneOf: exactly one member, and a member may be a group of params", () => {
  const dt: DatatypeDef = {
    datatype: "d",
    description: "",
    url: "https://x.test/q",
    params: [{ name: "lat" }, { name: "lon" }, { name: "comids" }],
    oneOf: [{ name: "where", params: ["lat+lon", "comids"] }],
  };
  assert.doesNotThrow(() => build(dt, { lat: 1, lon: 2 }));
  assert.doesNotThrow(() => build(dt, { comids: "1" }));
  assert.throws(() => build(dt, { lat: 1 }), /needs one of/, "half a group is not the group");
  assert.throws(() => build(dt, { lat: 1, lon: 2, comids: "1" }), /only one of/);
});

test("the key goes only to the definition's https hosts, in the declared place", () => {
  const dt: DatatypeDef = { datatype: "d", description: "", url: "https://api.test/q", params: [] };
  const header = build(dt, {}, { auth: { in: "header", name: "X-Api-Key", hosts: ["api.test"] } }, "SECRET");
  assert.equal(header.headers["X-Api-Key"], "SECRET");
  const query = build(dt, {}, { auth: { in: "query", name: "api_key", hosts: ["api.test"] } }, "SECRET");
  assert.equal(new URL(query.url).searchParams.get("api_key"), "SECRET");
  const bearer = build(dt, {}, { auth: { in: "bearer", hosts: ["api.test"], headers: { "x-host": "h" } } }, "SECRET");
  assert.equal(bearer.headers.Authorization, "Bearer SECRET");
  assert.equal(bearer.headers["x-host"], "h");
  const basic = build(dt, {}, { auth: { in: "basic", hosts: ["api.test"] } }, "u:p");
  assert.equal(basic.headers.Authorization, `Basic ${Buffer.from("u:p").toString("base64")}`);

  // Another host, plain http, or a public datatype: no key at all.
  const other = build(dt, {}, { auth: { in: "header", name: "X-Api-Key", hosts: ["elsewhere.test"] } }, "SECRET");
  assert.ok(!JSON.stringify(other).includes("SECRET"));
  const http: DatatypeDef = { ...dt, url: "http://api.test/q" };
  assert.ok(!JSON.stringify(build(http, {}, { auth: { in: "query", name: "k", hosts: ["api.test"] } }, "SECRET")).includes("SECRET"));
  const pub = build(dt, {}, { auth: { in: "header", name: "X-Api-Key", hosts: ["api.test"], publicDatatypes: ["d"] } }, "SECRET");
  assert.ok(!JSON.stringify(pub).includes("SECRET"));
});

test("POST bodies: dotted names nest JSON; soap wraps args in an envelope", () => {
  const json: DatatypeDef = {
    datatype: "d",
    description: "",
    method: "POST",
    url: "https://x.test/hms",
    body: "json",
    params: [
      { name: "startDate", in: "body", as: "dateTimeSpan.startDate" },
      { name: "latitude", in: "body", as: "geometry.point.latitude" },
      { name: "source", in: "body" },
    ],
  };
  const r = build(json, { startDate: "2024-06-01", latitude: 41.66, source: "daymet" });
  assert.equal(r.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(r.body!), { dateTimeSpan: { startDate: "2024-06-01" }, geometry: { point: { latitude: 41.66 } }, source: "daymet" });

  const soap: DatatypeDef = {
    datatype: "GetSites",
    description: "",
    url: "https://x.test/svc.asmx",
    body: "soap",
    soap: { namespace: "http://ns.test/" },
    params: [{ name: "site", in: "body" }, { name: "note", in: "body" }, { name: "keyword", in: "body", default: "" }],
  };
  const s = build(soap, { site: ["A:1", "A:2"], note: "a<b" });
  // keyword (default "") still goes out, empty, in definition order.
  assert.equal(s.method, "POST");
  assert.equal(s.headers.SOAPAction, '"http://ns.test/GetSites"');
  assert.match(s.body!, /<GetSites xmlns="http:\/\/ns\.test\/"><site><string>A:1<\/string><string>A:2<\/string><\/site><note>a&lt;b<\/note><keyword><\/keyword><\/GetSites>/);
});

test("encode sees every param (file names built from several values)", () => {
  const dt: DatatypeDef = {
    datatype: "d",
    description: "",
    url: "https://x.test/{run}/{file}",
    params: [{ name: "run" }, { name: "file", encode: (v, p) => `${String(v).toUpperCase()}_${p.run}.grib2` }],
  };
  assert.equal(new URL(build(dt, { run: "12", file: "t_2m" }).url).pathname, "/12/T_2M_12.grib2");
});
