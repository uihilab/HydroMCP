// Catalog store: schema application, seeding, the three read queries the discovery
// tools use, and the fail-closed server-side validation for retrieve_data
// Uses the workspace-store's Postgres pool.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import Fuse from "fuse.js";
import type { Pool } from "@hydromcp/workspace-store";
import { applyDdl } from "@hydromcp/workspace-store";
import type { CatalogRows, OneOfGroup } from "./generate.ts";
import {
  knownRegion,
  normalizeResolution,
  normalizeText,
  queryTerms,
  regionMatches,
  regionRelation,
  resolutionSeconds,
  stripFiller,
  tagMatch,
  textMatch,
  textMatchStrict,
} from "./match.ts";
import { namesOf, type StandardName } from "../lib/standard-names.ts";
import { nearestNames, nearestValues } from "./suggest.ts";
import { groupErrors, validateParams } from "../lib/validate.ts";
import { describeNotOffered, notOffered } from "./not-offered.ts";
import { formatPeriod, impossibleDate, parseWanted, periodSlack, periodWindow, relation, timeRole, type Period } from "../lib/period.ts";

const SCHEMA = fileURLToPath(new URL("./schema.sql", import.meta.url));

export interface DatatypeInfo {
  datatype: string;
  description: string;
  temporal_res: string | null;
  coverage: string | null;
  quirks: string | null;
  endpoint: string | null;
  http_method: string | null;
  response_format: string | null;
  doc_url: string | null;
  example: string | null;
  example_status: "verified" | "unverified" | null;
  period_start: string | null;
  period_end: string | null;
  max_span: string | null;
  shape: string | null;
  dry_run: string | null;
  desc_source: string | null;
  spatial_query: string | null;
  granularity: string | null;
  produces: string[];
  consumes: string[];
  one_of: OneOfGroup[];
}
export interface ParamInfo {
  name: string;
  required: boolean;
  value_type: string;
  allowed: string[] | null;
  units: string | null;
  example: string | null;
  note: string | null;
  pattern: string | null;
}
export interface FindResult {
  source: string;
  description: string;
  agency: string;
  variables: string[];
  regions: string[];
  executable: boolean;
  requiresKey: boolean;
  /** Fuse relevance (0 = best) and which fields matched — for transparency in the reply. */
  score?: number;
  matched?: string[];
  /** The source's datatypes for this query: the ones whose name or description answer it
   *  (`matched`), else its first ones (main datatypes first); at most DATATYPES_PER_HIT. */
  datatypes?: DatatypeHit[];
}

export interface DatatypeHit {
  datatype: string;
  temporal_res: string | null;
  description: string;
  /** true: the datatype's name or description answers the query, or its vocabulary serves
   *  it; false: listed as one of the source's main datatypes. */
  matched: boolean;
  /** How to ask this datatype for the queried variable (from its active vocabulary). */
  via?: { param: string; code: string; variable: string; units: string | null }[];
  /** Its span as the tools show it ("1940-01-01 → ~5 days ago"), when recorded. */
  period?: string;
}

/** An active selector-vocabulary entry. */
export interface VocabInfo {
  source: string;
  datatype: string;
  param: string;
  variable: string;
  code: string;
  units: string | null;
  note: string | null;
  status: string;
}

/** Allowed values to show for a wrong one: all of a short list; of a long one, the few
 *  closest to it and how to see the rest. */
const ALLOWED_SHOWN = 10;
function allowedHint(source: string, datatype: string, param: string, wrong: string, allowed: string[], vocab: VocabInfo[]): string {
  if (allowed.length <= ALLOWED_SHOWN) return `Allowed: ${allowed.join(", ")}.`;
  const near = nearestValues(wrong, allowed, vocab.filter((v) => v.param === param));
  const more = `describe_datasource(${source}, ${datatype}, variable=…) lists the ones for a variable`;
  return near.length
    ? `Closest allowed: ${near.join(", ")} (${allowed.length - near.length} more; ${more}).`
    : `None of the ${allowed.length} allowed values is close; ${more}.`;
}

/** find's filters beyond variable, region and resolution. */
export interface FindFilters {
  /** Dates the data must reach (lib/period.ts parseWanted): "2020", "1950/1960", "now/+P7D". */
  period?: string;
  /** What the data must be: station, grid or geometry (sources/types.ts Shape). */
  shape?: string;
}

/** A datatype row as find loads it for hits and the period and shape filters. */
interface HitRow {
  source: string;
  datatype: string;
  description: string;
  temporal_res: string | null;
  period_start: string | null;
  period_end: string | null;
  max_span: string | null;
  shape: string | null;
  /** The datatype's own regions, when narrower than its source's. */
  regions: string[] | null;
}

/** Datatypes listed under each find hit. */
export const DATATYPES_PER_HIT = 3;

/** A catalog row as loaded for fuzzy search (adds the datatypes' temporal resolutions). */
interface SearchRow {
  source: string;
  description: string;
  agency: string;
  variables: string[];
  regions: string[];
  executable: boolean;
  requires_key: boolean;
  temporal_res_list: string[];
  /** None of the source's active datatypes records a temporal resolution. */
  some_res_unknown: boolean;
}
export interface ValidationResult {
  ok: boolean;
  errors: string[];
}
export interface SourceStatus {
  active: boolean;
  executable: boolean;
  requires_key: boolean;
  key_name: string | null;
}

export class Catalog {
  private readonly pool: Pool;
  constructor(pool: Pool) {
    this.pool = pool;
  }

  async applySchema(): Promise<void> {
    // Same advisory lock the workspace-store migration uses: this script also
    // mixes CREATE INDEX with ALTER TABLE ... ADD COLUMN, so two processes
    // applying it at once deadlock on the lock upgrade.
    await applyDdl(this.pool, await readFile(SCHEMA, "utf8"));
  }

  /** Replace the catalog contents transactionally.
   *
   *  DELETE, where TRUNCATE was used until 2026-11-11. TRUNCATE takes each table's exclusive
   *  lock one table at a time, and a search reading two of the tables at that moment held one
   *  and waited for the other, so Postgres ended one of them as a deadlock (seen in the test
   *  suite, whose files seed the shared database in parallel). DELETE leaves the tables
   *  readable: a search sees the old catalog until the new one is committed. The advisory lock
   *  queues two seeds, which would otherwise insert the same keys at once. */
  async seed(rows: CatalogRows): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('hydromcp catalog seed'))");
      // datasource cascades to its datatypes, and from them to their params and vocabulary;
      // variable goes last, once no vocabulary row refers to it.
      await client.query("DELETE FROM datasource");
      await client.query("DELETE FROM variable");
      for (const v of rows.variables ?? []) {
        await client.query(
          `INSERT INTO variable (key, label, aliases, cf_standard_name, units) VALUES ($1,$2,$3,$4,$5)`,
          [v.key, v.label, v.aliases, v.cf_standard_name, v.units]
        );
      }
      for (const s of rows.sources) {
        await client.query(
          `INSERT INTO datasource (source, agency, description, variables, regions, quirks, executable, active, requires_key, key_name, desc_source, vars_source)
           VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8,$9,$10,$11)`,
          [s.source, s.agency, s.description, s.variables, s.regions, s.quirks, s.executable, s.requiresKey, s.keyName, s.desc_source, s.vars_source]
        );
      }
      for (const d of rows.datatypes) {
        await client.query(
          `INSERT INTO datasource_datatype
             (source, datatype, description, temporal_res, coverage, quirks,
              endpoint, http_method, response_format, doc_url, example, desc_source,
              spatial_query, granularity, produces, consumes, active, one_of, position, example_status,
              period_start, period_end, max_span, shape, dry_run, regions)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)`,
          [d.source, d.datatype, d.description, d.temporal_res, d.coverage, d.quirks,
           d.endpoint, d.http_method, d.response_format, d.doc_url, d.example, d.desc_source,
           d.spatial_query, d.granularity, d.produces, d.consumes, d.active, JSON.stringify(d.one_of ?? []),
           d.position ?? 0, d.example_status ?? null, d.period_start ?? null, d.period_end ?? null, d.max_span ?? null, d.shape ?? null, d.dry_run ?? null, d.regions ?? null]
        );
      }
      for (const p of rows.params) {
        await client.query(
          `INSERT INTO datasource_param (source, datatype, name, required, value_type, allowed, units, example, note, pattern)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [p.source, p.datatype, p.name, p.required, p.value_type, p.allowed, p.units, p.example, p.note, p.pattern]
        );
      }
      for (const v of rows.vocabulary ?? []) {
        await client.query(
          `INSERT INTO datatype_variable (source, datatype, param, variable, code, units, note, origin, status, case_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
          [v.source, v.datatype, v.param, v.variable, v.code, v.units, v.note, v.origin, v.status, v.case_id]
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  /**
   * Fuzzy datasource search. Loads all active sources and ranks them with Fuse.js
   * across their variable tags, source key, description, and agency (weighted), after
   * expanding the query with hydrology synonyms (match.ts). Region/resolution are
   * applied as post-filters. Replaces the old exact `variables @> ARRAY[$1]`, which
   * false-negatived on phrasing and could never match the ~46 sources with empty tags.
   */
  /**
   * `usable` says whether a source can be called right now (no key needed, the key is
   * optional, or it is configured); among equal matches those rank first. The tool
   * supplies it (it knows the keys); by default every source counts as usable.
   */
  async find(
    variable: string,
    region?: string,
    resolution?: string,
    limit = 15,
    usable: (source: string, requiresKey: boolean) => boolean = () => true,
    filters: FindFilters = {}
  ): Promise<FindResult[]> {
    const { rows } = await this.pool.query<SearchRow>(
      `SELECT d.source, d.description, d.agency, d.variables, d.regions, d.executable, d.requires_key,
              COALESCE(array_remove(array_agg(DISTINCT dt.temporal_res), NULL), '{}') AS temporal_res_list,
              -- No datatype records a resolution at all (a metadata datatype without one doesn't count).
              COALESCE(bool_and(dt.temporal_res IS NULL), true) AS some_res_unknown
         FROM datasource d
         LEFT JOIN datasource_datatype dt ON dt.source = d.source AND dt.active
        WHERE d.active
        GROUP BY d.source, d.description, d.agency, d.variables, d.regions, d.executable, d.requires_key`
    );

    // Filler words ("data", "samples") out first: no source is tagged with them.
    variable = stripFiller(variable);

    // Every filter judges each datatype, not the source as a whole: a source stays when at
    // least one of its datatypes passes all of them, and only those are its hits. Region: the
    // datatype's own regions where it narrows its source's (DWD's station file is Germany's
    // though DWD's ICON model is global). Shape: the datatype's. Resolution: the one asked for,
    // a finer one (the caller can aggregate) or unrecorded; coarser is out. Period
    // (lib/period.ts): covering the dates, part of them, or no span recorded; missing is out.
    const wanted = normalizeResolution(resolution);
    const wantedS = resolutionSeconds(wanted);
    const rNorm = region?.toLowerCase().trim();
    // A place the filter doesn't know (not an alias, not in the containment table, not a
    // tag) only ranks, so an unfamiliar name can't empty the result.
    const filterRegion = !!rNorm && knownRegion(rNorm, rows.flatMap((r) => r.regions));
    const when = filters.period ? parseWanted(filters.period) : null;
    const { rows: dtRows } = await this.pool.query<HitRow>(
      `SELECT source, datatype, description, temporal_res, period_start, period_end, max_span, shape, regions FROM datasource_datatype
        WHERE active ORDER BY source, position, datatype`
    );
    const sourceRegions = new Map(rows.map((r) => [r.source, r.regions]));
    // A datatype recording no resolution (or span) passes only when its source records none
    // at all: otherwise a metadata datatype (dataset-info) would keep a source whose data
    // datatypes all failed.
    const recordsRes = new Set(dtRows.filter((d) => resolutionSeconds(normalizeResolution(d.temporal_res)) !== null).map((d) => d.source));
    const recordsSpan = new Set(dtRows.filter((d) => d.period_end).map((d) => d.source));
    const resRankOf = (d: HitRow): number => {
      if (!wanted) return 0;
      const t = normalizeResolution(d.temporal_res);
      const secs = resolutionSeconds(t);
      if (!t || secs === null) return recordsRes.has(d.source) ? 3 : 2;
      if (t === wanted) return 0;
      return wantedS && secs < wantedS ? 1 : 3;
    };
    const timeRankOf = (d: HitRow): number => {
      if (!when) return 0;
      if (!d.period_end) return recordsSpan.has(d.source) ? 3 : 2;
      const p: Period = { start: d.period_start ?? undefined, end: d.period_end };
      const rel = relation(periodWindow(p), when, periodSlack(p));
      return rel === "covers" ? 0 : rel === "part" ? 1 : 3;
    };
    const regionOk = (d: HitRow) => !filterRegion || regionRelation(rNorm!, d.regions?.length ? d.regions : (sourceRegions.get(d.source) ?? [])) !== null;
    const bySource = new Map<string, HitRow[]>();
    for (const d of dtRows) {
      if ((filters.shape && d.shape !== filters.shape) || resRankOf(d) > 2 || timeRankOf(d) > 2 || !regionOk(d)) continue;
      bySource.set(d.source, [...(bySource.get(d.source) ?? []), d]);
    }
    const bestOf = (source: string, rank: (d: HitRow) => number) => Math.min(...(bySource.get(source) ?? []).map(rank));
    // With a filter asked, a source stays only through a datatype that passed it; with none,
    // every source is a candidate (one with no active datatype still says what it was).
    const anyFilter = !!(wanted || when || filters.shape || filterRegion);
    let pool = anyFilter ? rows.filter((r) => bySource.has(r.source)) : rows;
    if (filterRegion) pool = pool.filter((r) => regionRelation(rNorm!, r.regions) !== null);

    // Index on NORMALIZED text so legitimate synonym/separator matches ("solar radiation"
    // vs tag "solar_radiation") score near-zero. That lets us keep a strict threshold that
    // drops loose noise ("electricity", "usage") without also dropping the real matches.
    const docs = pool.map((row) => ({
      row,
      source: normalizeText(row.source),
      agency: normalizeText(row.agency),
      description: normalizeText(row.description),
      variables: row.variables.map(normalizeText),
    }));

    const fuse = new Fuse(docs, {
      keys: [
        { name: "variables", weight: 0.5 },
        { name: "source", weight: 0.2 },
        { name: "description", weight: 0.2 },
        { name: "agency", weight: 0.1 },
      ],
      includeScore: true,
      includeMatches: true,
      ignoreLocation: true,
      threshold: 0.2,
      minMatchCharLength: 3,
    });

    // Tag matches first (match.ts tagMatch, whole words): a tag holding the phrase or a
    // synonym scores 0, one covering every word of the query 0.15. Fuzzy search (typos,
    // source names, descriptions) runs only when no source's tags match, so "water
    // temperature" can't bring in a source that only has "air temperature".
    // Active selector vocabularies: extra names a source is found by, and the code a
    // datatype hit is asked through.
    const vocab = new Map<string, VocabInfo[]>();
    // Per source, the names of each variable its vocabulary serves, one list per variable: a
    // query's words must all match one variable ("water" from soil water and "temperature"
    // from air temperature don't make water temperature).
    const vocabNames = new Map<string, string[][]>();
    for (const v of await this.vocabulary()) {
      vocab.set(v.source, [...(vocab.get(v.source) ?? []), v]);
      vocabNames.set(v.source, [...(vocabNames.get(v.source) ?? []), namesOf(v.variable as StandardName)]);
    }
    const MAX_SCORE = 0.6;
    const whole = normalizeText(variable);
    let best = new Map<string, { row: SearchRow; score: number; keys: Set<string> }>();
    for (const row of pool) {
      // Naming the source in the query ("PRISM temperature grid") counts as a phrase match.
      const named = ` ${whole} `.includes(` ${normalizeText(row.source)} `);
      // The source's tags plus the names of every variable its active vocabulary serves.
      const tiers = [tagMatch(variable, row.variables), ...(vocabNames.get(row.source) ?? []).map((names) => tagMatch(variable, names))];
      const tier = named || tiers.includes("phrase") ? "phrase" : tiers.includes("words") ? "words" : null;
      if (tier) best.set(row.source, { row, score: tier === "phrase" ? 0 : 0.15, keys: new Set(["variables"]) });
    }
    const search = (terms: string[]) => {
      const found = new Map<string, { row: SearchRow; score: number; keys: Set<string> }>();
      for (const term of terms) {
        for (const res of fuse.search(term)) {
          const cur = found.get(res.item.row.source);
          const score = res.score ?? 1;
          const keys = new Set((res.matches ?? []).map((m) => m.key ?? "").filter(Boolean));
          if (!cur || score < cur.score) found.set(res.item.row.source, { row: res.item.row, score, keys });
          else for (const k of keys) cur.keys.add(k);
        }
      }
      return found;
    };
    if (!best.size) {
      const { phrase, words } = queryTerms(variable);
      best = search(phrase);
      if (![...best.values()].some(({ score }) => score <= MAX_SCORE)) best = search(words);
    }

    // Each hit's datatypes: the ones answering the query, else the source's first ones.
    const hitsFor = (source: string): DatatypeHit[] => {
      // Only the datatypes that passed every filter; those offering the resolution and
      // covering the dates first (a stable sort keeps the source's own order otherwise).
      const all = [...(bySource.get(source) ?? [])].sort((a, b) => resRankOf(a) - resRankOf(b) || timeRankOf(a) - timeRankOf(b));
      const viaOf = (d: { datatype: string }) =>
        (vocab.get(source) ?? [])
          .filter((v) => v.datatype === d.datatype && tagMatch(variable, namesOf(v.variable as StandardName)))
          // The entry whose names include the query itself first ("dew point" before "temperature").
          .sort((a, b) => Number(namesOf(b.variable as StandardName).includes(whole)) - Number(namesOf(a.variable as StandardName).includes(whole)))
          .slice(0, 2)
          .map((v) => ({ param: v.param, code: v.code, variable: v.variable, units: v.units }));
      const answering = all.filter((d) => textMatchStrict(variable, `${d.datatype} ${d.description}`) || viaOf(d).length > 0);
      const pick = (answering.length ? answering : all).slice(0, DATATYPES_PER_HIT);
      return pick.map((d) => {
        const via = viaOf(d);
        const period = d.period_end ? formatPeriod({ start: d.period_start ?? undefined, end: d.period_end }) : undefined;
        return { datatype: d.datatype, temporal_res: d.temporal_res, description: d.description, matched: answering.length > 0, ...(via.length ? { via } : {}), ...(period ? { period } : {}) };
      });
    };

    // Precision cutoff (MAX_SCORE): variable/synonym-anchored matches score ~0; weak
    // description-only fuzz (e.g. "usage"↔"usgs" in rich prose) scores ≥0.7. Fuse's
    // threshold doesn't filter these under `ignoreLocation`, so drop them explicitly.
    // Region order: the place itself, then a region containing it, then one inside it,
    // then global. With no region asked, global sources first: they answer for anywhere.
    const REGION_RANK = { exact: 0, covers: 1, part: 2, global: 3 } as const;
    const asked = normalizeText(variable);
    const ranked = [...best.values()]
      .filter(({ score }) => score <= MAX_SCORE)
      .map(({ row, score, keys }) => {
        const rel = rNorm ? (filterRegion ? regionRelation(rNorm, row.regions) : regionMatches(rNorm, row.regions) ? "covers" : null) : null;
        const regionRank = rNorm ? (rel ? REGION_RANK[rel] : 4) : regionRelation("global", row.regions) === "global" ? 0 : 1;
        const regionMatch = rel === "exact" || rel === "covers" || rel === "part";
        // Usable now: no key needed, the key is optional, or it is configured.
        const canCall = usable(row.source, row.requires_key);
        // Where the query's own term sits in the source's variables (earlier = its primary
        // measure), or Infinity when it matched only through a synonym. Synonym expansion
        // makes many sources score a perfect 0 ("discharge" → stage, streamflow), and the
        // tie then fell to alphabetical order.
        const at = row.variables.map(normalizeText).indexOf(asked);
        const hits = hitsFor(row.source);
        return {
          row, score, keys, regionMatch, regionRank, canCall, hits,
          // Some datatype answers the query itself (↳), not only the source's tags.
          answers: hits.some((h) => h.matched),
          resolutionRank: bestOf(row.source, resRankOf),
          periodRank: bestOf(row.source, timeRankOf),
          literal: at < 0 ? Infinity : at,
        };
      })
      // Sources covering the region first (then ones inside it, then global ones), then Fuse
      // relevance, then the literal term, then executable, then name.
      .sort(
        (a, b) =>
          // A region asked for filters and orders first; with none, global coverage only
          // breaks ties between equally good matches.
          (rNorm ? a.regionRank - b.regionRank : 0) ||
          // Offering the resolution asked for beats a finer or unrecorded one.
          a.resolutionRank - b.resolutionRank ||
          // Covering the dates asked for beats covering part of them or an unrecorded span.
          a.periodRank - b.periodRank ||
          // Scores within 0.01 are the same match (Fuse's field-length normalization
          // leaves differences in the 4th decimal between equally exact matches).
          Math.round(a.score * 100) - Math.round(b.score * 100) ||
          // A source with a datatype that answers the query before one listing only its main
          // datatypes (WaterOneFlow's generic GetValues once topped "air temperature in 1930").
          // With no region asked, a global source before a regional one: the question is
          // about anywhere (FMI, Finland only, once topped "air temperature in 1930").
          (rNorm ? 0 : a.regionRank - b.regionRank) ||
          Number(b.answers) - Number(a.answers) ||
          (a.literal === b.literal ? 0 : a.literal < b.literal ? -1 : 1) ||
          a.score - b.score ||
          Number(b.canCall) - Number(a.canCall) ||
          Number(b.row.executable) - Number(a.row.executable) ||
          a.row.source.localeCompare(b.row.source)
      )
      .slice(0, limit);


    return ranked.map(({ row, score, keys, regionMatch, hits }) => ({
      source: row.source,
      description: row.description,
      agency: row.agency,
      variables: row.variables,
      regions: row.regions,
      executable: row.executable,
      requiresKey: row.requires_key,
      score: Number(score.toFixed(3)),
      matched: [...keys, ...(regionMatch ? ["region"] : [])],
      datatypes: hits,
    }));
  }

  /** Confirmed-dead datatypes (active=false) are excluded — they don't exist as far as
   *  discovery is concerned, not just flagged. */
  /** Whether find's region filter knows this place (an alias, a containment entry, or a
   *  region some source is tagged with). An unknown one only ranks. */
  async regionKnown(region: string): Promise<boolean> {
    const { rows } = await this.pool.query<{ region: string }>(`SELECT DISTINCT unnest(regions) AS region FROM datasource WHERE active`);
    return knownRegion(region.toLowerCase().trim(), rows.map((r) => r.region));
  }

  /** Selector-vocabulary entries: active ones by default, optionally for one source/datatype. */
  async vocabulary(source?: string, datatype?: string, statuses: string[] = ["active"]): Promise<VocabInfo[]> {
    const { rows } = await this.pool.query<VocabInfo>(
      `SELECT source, datatype, param, variable, code, units, note, status FROM datatype_variable
        WHERE status = ANY($1) AND ($2::text IS NULL OR source = $2) AND ($3::text IS NULL OR datatype = $3)
        ORDER BY source, datatype, param, variable, code`,
      [statuses, source ?? null, datatype ?? null]
    );
    return rows;
  }

  async datatypes(source: string): Promise<DatatypeInfo[]> {
    const { rows } = await this.pool.query<DatatypeInfo>(
      `SELECT datatype, description, temporal_res, coverage, quirks,
              endpoint, http_method, response_format, doc_url, example, example_status, period_start, period_end, max_span, shape, dry_run, desc_source,
              spatial_query, granularity, produces, consumes, one_of
         FROM datasource_datatype WHERE source = $1 AND active ORDER BY position, datatype`,
      [source]
    );
    return rows;
  }

  /** Joins back to datasource_datatype so an inactive (confirmed-dead) datatype's params
   *  don't leak through here even though the rows themselves still exist in the DB. */
  async params(source: string, datatype: string): Promise<ParamInfo[]> {
    const { rows } = await this.pool.query<ParamInfo>(
      `SELECT p.name, p.required, p.value_type, p.allowed, p.units, p.example, p.note, p.pattern
         FROM datasource_param p
         JOIN datasource_datatype dt ON dt.source = p.source AND dt.datatype = p.datatype
        WHERE p.source = $1 AND p.datatype = $2 AND dt.active
        ORDER BY p.required DESC, p.name`,
      [source, datatype]
    );
    return rows;
  }

  async sourceStatus(source: string): Promise<SourceStatus | null> {
    const { rows } = await this.pool.query<SourceStatus>(
      "SELECT active, executable, requires_key, key_name FROM datasource WHERE source = $1",
      [source]
    );
    return rows[0] ?? null;
  }

  /**
   * What covers a region, without a variable ("what data do you have for Iowa?"): each source
   * whose regions relate to the place, with its main variables and the shapes of its data,
   * the place's own sources first, then larger regions containing it, then global ones.
   */
  async overview(region?: string): Promise<{ source: string; description: string; variables: string[]; shapes: string[]; relation: string }[]> {
    const { rows } = await this.pool.query<{ source: string; description: string; variables: string[]; regions: string[]; shapes: string[] }>(
      `SELECT d.source, d.description, d.variables, d.regions,
              COALESCE(array_remove(array_agg(DISTINCT dt.shape), NULL), '{}') AS shapes
         FROM datasource d LEFT JOIN datasource_datatype dt ON dt.source = d.source AND dt.active
        WHERE d.active GROUP BY d.source, d.description, d.variables, d.regions`
    );
    const r = region?.toLowerCase().trim();
    const RANK = { exact: 0, covers: 1, part: 2, global: 3 } as const;
    return rows
      .map((row) => ({ row, rel: r ? regionRelation(r, row.regions) : "global" }))
      .filter(({ rel }) => rel !== null)
      .sort((a, b) => RANK[a.rel!] - RANK[b.rel!] || a.row.source.localeCompare(b.row.source))
      .map(({ row, rel }) => ({ source: row.source, description: row.description, variables: row.variables, shapes: row.shapes, relation: rel! }));
  }

  /** An unknown source name, with the catalogued ones it most likely meant. */
  async unknownSource(source: string): Promise<string> {
    const { rows } = await this.pool.query<{ source: string }>(`SELECT source FROM datasource WHERE active ORDER BY source`);
    // A datatype name given as the source (source="daily-values"): say whose it is.
    const { rows: owners } = await this.pool.query<{ source: string }>(
      // The fuller source first (usgs before drought, whose iv/dv are copies of usgs's).
      `SELECT d.source FROM datasource_datatype d WHERE d.active AND lower(d.datatype) = lower($1)
        ORDER BY (SELECT count(*) FROM datasource_datatype x WHERE x.source = d.source AND x.active) DESC, d.source`,
      [source]
    );
    if (owners.length) {
      return (
        `'${source}' is a datatype, not a source (it belongs to ${owners.map((o) => `'${o.source}'`).join(", ")}): ` +
        `call with source='${owners[0].source}', datatype='${source}'.`
      );
    }
    const near = nearestNames(source, rows.map((r) => r.source));
    return (
      `Source '${source}' is not cataloged.${near.length ? ` Did you mean ${near.map((n) => `'${n}'`).join(" or ")}?` : ""} ` +
      `find_datasource(variable, region) lists the sources for a need.`
    );
  }

  /** An unknown datatype name: why, if the server deliberately doesn't offer it (retired,
   *  licensed-only), and the valid ones it most likely meant. */
  unknownDatatype(source: string, datatype: string, valid: string[]): string {
    const gone = notOffered(source, datatype);
    const near = nearestNames(datatype, valid);
    return (
      `Datatype '${datatype}' is not valid for '${source}'.` +
      (gone ? ` ${describeNotOffered(gone)}` : "") +
      (near.length ? ` Did you mean ${near.map((n) => `'${n}'`).join(" or ")}?` : "") +
      ` Valid: ${valid.join(", ") || "(none)"}.`
    );
  }

  /** Fail-closed validation for a retrieval request.
   *  Param values may be strings, numbers, booleans, or arrays (§ retrieve schema). */
  async validate(source: string, datatype: string, params: Record<string, unknown>): Promise<ValidationResult> {
    const status = await this.sourceStatus(source);
    if (!status || !status.active) return { ok: false, errors: [await this.unknownSource(source)] };
    const dtypes = await this.datatypes(source);
    const dtInfo = dtypes.find((d) => d.datatype === datatype);
    if (!dtInfo) return { ok: false, errors: [this.unknownDatatype(source, datatype, dtypes.map((d) => d.datatype))] };
    const spec = await this.params(source, datatype);

    // The shared checks (lib/validate.ts): required, unknown names, allowed values, patterns.
    // Selector vocabularies: which params pick a variable, and the codes' variables, for
    // the suggestions below.
    const vocab = await this.vocabulary(source, datatype, ["active", "unverified"]);
    const errors = validateParams(
      spec.map((p) => ({ name: p.name, required: p.required, allowed: p.allowed, pattern: p.pattern, example: p.example })),
      params,
      {
        what: `(${source}, ${datatype})`,
        describeCall: `describe_datasource(${source}, ${datatype})`,
        selectors: [...new Set(vocab.map((v) => v.param))],
        allowedHint: (param, wrong, allowed) => allowedHint(source, datatype, param, wrong, allowed, vocab),
        commaLists: true,
      }
    );
    // Dates that don't exist on the calendar are refused here, not sent (a vendor answers
    // them with something misleading, e.g. "end is before start" from a string compare).
    for (const p of spec) {
      const v = params[p.name];
      if (v === undefined || (p.value_type !== "date" && !timeRole({ name: p.name }))) continue;
      const bad = impossibleDate(v);
      if (bad) errors.push(`Param '${p.name}' has a date that doesn't exist (${bad}). Check the dates with the user before retrying.`);
    }
    // Either-or groups: a request must pick from each (exactly one, unless the group
    // allows several).
    errors.push(...groupErrors(dtInfo.one_of ?? [], params));
    return { ok: errors.length === 0, errors };
  }
}
