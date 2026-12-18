// find_datasource's query helpers (catalog/match.ts). Pure — no DB.

import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeResolution, queryTerms, regionMatches, regionRelation, resolutionSeconds, stripFiller, tagMatch } from "../src/catalog/match.ts";

test("regionMatches: whole names and aliases, never substrings", () => {
  // The old substring test ranked Italy (IT) and Spain (ES) first for "United States".
  assert.equal(regionMatches("united states", ["IT"]), false);
  assert.equal(regionMatches("united states", ["ES"]), false);
  assert.equal(regionMatches("united states", ["US"]), true);
  assert.equal(regionMatches("us", ["United States"]), true);
  assert.equal(regionMatches("england", ["UK"]), true);
  assert.equal(regionMatches("iowa, united states", ["US"]), true);
  assert.equal(regionMatches("india", ["IN"]), true);
  assert.equal(regionMatches("indonesia", ["IN"]), false);
  assert.equal(regionMatches("netherlands", ["NL"]), true);
  assert.equal(regionMatches("global", ["global"]), true);
  assert.equal(regionMatches("", ["US"]), false);
});

test("queryTerms: the phrase stays whole; synonyms only from whole terms", () => {
  const snow = queryTerms("snow water equivalent");
  assert.ok(snow.phrase.includes("snow water equivalent"));
  assert.ok(!snow.phrase.includes("water"), "a word of the phrase is not a phrase term");
  // "drainage" contains "rain" but is not a member of the precipitation group.
  assert.ok(!queryTerms("drainage area").words.includes("precipitation"));
  assert.ok(queryTerms("rainfall").phrase.includes("precipitation"));
});

test("tagMatch: whole words, the query inside a tag, synonyms only as whole tags", () => {
  assert.equal(tagMatch("water temperature", ["water_temperature", "discharge"]), "phrase");
  assert.equal(tagMatch("water temperature", ["air temperature", "dew point temperature"]), null);
  assert.equal(tagMatch("dew point", ["dew point temperature"]), "phrase");
  // A synonym has to be the whole tag: "air temperature" → "temperature" isn't "water temperature".
  assert.equal(tagMatch("air temperature", ["water_temperature"]), null);
  assert.equal(tagMatch("air temperature", ["temperature"]), "phrase");
  // Every word of the query across the tags, plurals folded.
  assert.equal(tagMatch("precipitation forcing", ["precipitation", "meteorological forcing"]), "words");
  assert.equal(tagMatch("watershed boundary", ["watershed boundaries"]), "phrase");
  assert.equal(tagMatch("snow water equivalent", ["water_level", "water_quality"]), null);
});

test("regionRelation: the place, a region containing it, one inside it, global", () => {
  assert.equal(regionRelation("Germany", ["Germany", "Europe"]), "exact");
  assert.equal(regionRelation("Iowa", ["US"]), "covers");
  assert.equal(regionRelation("Sweden", ["Nordic"]), "covers");
  assert.equal(regionRelation("Europe", ["Spain"]), "part");
  assert.equal(regionRelation("India", ["global"]), "global");
  assert.equal(regionRelation("Germany", ["Spain", "Canary Islands"]), null);
  // Judged by its best part: "United States" is the US itself.
  assert.equal(regionRelation("Iowa, United States", ["US"]), "exact");
});

test("normalizeResolution: the defs' spellings as ISO-8601", () => {
  for (const [raw, iso] of [["daily", "P1D"], ["P1D", "P1D"], ["hourly", "PT1H"], ["1h", "PT1H"], ["15min", "PT15M"], ["3-hourly", "PT3H"], ["weekly", "P1W"], ["10-day", "P10D"], ["monthly", "P1M"]]) {
    assert.equal(normalizeResolution(raw), iso, raw);
  }
  assert.equal(normalizeResolution(null), null);
});

test("stripFiller: words no source is tagged with go; a query of nothing but filler stays", () => {
  assert.equal(stripFiller("water quality samples"), "water quality");
  assert.equal(stripFiller("streamflow data"), "streamflow");
  assert.equal(stripFiller("samples"), "samples");
});

test("resolutionSeconds: ISO-8601 durations", () => {
  assert.equal(resolutionSeconds("PT15M"), 900);
  assert.equal(resolutionSeconds("PT1H"), 3600);
  assert.equal(resolutionSeconds("P1D"), 86400);
  assert.equal(resolutionSeconds("sub-hourly"), null);
});

test("regionRelation: informal US regions sit inside the US", () => {
  assert.equal(regionRelation("Midwest", ["US"]), "covers");
  assert.equal(regionRelation("Pacific Northwest", ["Spain"]), null);
});
