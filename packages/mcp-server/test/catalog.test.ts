// Milestone 6: datasource catalog + discovery tools + fail-closed validation on
// retrieve_data. Offline — every assertion here either reads the
// catalog or exercises a validation/gate rejection that fails BEFORE any network
// dispatch. (Live retrieval success is covered by the smoke client.) Seeds the catalog
// hermetically in before(), in a database of its own (it adds a fixture source, which a
// search in another test file must not find), dropped in after().

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { generateCatalog } from "../src/catalog/generate.ts";
import { enrichDocs } from "../src/catalog/enrich.ts";
import { buildCatalogRows } from "../src/catalog/build.ts";
import { createOwnTestDatabase, type OwnTestDatabase } from "../../workspace-store/scripts/own-test-db.ts";

let ctx: ServerContext;
let client: Client;
let blobRoot: string;
let db: OwnTestDatabase;

before(async () => {
  db = await createOwnTestDatabase("catalog");
  blobRoot = await mkdtemp(join(tmpdir(), "cat-blob-"));
  ctx = new ServerContext({ blobRoot, connectionString: db.url });
  await ctx.init();
  await ctx.catalog.applySchema();
  await ctx.catalog.seed(await buildCatalogRows());
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "cat-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  await client?.close();
  await ctx?.close();
  await rm(blobRoot, { recursive: true, force: true });
  await db?.drop();
});

const struct = (r: any) => r.structuredContent ?? {};
const retrieve = (params: Record<string, string>, source = "usgs", datatype = "daily-values") =>
  client.callTool({ name: "retrieve_data", arguments: { source, datatype, params } });

test("catalog seeded with the full inventory + USGS curated", async () => {
  const found = await ctx.catalog.find("discharge", "US");
  assert.ok(found.some((r) => r.source === "usgs" && r.executable));
  const params = await ctx.catalog.params("usgs", "daily-values");
  const required = params.filter((p) => p.required).map((p) => p.name).sort();
  // site | stateCd | huc | bBox | countyCd are NWIS's alternative major filters (the
  // definition's oneOf, enforced by validate()); parameterCd is optional (NWIS default:
  // all parameters) and startDT/endDT are an alternative to period (sources/defs/usgs.ts).
  assert.deepEqual(required, []);
  assert.ok(params.some((p) => p.name === "site"));
  assert.ok(params.some((p) => p.name === "bBox"));
});

test("grounded in HydroLang endpoint-info: SOAP args + datatype metadata", async () => {
  // waterOneFlow.GetValuesObject documents its args only via its body(prop) function
  // (endpoint-info omits it) — the generator must still surface them (user's example).
  const p = await ctx.catalog.params("waterOneFlow", "GetValuesObject");
  const names = p.map((r) => r.name).sort();
  assert.deepEqual(names, ["endDate", "location", "sourceType", "startDate", "variable"]);
  const st = p.find((r) => r.name === "sourceType")!;
  assert.ok(st.allowed?.includes("NOAA GHCN"), "sourceType is an enum of networks");

  // Datatype metadata captured from the real definition.
  const dv = (await ctx.catalog.datatypes("usgs")).find((d) => d.datatype === "daily-values")!;
  assert.match(dv.endpoint ?? "", /api\.waterdata\.usgs\.gov\/ogcapi\/v1\/collections\/daily/);
  assert.equal(dv.http_method, "GET");
  assert.ok(dv.example && dv.example.includes("05454500"));
});

test("find_datasource: precipitation returns candidates, discharge/US → usgs first", async () => {
  const r = await client.callTool({ name: "find_datasource", arguments: { variable: "discharge", region: "US" } });
  assert.equal(struct(r).candidates[0].source, "usgs");
  const p = await client.callTool({ name: "find_datasource", arguments: { variable: "precipitation" } });
  assert.ok(struct(p).candidates.length >= 2);
});

test("find_datasource: fuzzy — synonyms, separators, and typos resolve to real sources", async () => {
  const cand = async (variable: string, region?: string) =>
    (struct(await client.callTool({ name: "find_datasource", arguments: { variable, region } })).candidates as any[]).map((c) => c.source);

  // Synonym: 'streamflow' has no catalog tag, but maps to discharge → usgs.
  assert.ok((await cand("streamflow", "US")).includes("usgs"), "streamflow → usgs");
  // Separator mismatch that used to false-negative: 'solar radiation' vs tag 'solar_radiation'.
  assert.ok((await cand("solar radiation")).includes("nasapower"), "solar radiation → nasapower");
  // Typo tolerance.
  assert.ok((await cand("precipitaton")).length > 0, "typo 'precipitaton' still matches");
  // True negative still returns nothing (no electricity data in a hydrology catalog).
  assert.equal((await cand("electricity usage")).length, 0, "electricity → no match");
});

test("keys: catalog flags key-gated sources; describe informs which env var to set", async () => {
  // noaa requires a key (keyname 'token' in HydroLang).
  const st = await ctx.catalog.sourceStatus("noaa");
  assert.equal(st?.requires_key, true, "noaa requires a key");
  assert.equal(st?.key_name, "token");

  const r: any = await client.callTool({ name: "describe_datasource", arguments: { source: "noaa" } });
  assert.match(r.content[0].text, /Requires an API key/);
  assert.match(r.content[0].text, /HYDRO_KEY_NOAA/);
  assert.equal(struct(r).requiresKey, true);
  assert.equal(struct(r).keyEnvVar, "HYDRO_KEY_NOAA");
});

test("keys: an API key passed inline as a param is rejected (never logged)", async () => {
  const r: any = await client.callTool({
    name: "retrieve_data",
    arguments: { source: "noaa", datatype: (await ctx.catalog.datatypes("noaa"))[0].datatype, params: { token: "secret-key-value" } },
  });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /do not pass it as a param|API key/);
  assert.match(r.content[0].text, /HYDRO_KEY_NOAA/);
  // The secret must not appear in the reply.
  assert.ok(!r.content[0].text.includes("secret-key-value"), "key value must not be echoed");
});

test("describe_datasource: returns a fillable param template", async () => {
  const r = await client.callTool({ name: "describe_datasource", arguments: { source: "usgs", datatype: "daily-values" } });
  const s = struct(r);
  assert.ok("parameterCd" in s.template && "site" in s.template);
  assert.equal(s.template.parameterCd, "00060"); // example prefilled
});

test("enrichDocs: JSDoc descriptions + derived variables make bare sources findable", async () => {
  // Checked directly against enrichDocs' own output (pre-overlay) — the overlay curates
  // a description for every one of the 52 sources now, which would
  // otherwise mask the jsdoc-recovery/synthesized-floor behavior this test targets.
  const preOverlay = await enrichDocs(await generateCatalog());
  const dts = preOverlay.datatypes.filter((d) => d.source === "usgs");
  const gw = dts.find((d) => d.datatype === "groundwater")!;
  assert.equal(gw.description, "Groundwater levels");
  assert.equal(gw.desc_source, "jsdoc");
  // water-use isn't in the JSDoc list → synthesized floor, never empty.
  const wu = dts.find((d) => d.datatype === "water-use")!;
  assert.ok(wu.description.length > 0);
  assert.equal(wu.desc_source, "synthesized");

  // The source description is upgraded from the thin info.About to the JSDoc header.
  const usgsSrc = preOverlay.sources.find((s) => s.source === "usgs")!;
  assert.match(usgsSrc.description, /Provides access to water data/);

  // Post-overlay (the actual seeded catalog), the curated description wins instead.
  const usgsCand = (struct(await client.callTool({ name: "find_datasource", arguments: { variable: "discharge", region: "US" } })).candidates as any[]).find((c) => c.source === "usgs");
  assert.match(usgsCand.description, /USGS Water Data APIs/);

  // CHIRPS (a precipitation dataset) had EMPTY variables from the generator and was
  // unfindable; enrichDocs derives 'precipitation' from its prose so search now surfaces it.
  const cand = (struct(await client.callTool({ name: "find_datasource", arguments: { variable: "rainfall" } })).candidates as any[]).map((c) => c.source);
  assert.ok(cand.includes("chirps"), "chirps should now be findable for rainfall");

  // Precision guard held: a non-hydrology query still returns nothing despite rich prose.
  const none = struct(await client.callTool({ name: "find_datasource", arguments: { variable: "electricity usage" } })).candidates as any[];
  assert.equal(none.length, 0);
});

test("composition facets: describe_datasource renders the bbox → site → series chain", async () => {
  // Facets seeded from the overlay.
  const site = (await ctx.catalog.datatypes("usgs")).find((d) => d.datatype === "site-information")!;
  assert.equal(site.spatial_query, "bbox");
  assert.deepEqual(site.consumes, ["bbox"]);
  assert.deepEqual(site.produces, ["usgs.site_id"]);

  // Datatype listing shows the facet tag + the bare bbox requirement (no tool cross-ref —
  // the client infers where a bbox comes from) and the downstream site_id link.
  const list: any = await client.callTool({ name: "describe_datasource", arguments: { source: "usgs" } });
  assert.match(list.content[0].text, /site-information \[executable\]\[bbox·network\]/);
  assert.match(list.content[0].text, /consumes bbox(?! ←)/);
  assert.match(list.content[0].text, /produces usgs\.site_id → .*(daily-values|instant-values)/);

  // Per-datatype view surfaces the bBox param with the short EPSG:4326 note + the chain line.
  const one: any = await client.callTool({ name: "describe_datasource", arguments: { source: "usgs", datatype: "site-information" } });
  assert.match(one.content[0].text, /\[W,S,E,N\] lat\/long EPSG:4326 values/);
  assert.match(one.content[0].text, /chains: consumes bbox/);
  assert.ok("bBox" in struct(one).template);

  // The consumer (daily-values) shows it is fed by site-information.
  const dv: any = await client.callTool({ name: "describe_datasource", arguments: { source: "usgs", datatype: "daily-values" } });
  assert.match(dv.content[0].text, /consumes usgs\.site_id ← site-information/);
});

test("EXIT: retrieval rejects malformed requests with catalog-derived errors", async () => {
  const good = { site: "05454500", startDT: "2005-01-01", endDT: "2023-12-31", parameterCd: "00060" };

  const unknown: any = await retrieve({ ...good, bogusKey: "x" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown param 'bogusKey'/);

  // No major filter (site | stateCd | huc | bBox | countyCd): the definition's oneOf.
  const { site, ...missing } = good;
  const miss: any = await retrieve(missing);
  assert.equal(miss.isError, true);
  assert.match(miss.content[0].text, /Provide one of: site \| stateCd/);

  const badEnum: any = await retrieve({ monitoring_location_id: "USGS-05454500", approval_status: "bogus" }, "usgs", "daily");
  assert.equal(badEnum.isError, true);
  assert.match(badEnum.content[0].text, /not allowed/);

  const badType: any = await retrieve(good, "usgs", "not-a-datatype");
  assert.equal(badType.isError, true);
  assert.match(badType.content[0].text, /not valid for 'usgs'/);
});

test("validation accepts array-valued params and enum-checks each element", async () => {
  // A single required param supplied as a 1-element array is present (not "missing").
  const ok = await ctx.catalog.validate("usgs", "daily-values", {
    site: ["05454500"], startDT: "2020-01-01", endDT: "2020-12-31", parameterCd: "00060",
  });
  assert.equal(ok.ok, true, ok.errors.join("; "));

  // Enum check applies per element: one bad value in the array is rejected.
  const bad = await ctx.catalog.validate("usgs", "daily", {
    monitoring_location_id: "USGS-05454500", approval_status: ["Approved", "bogus"],
  });
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(" "), /bogus.*not allowed/);

  // Several allowed values joined by commas, as the gridded sources' notes say to send them:
  // each is checked. Before 2026-10-12 the joined text was refused as one value that is not allowed.
  const point = { dataset: "aorc-v1.1", latitude: 41.66, longitude: -91.54, startDate: "2019-03-01T00:00:00Z", endDate: "2019-03-01T05:00:00Z" };
  const joined = await ctx.catalog.validate("aorc", "point-data", { ...point, variables: "TMP_2maboveground, APCP_surface" });
  assert.equal(joined.ok, true, joined.errors.join("; "));
  const oneWrong = await ctx.catalog.validate("aorc", "point-data", { ...point, variables: "TMP_2maboveground,RAIN" });
  assert.equal(oneWrong.ok, false);
  assert.match(oneWrong.errors.join(" "), /Param 'variables'='RAIN' not allowed/);
  const fields = await ctx.catalog.validate("nwm", "static-fields", { variables: "LU_INDEX,SCT_DOM,HGT_M", latitude: 41.66, longitude: -91.54 });
  assert.equal(fields.ok, true, fields.errors.join("; "));

  // An empty array counts as missing for a required param (usgs:samples' profile, the
  // URL path segment; usgs's NWIS params are all optional or either-or).
  const empty = await ctx.catalog.validate("usgs", "samples", { profile: [], hydrologicUnit: "07080209" });
  assert.equal(empty.ok, false);
  assert.match(empty.errors.join(" "), /Missing required param 'profile'/);
});

test("newly-wired sources are executable; SOAP + REST + 3DEP graduated", async () => {
  for (const s of ["epa", "nhdplus", "drought", "silo", "isric", "chirps", "waterOneFlow", "threedep"]) {
    const st = await ctx.catalog.sourceStatus(s);
    assert.equal(st?.executable, true, `${s} should be executable`);
  }

  // 3DEP grid-data validates with an array bbox + numeric resolution (Error-1 param types),
  // and its template requires the bbox that geocode produces.
  const ok = await ctx.catalog.validate("threedep", "grid-data", {
    dataset: "3dep-dem", bbox: [-105.3, 40.0, -105.2, 40.1], resolution: 30, format: "tiff",
  });
  assert.equal(ok.ok, true, ok.errors.join("; "));
  const miss = await ctx.catalog.validate("threedep", "grid-data", { dataset: "3dep-dem" });
  assert.equal(miss.ok, false);
  assert.match(miss.errors.join(" "), /Missing required param 'bbox'/);
  // Key-gated sources are executable but announce the exact env var to set (fail-closed).
  const noaa: any = await client.callTool({
    name: "retrieve_data",
    arguments: { source: "noaa", datatype: (await ctx.catalog.datatypes("noaa"))[0].datatype, params: {} },
  });
  assert.equal(noaa.isError, true);
  assert.match(noaa.content[0].text, /HYDRO_KEY_NOAA/);
});

test("fail-closed: uncatalogued source is rejected", async () => {
  const r: any = await retrieve({ site: "x" }, "totally-made-up", "daily-values");
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /not cataloged/);
});

test("fail-closed: catalogued-but-not-executable source is rejected (no adapter)", async () => {
  // A source catalogued for discovery with no retriever wired (unlike the key-gated
  // sources, which ARE executable and instead fail-closed asking for their key). Every
  // real catalogued source is wired now, so this adds one to the test's own catalog
  // (its own database, so no other test file sees it).
  await ctx.store.pool.query(
    `INSERT INTO datasource (source, description, executable, active) VALUES ('zz_discovery_only', 'test fixture', false, true)
     ON CONFLICT (source) DO NOTHING`
  );
  await ctx.store.pool.query(
    `INSERT INTO datasource_datatype (source, datatype, active) VALUES ('zz_discovery_only', 'listing', true)
     ON CONFLICT (source, datatype) DO NOTHING`
  );
  const r: any = await retrieve({}, "zz_discovery_only", "listing");
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /not executable in v1/);
});
