// Suggestions for a rejected request: the valid param a wrong name most likely
// meant, and the few allowed values closest to a wrong one. Each source names its params its
// own way (startDT, start_date, fechaIniStr), so a caller can't guess them; one suggestion in
// the error saves a describe round trip, and a short list keeps the error from carrying a
// selector's hundreds of codes.

import { dateMs, timeRole } from "../lib/period.ts";
import { namesOf, type StandardName } from "../lib/standard-names.ts";
import { tagMatch } from "./match.ts";

/** Lowercase, letters and digits only: "start_date" and "startDate" are the same name. */
const flat = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Edit distance (insert, delete, substitute), for short strings. */
export function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length];
}

// Names for the same thing across vendors, flattened. A wrong name in a group suggests the
// datatype's param in that group.
const CONCEPTS: Record<string, string[]> = {
  site: ["site", "sites", "siteid", "siteno", "sitecode", "station", "stations", "stationid", "stationcode", "gauge", "gage", "gaugeid", "gageid", "location", "locationid", "monitoringlocation", "monitoringlocationid", "idema", "indicativo"],
  lat: ["lat", "latitude", "y"],
  lon: ["lon", "lng", "long", "longitude", "x"],
  bbox: ["bbox", "boundingbox", "bounds", "extent", "box"],
  state: ["state", "statecd", "statecode", "province"],
  variable: ["variable", "variables", "var", "vars", "parameter", "parameters", "param", "params", "parametercd", "parametercode", "element", "elements", "measure", "characteristic", "characteristicname"],
};
const conceptOf = (name: string): string | null => {
  const f = flat(name);
  for (const [c, names] of Object.entries(CONCEPTS)) if (names.includes(f)) return c;
  if (/^(start|begin|from)|(start|begin|from)$/.test(f) || f === "since") return "start";
  if (/^(end|stop|until)|(end|stop)$/.test(f) || f === "to" || f === "dateto" || f === "todate") return "end";
  return null;
};

export interface ParamLike {
  name: string;
}

/**
 * The params of the datatype a wrong name most likely meant: the same name spelled
 * differently, the one for the same concept (a start date, a site, a latitude, the selector
 * when `selectors` names it), else the closest spelling.
 */
export function nearestParams(wrong: string, params: ParamLike[], selectors: string[] = []): string[] {
  const f = flat(wrong);
  const same = params.filter((p) => flat(p.name) === f);
  if (same.length) return same.map((p) => p.name);
  const concept = conceptOf(wrong);
  if (concept) {
    const hits = params.filter((p) => {
      if (concept === "start" || concept === "end") return timeRole(p) === concept;
      if (concept === "variable") return selectors.includes(p.name) || conceptOf(p.name) === "variable";
      return conceptOf(p.name) === concept;
    });
    if (hits.length) return hits.map((p) => p.name);
  }
  const scored = params
    .map((p) => ({ name: p.name, d: editDistance(f, flat(p.name)) }))
    .filter(({ name, d }) => d <= Math.max(2, Math.floor(Math.min(f.length, flat(name).length) / 3)) || flat(name).includes(f) || (f.length >= 4 && f.includes(flat(name))));
  scored.sort((a, b) => a.d - b.d);
  return scored.slice(0, 2).map((s) => s.name);
}

/** The names closest to a wrong source or datatype name: one contains the other
 *  ("usgs-nwis" → usgs, "daily" → daily-summaries), else the closest spelling. */
export function nearestNames(wrong: string, names: string[], n = 3): string[] {
  const f = flat(wrong);
  if (!f) return [];
  return names
    .map((name) => {
      const g = flat(name);
      const d = g === f ? 0 : g.includes(f) || f.includes(g) ? 1 : editDistance(f, g) + 1;
      return { name, d };
    })
    .filter(({ d }) => d <= Math.max(3, Math.floor(f.length / 3) + 1))
    .sort((a, b) => a.d - b.d)
    .slice(0, n)
    .map(({ name }) => name);
}

/** A selector code and the variable it serves (from the vocabulary). */
export interface CodeLike {
  code: string;
  variable: string;
}

/**
 * The allowed values closest to a wrong one, at most `n`: codes whose vocabulary variable the
 * wrong value names ("dew point" → dewpoint_2m), then ones sharing its words
 * ("temp_max" → temperature_2m_max), then the closest spellings. Empty when nothing is close.
 */
export function nearestValues(wrong: string, allowed: string[], vocab: CodeLike[] = [], n = 8): string[] {
  const byVariable = new Set(vocab.filter((v) => tagMatch(wrong, namesOf(v.variable as StandardName))).map((v) => v.code));
  const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+|(?<=[a-z])(?=\d)|(?<=\d)(?=[a-z])/).filter(Boolean);
  const want = words(wrong);
  const f = flat(wrong);
  const score = (value: string): number => {
    if (byVariable.has(value)) return 0;
    const have = words(value);
    // Words of the wrong value that start a word of this one ("temp" starts "temperature").
    // (a prefix of at least 3 letters, so "m" of 2m doesn't count as "max").
    const shared = want.filter((w) => have.some((h) => h === w || (w.length >= 3 && h.startsWith(w)) || (h.length >= 3 && w.startsWith(h)))).length;
    if (shared) return 1 + (want.length - shared) / Math.max(1, want.length) + Math.abs(have.length - shared) * 0.05;
    const d = editDistance(f, flat(value));
    return d <= Math.max(2, Math.floor(f.length / 3)) ? 3 + d / 10 : Infinity;
  };
  return allowed
    .map((v) => ({ v, s: score(v) }))
    .filter(({ s }) => s !== Infinity)
    .sort((a, b) => a.s - b.s)
    .slice(0, n)
    .map(({ v }) => v);
}

/** A date written in the shape of `example` ("20240101", "2024-01-01", "2024-01-01T00:00:00"),
 *  when `value` is a date in another shape; null otherwise. */
export function reshapeDate(value: string, example: string | null): string | null {
  if (!example) return null;
  const ms = dateMs(value);
  if (ms === null) return null;
  const iso = new Date(ms).toISOString();
  const ymd = iso.slice(0, 10);
  if (/^\d{8}$/.test(example)) return ymd.replace(/-/g, "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(example)) return ymd;
  if (/^\d{10}$/.test(example)) return `${ymd.replace(/-/g, "")}${iso.slice(11, 13)}`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}UTC$/.test(example)) return `${iso.slice(0, 19)}UTC`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(example)) return `${iso.slice(0, 19)}Z`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(example)) return iso.slice(0, 19);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(example)) return iso.slice(0, 16);
  return null;
}
