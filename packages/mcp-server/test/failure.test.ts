// lib/failure.ts: a failed retrieval says whose fault it is and what to do, from the error
// messages the adapters actually write.

import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyFailure, explainFailure, rateLimitNote } from "../src/lib/failure.ts";

test("failures sorted by whose they are", () => {
  const cases: [string, ReturnType<typeof classifyFailure>][] = [
    ["openmeteo:historical -> HTTP 400: Parameter 'start_date' is out of allowed range", "request"],
    ["NLDI basin -> HTTP 404: feature not found", "request"],
    ["USGS Water Data API rate limit reached (HTTP 429: too many)", "rate-limited"],
    ["knmi:edr-query -> HTTP 403: Forbidden", "auth"],
    ["CDS era5 job failed: required licences not accepted", "auth"],
    ["smhi:met-obs -> HTTP 503: Service Unavailable", "upstream"],
    ["noaa:daily-summaries returned no data for this request (0 records).", "no-data"],
    ["eauk:flood-warnings returned no data (HTTP 204 No Content).", "no-data"],
    ["No data returned for this request (the USGS Water Data API matched no values)", "no-data"],
    ["The operation was aborted due to timeout", "timeout"],
    ["USGS Water Data API unreachable: fetch failed", "network"],
    ["aemet:stations returned an error instead of data: estado 404", "request"],
    ["meteostat dailydata-point: start and end are needed together", "request"],
    ["something odd", "unknown"],
  ];
  for (const [msg, kind] of cases) assert.equal(classifyFailure(msg), kind, msg);
});

test("the reply: label, vendor words, findings, what to do", () => {
  const ctx = { source: "usgs", datatype: "daily", keyEnvVar: "HYDRO_KEY_USGS", exampleCall: 'retrieve_data(source="usgs", …)' };
  const limited = explainFailure("USGS Water Data API rate limit reached (HTTP 429: slow down)", ctx);
  assert.match(limited, /^Retrieval failed \(rate-limited by the source\): USGS/);
  assert.match(limited, /don't change them.*HYDRO_KEY_USGS/);
  assert.match(limited, /further calls to usgs fail until its window resets/);
  assert.match(limited, /describe_datasource\("usgs", "daily"\)/);
  assert.doesNotMatch(limited, /known-good/);

  const empty = explainFailure("No data returned for this request", { ...ctx, diagnosis: "USGS-05454500 has no daily series for parameter 00045." });
  assert.match(empty, /The source says: USGS-05454500 has no daily series/);
  assert.match(empty, /What to do: Change the request to what the source has.*known-good call/);

  const bad = explainFailure("x -> HTTP 400: bad param", { ...ctx, findings: ["parameter_code=99999 failed the last live check."] });
  assert.match(bad, /Also: parameter_code=99999/);
  assert.match(bad, /Fix the params, not the source/);

  // A 403 from a source that takes no key (CPTEC) doesn't send the caller looking for one.
  const blocked = explainFailure("cptec:city-forecast -> HTTP 403: Forbidden", { source: "cptec", datatype: "city-forecast", keyEnvVar: null });
  assert.match(blocked, /^Retrieval failed \(the source refused access\)/);
  assert.match(blocked, /takes no key/);
  assert.doesNotMatch(blocked, /API key|HYDRO_KEY/);
});

test("a rate-limited reply's own wait and allowance are passed on", () => {
  const now = Date.parse("2026-11-23T12:00:00Z");
  assert.equal(rateLimitNote(new Headers({ "retry-after": "90" }), now), " The source's reply states: retry after 90 s.");
  assert.equal(rateLimitNote(new Headers({ "retry-after": "Mon, 23 Nov 2026 12:05:00 GMT" }), now), " The source's reply states: retry after 300 s.");
  assert.equal(
    rateLimitNote(new Headers({ "x-ratelimit-limit": "1000", "x-ratelimit-remaining": "0" }), now),
    " The source's reply states: allowance 1000 requests per window, 0 left."
  );
  // Nothing stated, or a date already past: no sentence.
  assert.equal(rateLimitNote(new Headers(), now), "");
  assert.equal(rateLimitNote(new Headers({ "retry-after": "Mon, 23 Nov 2026 11:00:00 GMT" }), now), "");
});
