// Unit tests for server-side API-key resolution (retrievers/keys.ts). Pure — no DB,
// no network. Verifies the env-var convention, fail-closed behavior, and that the key
// value only ever travels in the resolver's return (never a thrown/logged string).

import { test } from "node:test";
import assert from "node:assert/strict";
import { envVarForSource, resolveKey, keyAllowedFor } from "../src/retrievers/keys.ts";

test("envVarForSource: HYDRO_KEY_<SOURCE>, non-alphanumerics → underscore", () => {
  assert.equal(envVarForSource("noaa"), "HYDRO_KEY_NOAA");
  assert.equal(envVarForSource("meteostat"), "HYDRO_KEY_METEOSTAT");
  assert.equal(envVarForSource("waterOneFlow"), "HYDRO_KEY_WATERONEFLOW");
});

test("resolveKey: no key needed → ok, nothing injected", () => {
  const r = resolveKey("usgs", false, null);
  assert.deepEqual(r, { ok: true });
});

test("resolveKey: required but unset → fail closed, names the exact env var", () => {
  delete process.env.HYDRO_KEY_NOAA;
  const r = resolveKey("noaa", true, "token");
  assert.equal(r.ok, false);
  assert.match(r.error!, /HYDRO_KEY_NOAA/);
  assert.equal(r.key, undefined);
});

test("resolveKey: required + set → resolves the key under its keyname", () => {
  process.env.HYDRO_KEY_NOAA = "abc123";
  try {
    const r = resolveKey("noaa", true, "token");
    assert.equal(r.ok, true);
    assert.equal(r.key, "abc123");
    assert.equal(r.keyName, "token");
  } finally {
    delete process.env.HYDRO_KEY_NOAA;
  }
});

test("resolveKey: required + set but keyname unknown → fail closed (can't inject safely)", () => {
  process.env.HYDRO_KEY_MYSTERY = "abc123";
  try {
    const r = resolveKey("mystery", true, null);
    assert.equal(r.ok, false);
    assert.match(r.error!, /key_name is null|cannot be injected/);
  } finally {
    delete process.env.HYDRO_KEY_MYSTERY;
  }
});

test("keyAllowedFor: a key never goes over plain http, nor to a host it wasn't issued for", () => {
  // KNMI's seismology datatypes call http://rdsa.knmi.nl, which needs no key.
  assert.equal(keyAllowedFor("knmi", "http://rdsa.knmi.nl/fdsnws/event/1/query"), false);
  assert.equal(keyAllowedFor("knmi", "https://rdsa.knmi.nl/fdsnws/event/1/query"), false);
  assert.equal(keyAllowedFor("knmi", "https://api.dataplatform.knmi.nl/open-data/v1/datasets/x/versions/1/files"), true);
  // Sources without a host list: any https host, never http.
  assert.equal(keyAllowedFor("noaa", "https://www.ncei.noaa.gov/cdo-web/api/v2/data"), true);
  assert.equal(keyAllowedFor("noaa", "http://www.ncei.noaa.gov/cdo-web/api/v2/data"), false);
  assert.equal(keyAllowedFor("noaa", "not a url"), false);
});
