import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, utimes, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { WorkspaceStore, deriveMeta } from "../src/index.ts";

// Integration tests: require the local hydromcp Postgres.
let store: WorkspaceStore;
let blobRoot: string;

before(async () => {
  blobRoot = await mkdtemp(join(tmpdir(), "ws-blob-"));
  store = new WorkspaceStore({ blobRoot });
  await store.init();
});

after(async () => {
  await store.close();
  await rm(blobRoot, { recursive: true, force: true });
});

test("small result returns inline, no handle", async () => {
  const session = await store.createSession();
  const res = await store.put(session, { nse: 0.87 }, { kind: "table" });
  assert.equal(res.kind, "inline");
  if (res.kind === "inline") assert.deepEqual(res.value, { nse: 0.87 });
});

test("large series returns a handle + summary and round-trips", async () => {
  const session = await store.createSession();
  const series = Array.from({ length: 8760 }, (_, i) => [i, Math.sin(i / 24) * 50 + 60]);
  const res = await store.put(session, series, {
    kind: "timeseries",
    units: "m3/s",
    standard_name: "discharge",
    temporal: { start: "2020-01-01T00:00:00Z", end: "2020-12-30T23:00:00Z", step: "PT1H" },
  });
  assert.equal(res.kind, "handle");
  if (res.kind !== "handle") return;

  const d = res.descriptor;
  assert.match(d.handle, /^ws:\/\/[0-9a-hjkmnp-tv-z]{7}$/);
  assert.equal(d.units, "m3/s");
  assert.equal(d.summary?.count, 8760);
  assert.ok(Array.isArray(d.preview));

  const back = await store.get(d.handle);
  assert.deepEqual(back, series);
});

test("meta.preview override wins over the auto-computed preview", async () => {
  const session = await store.createSession();
  // A GeoJSON-ish object the store can't introspect numerically; caller supplies the
  // descriptive preview + summary (feature count) directly.
  const geo = { type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "Point", coordinates: [-91.5, 41.6] } }] };
  const res = await store.put(session, geo, {
    kind: "vector",
    dtype: "application/geo+json",
    summary: { features: 1 },
    preview: { geometryTypes: ["Point"], bbox: [-91.5, 41.6, -91.5, 41.6] },
    forceHandle: true,
  });
  assert.equal(res.kind, "handle");
  if (res.kind !== "handle") return;
  assert.equal(res.descriptor.dtype, "application/geo+json");
  assert.equal(res.descriptor.summary?.features, 1);
  assert.deepEqual(res.descriptor.preview, { geometryTypes: ["Point"], bbox: [-91.5, 41.6, -91.5, 41.6] });
  // Payload still round-trips whole.
  assert.deepEqual(await store.get(res.descriptor.handle), geo);
});

test("provenance log records and reads back", async () => {
  const session = await store.createSession();
  const id = await store.logInvocation(session, {
    tool: "retrieve_data",
    params: { source: "usgs", site: "08330000" },
    outputHandles: ["ws://abcdefg"],
    durationMs: 42,
    status: "ok",
  });
  assert.ok(Number(id) > 0);
  const lineage = await store.lineage(session);
  assert.equal(lineage.length, 1);
  assert.equal(lineage[0].tool, "retrieve_data");
  assert.equal(lineage[0].duration_ms, 42);
});

test("each artifact has a handle of its own, with no session in it; the store knows its session", async () => {
  const session = await store.createSession();
  const other = await store.createSession();
  const big = Array.from({ length: 300 }, (_, i) => i);
  const a = await store.put(session, big, { kind: "table" });
  const b = await store.put(other, big, { kind: "table" });
  assert.ok(a.kind === "handle" && b.kind === "handle");
  if (a.kind !== "handle" || b.kind !== "handle") return;
  assert.notEqual(a.descriptor.handle, b.descriptor.handle);
  assert.ok(!a.descriptor.handle.includes(session));
  assert.deepEqual([await store.sessionOf(a.descriptor.handle), await store.sessionOf(b.descriptor.handle)], [session, other]);
  assert.deepEqual(await store.get(b.descriptor.handle), big);
  // A handle that is well formed and names nothing, and a session that is no session, are said.
  await assert.rejects(() => store.get("ws://" + "0000000"), /Unknown handle: ws:\/\/0000000/);
  await assert.rejects(() => store.put("no-such-session", big, { kind: "table" }), /Unknown session 'no-such-session'/);
});

test("EXIT CRITERION: round-trip a 100 MB raster by handle", async () => {
  const session = await store.createSession();
  const size = 100 * 1024 * 1024; // 100 MB
  const raster = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i += 4096) raster[i] = (i / 4096) & 0xff; // sparse fingerprint
  const srcHash = createHash("sha256").update(raster).digest("hex");

  const res = await store.put(session, raster, {
    kind: "raster",
    dtype: "uint8",
    shape: [10240, 10240],
    crs: "EPSG:4326",
  });
  assert.equal(res.kind, "handle");
  if (res.kind !== "handle") return;
  assert.equal(res.descriptor.summary?.bytes, size);
  assert.deepEqual(res.descriptor.shape, [10240, 10240]);

  const back = (await store.get(res.descriptor.handle)) as Uint8Array;
  assert.equal(back.byteLength, size);
  const backHash = createHash("sha256").update(back).digest("hex");
  assert.equal(backHash, srcHash, "100 MB raster must round-trip byte-identical");
});

test("put refuses a timeseries that nothing could interpret", async () => {
  const session = await store.createSession();
  const series = Array.from({ length: 500 }, (_, i) => [`2020-01-${(i % 28) + 1}`, i]);

  await assert.rejects(
    () => store.put(session, series, { kind: "timeseries" }),
    /standard_name.*units.*temporal/s,
    "a timeseries with no description should be rejected at write time"
  );

  // Naming the quantity isn't enough on its own — units and a time axis are the
  // other two things a later tool cannot recover from the payload.
  await assert.rejects(
    () => store.put(session, series, { kind: "timeseries", standard_name: "discharge" }),
    /units/,
  );

  // Other kinds carry their own internal metadata and stay ungated.
  const table = await store.put(session, series, { kind: "table", forceHandle: true });
  assert.equal(table.kind, "handle");
});

test("deriveMeta carries the description forward and records the parent", async () => {
  const session = await store.createSession();
  const daily = Array.from({ length: 400 }, (_, i) => [`2020-01-01T00:00:00Z`, i]);
  const parent = await store.put(session, daily, {
    kind: "timeseries",
    units: "ft3/s",
    standard_name: "discharge",
    cf_standard_name: "water_volume_transport_in_river_channel",
    crs: "EPSG:4326",
    geometry: { type: "Point", coordinates: [-91.53, 41.65] },
    temporal: { start: "2020-01-01", end: "2021-02-03", step: "P1D" },
    forceHandle: true,
  });
  assert.equal(parent.kind, "handle");
  if (parent.kind !== "handle") return;

  // An annual reduction changes the timestep and nothing else about what the
  // values are; the reducer states only that.
  const annual = Array.from({ length: 300 }, (_, i) => [String(1900 + i), i]);
  const child = await store.put(
    session,
    annual,
    deriveMeta(parent.descriptor, {
      temporal: { start: "1900", end: "2199", step: "P1Y" },
      forceHandle: true,
    })
  );
  assert.equal(child.kind, "handle");
  if (child.kind !== "handle") return;

  const d = child.descriptor;
  assert.equal(d.standard_name, "discharge");
  assert.equal(d.cf_standard_name, "water_volume_transport_in_river_channel");
  assert.equal(d.units, "ft3/s");
  assert.equal(d.crs, "EPSG:4326");
  assert.deepEqual(d.geometry, { type: "Point", coordinates: [-91.53, 41.65] });
  assert.equal(d.temporal?.step, "P1Y", "the override wins over the inherited step");
  assert.deepEqual(d.derived_from, [parent.descriptor.handle]);

  const kids = await store.children(parent.descriptor.handle);
  assert.deepEqual(kids.map((k) => k.handle), [d.handle]);
});

test("deriveMeta drops a field the parents disagree on", async () => {
  const session = await store.createSession();
  const mk = (units: string) =>
    store.put(session, Array.from({ length: 400 }, (_, i) => [`2020-01-01`, i]), {
      kind: "timeseries",
      units,
      standard_name: "discharge",
      temporal: { start: "2020-01-01", end: "2021-02-03", step: "P1D" },
      forceHandle: true,
    });
  const a = await mk("ft3/s");
  const b = await mk("m3/s");
  if (a.kind !== "handle" || b.kind !== "handle") return assert.fail("expected handles");

  const meta = deriveMeta([a.descriptor, b.descriptor], { kind: "table" });
  assert.equal(meta.standard_name, "discharge", "both parents agree");
  assert.equal(meta.units, undefined, "parents disagree on units, so it is not claimed");
  assert.deepEqual(meta.derived_from, [a.descriptor.handle, b.descriptor.handle]);
});

test("logInvocation stamps provenance_id on the artifacts it reports", async () => {
  const session = await store.createSession();
  const res = await store.put(session, Array.from({ length: 400 }, (_, i) => i), {
    kind: "table",
    forceHandle: true,
  });
  if (res.kind !== "handle") return assert.fail("expected a handle");

  const id = await store.logInvocation(session, {
    tool: "test_tool",
    outputHandles: [res.descriptor.handle],
    status: "ok",
  });
  const after = await store.getDescriptor(res.descriptor.handle);
  assert.equal(after.provenance_id, String(id));

  // A later call listing the same handle must not take the attribution.
  await store.logInvocation(session, {
    tool: "later_tool",
    outputHandles: [res.descriptor.handle],
    status: "ok",
  });
  const again = await store.getDescriptor(res.descriptor.handle);
  assert.equal(again.provenance_id, String(id));
});

test("scope merges field by field", async () => {
  const session = await store.createSession();
  assert.equal(await store.getScope(session), null);

  await store.setScope(session, { site: "usgs:05454500", standard_name: "discharge" });
  await store.setScope(session, { units: "ft3/s" });
  const scope = await store.getScope(session);

  assert.equal(scope?.site, "usgs:05454500", "an unmentioned field is left alone");
  assert.equal(scope?.standard_name, "discharge");
  assert.equal(scope?.units, "ft3/s");
});

// The dates come back as they were set, whatever the server's time zone. They were read as
// local midnight, so a server in US Central time gave 2020-03-01 back as 2020-03-01T06:00:00Z.
test("scope dates come back as the dates that were set, in any time zone", async () => {
  const tz = process.env.TZ;
  process.env.TZ = "America/Chicago";
  try {
    const session = await store.createSession();
    await store.setScope(session, { start_date: "2020-03-01", end_date: "2020-03-31" });
    const scope = await store.getScope(session);
    assert.equal(scope?.start_date, "2020-03-01");
    assert.equal(scope?.end_date, "2020-03-31");
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});

test("gc collects idle sessions, their blobs and orphan dirs; a dry run deletes nothing", async () => {
  // Everything this test ages is backdated to 1990 and the cutoff is 1995, so gc
  // can only ever match rows and dirs this test made, never a real session.
  const LONG_AGO = new Date("1990-01-01T00:00:00Z");
  const idleBefore = new Date("1995-01-01T00:00:00Z");
  const exists = (p: string) => access(p).then(() => true, () => false);

  const idle = await store.createSession();
  const res = await store.put(idle, Array.from({ length: 500 }, (_, i) => i), { kind: "table", forceHandle: true });
  assert.equal(res.kind, "handle");
  await store.pool.query("UPDATE session SET created_at = $2 WHERE session_id = $1", [idle, LONG_AGO]);
  await store.pool.query("UPDATE artifact SET created_at = $2 WHERE session_id = $1", [idle, LONG_AGO]);

  const active = await store.createSession();
  await store.pool.query("UPDATE session SET created_at = $2 WHERE session_id = $1", [active, LONG_AGO]);
  await store.setScope(active, { question: "still in use" }); // recent scope edit keeps it alive

  const oldOrphan = randomUUID();
  await mkdir(join(blobRoot, oldOrphan));
  await utimes(join(blobRoot, oldOrphan), LONG_AGO, LONG_AGO);
  const newOrphan = randomUUID();
  await mkdir(join(blobRoot, newOrphan));

  const dry = await store.gc({ idleBefore, dryRun: true });
  assert.ok(dry.sessions.some((s) => s.session_id === idle && s.artifacts === 1 && s.bytes > 0));
  assert.ok(!dry.sessions.some((s) => s.session_id === active));
  assert.ok(dry.orphanDirs.includes(oldOrphan));
  assert.ok(!dry.orphanDirs.includes(newOrphan));
  assert.ok(await exists(join(blobRoot, idle)), "dry run keeps blobs");
  assert.ok(await exists(join(blobRoot, oldOrphan)), "dry run keeps orphans");

  await store.gc({ idleBefore });
  const left = await store.pool.query("SELECT session_id FROM session WHERE session_id = ANY($1::uuid[])", [[idle, active]]);
  assert.deepEqual(left.rows.map((r) => r.session_id), [active]);
  assert.equal((await store.pool.query("SELECT 1 FROM artifact WHERE session_id = $1", [idle])).rowCount, 0);
  assert.equal(await exists(join(blobRoot, idle)), false);
  assert.equal(await exists(join(blobRoot, oldOrphan)), false);
  assert.equal(await exists(join(blobRoot, newOrphan)), true);

  // The control session survived gc on purpose; don't leave it in the shared database.
  await store.pool.query("DELETE FROM session WHERE session_id = $1", [active]);
});

test("concurrent puts in one session get distinct handles and keep their own payloads", async () => {
  const session = await store.createSession();
  const payloads = Array.from({ length: 20 }, (_, i) => Array.from({ length: 300 }, () => i));
  const results = await Promise.all(payloads.map((p) => store.put(session, p, { kind: "table", forceHandle: true })));
  const handles = results.map((r) => (r.kind === "handle" ? r.descriptor.handle : ""));
  assert.equal(new Set(handles).size, payloads.length, "every put gets its own handle");
  for (let i = 0; i < payloads.length; i++) {
    assert.deepEqual(await store.get(handles[i]), payloads[i], `handle ${handles[i]} returns payload ${i}`);
  }
});
