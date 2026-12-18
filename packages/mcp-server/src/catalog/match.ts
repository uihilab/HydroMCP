// Hydrology synonym expansion for find_datasource. Fuse.js (in catalog.find) does the
// fuzzy/typo/partial matching across a source's fields; what it can't do is bridge
// *semantic* synonyms — "streamflow" and "discharge" aren't textually similar. This
// expands a query with domain synonyms before it reaches Fuse, so natural phrasing
// ("streamflow", "rainfall", "solar radiation") reaches the catalog's canonical tags.

/** Normalize text for matching: lowercase, separators (_ - /) → spaces, collapse runs. */
export const normalizeText = (s: string): string =>
  s.toLowerCase().replace(/[_\-/]+/g, " ").replace(/\s+/g, " ").trim();
const norm = normalizeText;

// Any query term matching a member expands to the whole group. Normalized (spaces,
// not underscores) to match how catalog tags/descriptions read after norm().
const SYNONYM_GROUPS: string[][] = [
  // Flow and stage are different quantities (a rating curve relates them); one group made
  // "gage height" find every discharge source and the other way round.
  ["discharge", "streamflow", "stream flow", "river discharge", "flow"],
  ["stage", "gage height", "gauge height", "stream stage", "river stage", "water level"],
  // Not "radar": radar stations and reflectivity aren't precipitation (MRMS is found by its
  // "radar precipitation" tag and its name).
  ["precipitation", "rain", "rainfall", "precip"],
  ["temperature", "temp", "air temperature"],
  ["solar radiation", "irradiance", "radiation", "solar", "insolation", "shortwave"],
  ["humidity", "relative humidity"],
  ["evapotranspiration", "evaporation", "pet"],
  ["water quality", "contaminant"],
  ["groundwater", "well", "aquifer", "water table"],
  ["snow", "swe", "snow water equivalent", "snowpack"],
  ["soil moisture", "soil water"],
  ["wind", "wind speed", "wind direction"],
  ["flood", "flooding", "inundation", "flood warning"],
  ["drought", "aridity"],
  ["elevation", "terrain", "dem", "topography"],
  // Broader buckets that make bundled weather/hydrography/soil sources discoverable. A
  // source we can only tag as "weather" won't falsely surface for "precipitation" (distinct
  // groups) — it's an honest bucket when the exact variable isn't documented.
  // No "forecast": it made "flood forecast" find weather-forecast sources.
  ["weather", "meteorological", "meteorology", "nwp"],
  ["basin", "watershed", "catchment", "flowline", "drainage", "hydrography", "stream network", "subbasin"],
  ["surface water", "waterbody", "lake", "reservoir", "streamflow network"],
  ["soil", "soil properties", "soilgrids", "pedology"],
];

/** Canonical variable tag for a synonym group: its first member, underscored. */
const canonicalTag = (group: string[]): string => group[0].replace(/ /g, "_");

/**
 * Derive canonical variable tags from free text (a source's description, datatype keys,
 * and harvested datatype descriptions). Same vocabulary as {@link expandQuery}, so tagging
 * at seed time and query expansion at search time meet: text mentioning "streamflow" tags
 * `discharge`, and a query for "streamflow" expands to `discharge`. Best-effort — over-
 * tagging is bounded (only nudges ranking; the curated overlay overrides where precise).
 */
export function deriveVariables(text: string): string[] {
  const hay = ` ${norm(text)} `;
  const tags = new Set<string>();
  for (const group of SYNONYM_GROUPS) {
    if (group.some((m) => hay.includes(` ${norm(m)} `))) tags.add(canonicalTag(group));
  }
  return [...tags];
}

/** The synonyms of one term: every member of each group the term is a member of. */
const synonymsOf = (term: string): string[] => SYNONYM_GROUPS.filter((g) => g.includes(term)).flat();

/**
 * The search terms for a query, in two tiers:
 * - `phrase`: the whole query and its synonyms. "snow water equivalent" stays one term,
 *   so it can't match every source that mentions "water".
 * - `words`: each word of a multi-word query and its synonyms, used only when the phrase
 *   finds nothing ("reservoir storage" → "reservoir").
 * Synonyms come from whole terms only: "drainage" no longer pulls in "rain".
 */
export function queryTerms(query: string): { phrase: string[]; words: string[] } {
  const whole = norm(query);
  if (!whole) return { phrase: [], words: [] };
  const phrase = [...new Set([whole, ...synonymsOf(whole)])];
  const tokens = whole.split(" ").filter(Boolean);
  const words = tokens.length > 1 ? [...new Set(tokens.flatMap((t) => [t, ...synonymsOf(t)]))].filter((t) => !phrase.includes(t)) : [];
  return { phrase, words };
}

const STOPWORDS = new Set(["of", "the", "and", "in", "at", "for", "a", "an", "to", "by", "on"]);

// Words a caller (often a small model) adds around the variable that no source is tagged
// with: "streamflow data", "water quality samples". Left in, they fail the all-words match.
const FILLER = new Set([
  "data", "dataset", "datasets", "measurement", "measurements", "reading", "readings", "sample", "samples",
  "value", "values", "record", "records", "series", "time", "info", "information", "product", "products",
]);

/** The query without filler words ("water quality samples" → "water quality"); unchanged
 *  when it's nothing but filler ("samples"). */
export function stripFiller(query: string): string {
  const kept = norm(query).split(" ").filter((w) => w && !FILLER.has(w));
  return kept.length ? kept.join(" ") : norm(query);
}
/** Fold plurals so "boundaries" meets "boundary" and "lakes" meets "lake". */
const stem = (w: string): string =>
  w.length > 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w;
// Punctuation splits words too: "discharge," in a description is the word "discharge".
// A code's leading zeros don't matter: "huc8" is the datatype huc08.
const wordsOf = (s: string): string[] =>
  norm(s)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter(Boolean)
    .map((w) => w.replace(/^([a-z]+)0+(\d)/, "$1$2"))
    .map(stem);
/** Whether `needle`'s words appear, in order and adjacent, in `hay`. */
const hasRun = (hay: string[], needle: string[]): boolean =>
  needle.length > 0 && hay.some((_, i) => needle.every((w, j) => hay[i + j] === w));

/**
 * How a source's variable tags answer a query, on whole words (never substrings):
 * - "phrase": a tag contains the query, or one of its synonyms, as a run of words
 *   ("water temperature" in "water temperature"; "dew point" in "dew point temperature");
 * - "words": every word of a multi-word query, or a synonym of it, appears in the tags,
 *   across tags ("precipitation forcing" → "precipitation" + "meteorological forcing");
 * - null: neither. "water temperature" no longer matches a source that only has
 *   "air temperature".
 */
export function tagMatch(query: string, tags: string[]): "phrase" | "words" | null {
  const tagWords = tags.map(wordsOf);
  // The query's own words may sit inside a longer tag; a synonym must be the whole tag,
  // or "air temperature" (→ "temperature") would match "water temperature".
  const inTag = (term: string) => {
    const w = wordsOf(term);
    return tagWords.some((t) => hasRun(t, w));
  };
  const isTag = (term: string) => {
    const w = wordsOf(term).join(" ");
    return tagWords.some((t) => t.join(" ") === w);
  };
  const { phrase } = queryTerms(query);
  if (inTag(phrase[0] ?? "") || phrase.slice(1).some(isTag)) return "phrase";
  const qWords = wordsOf(query).filter((w) => !STOPWORDS.has(w));
  if (qWords.length > 1 && qWords.every((w) => inTag(w) || synonymsOf(w).some(isTag))) return "words";
  return null;
}

/** Whether free text (a datatype's name and description) answers a query: the query or
 *  one of its synonyms as a run of whole words, or, for a multi-word query, every word. */
export function textMatch(query: string, text: string): boolean {
  const hay = wordsOf(text);
  const has = (term: string) => hasRun(hay, wordsOf(term));
  const { phrase } = queryTerms(query);
  if (phrase.some(has)) return true;
  const qWords = wordsOf(query).filter((w) => !STOPWORDS.has(w));
  return qWords.length > 1 && qWords.every((w) => has(w) || synonymsOf(w).some(has));
}

/**
 * textMatch for a datatype's own name and description: a synonym that drops a word of the
 * query ("temperature" for "air temperature") doesn't count, so an ocean forecast's "sea
 * temperature" doesn't answer "air temperature".
 */
export function textMatchStrict(query: string, text: string): boolean {
  const hay = wordsOf(text);
  const has = (term: string) => hasRun(hay, wordsOf(term));
  const q = wordsOf(query);
  const { phrase } = queryTerms(query);
  const drops = (p: string) => {
    const w = wordsOf(p);
    return w.length < q.length && w.every((x) => q.includes(x));
  };
  if (phrase.filter((p) => !drops(p)).some(has)) return true;
  const qWords = q.filter((w) => !STOPWORDS.has(w));
  return qWords.length > 1 && qWords.every((w) => has(w) || synonymsOf(w).some(has));
}

/** Every term a query searches (phrase tier, then word tier). */
export function expandQuery(query: string): string[] {
  const { phrase, words } = queryTerms(query);
  return [...phrase, ...words];
}

/** Temporal resolutions as ISO-8601 durations: the defs spell them many ways ("hourly",
 *  "1h", "PT1H"), and find_datasource's resolution filter compared them as exact strings. */
const RESOLUTIONS: [RegExp, string][] = [
  [/^(pt1h|1 ?h|1 hour|hourly|60 ?min)$/, "PT1H"],
  [/^(p1d|1 ?d|daily|day|24 ?h)$/, "P1D"],
  [/^(p1m|monthly|month)$/, "P1M"],
  [/^(p1w|p7d|weekly|week|7 ?d)$/, "P1W"],
  [/^(p1y|yearly|annual|year)$/, "P1Y"],
  [/^(pt15m|15 ?min|15 minute|15 minutes)$/, "PT15M"],
  [/^(pt10m|10 ?min|10 minute|10 minutes)$/, "PT10M"],
  [/^(pt5m|5 ?min|5 minute|5 minutes)$/, "PT5M"],
  [/^(pt3h|3 ?h|3 hourly|3 hour)$/, "PT3H"],
  [/^(pt6h|6 ?h|6 hourly|6 hour)$/, "PT6H"],
  [/^(pt12h|12 ?h|12 hourly|12 hour)$/, "PT12H"],
  [/^(p10d|10 ?d|10 day|dekadal)$/, "P10D"],
];

/** An ISO-8601 duration in seconds (months as 30 days, years as 365), or null. */
export function resolutionSeconds(iso: string | null | undefined): number | null {
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(iso ?? "");
  if (!m || m.slice(1).every((x) => x === undefined)) return null;
  const [y, mo, w, d, h, mi, s] = m.slice(1).map((x) => Number(x ?? 0));
  return (((y * 365 + mo * 30 + w * 7 + d) * 24 + h) * 60 + mi) * 60 + s;
}

/** A resolution as its ISO-8601 duration ("daily" → "P1D"); unrecognized text is returned
 *  normalized but otherwise unchanged. */
export function normalizeResolution(res: string | null | undefined): string | null {
  if (!res) return null;
  const r = norm(res);
  return RESOLUTIONS.find(([re]) => re.test(r))?.[1] ?? res.trim();
}

// Region names that mean the same place. A query or a catalog region in one group matches
// the whole group, so "United States" finds sources tagged "US" and "England" finds "UK".
const REGION_GROUPS: string[][] = [
  ["us", "usa", "united states", "united states of america", "conus", "america"],
  ["uk", "united kingdom", "great britain", "britain", "england", "scotland", "wales", "northern ireland"],
  ["global", "world", "worldwide", "globe"],
  ["europe", "eu", "european union"],
  ["nl", "netherlands", "holland"],
  ["de", "germany", "deutschland"],
  ["es", "spain", "españa"],
  ["it", "italy", "italia"],
  ["fr", "france"],
  ["no", "norway"],
  ["se", "sweden"],
  ["fi", "finland"],
  ["au", "australia"],
  ["kr", "korea", "south korea"],
  ["jp", "japan"],
  ["cn", "china"],
  ["in", "india"],
  ["th", "thailand"],
  ["id", "indonesia"],
  ["br", "brazil"],
  ["ar", "argentina"],
  ["co", "colombia"],
];

const regionGroup = (r: string): string[] => REGION_GROUPS.find((g) => g.includes(r)) ?? [r];

// --- Region containment (find_datasource's region filter) -----------------------------
// A place and the larger regions it sits in, so "Iowa" keeps sources tagged "US" and
// "Sweden" keeps ones tagged "Nordic" or "Europe". Names are normalized; each resolves
// through REGION_GROUPS to its group's first name.

const US_STATES = [
  "alabama", "alaska", "arizona", "arkansas", "california", "colorado", "connecticut", "delaware", "florida", "georgia",
  "hawaii", "idaho", "illinois", "indiana", "iowa", "kansas", "kentucky", "louisiana", "maine", "maryland",
  "massachusetts", "michigan", "minnesota", "mississippi", "missouri", "montana", "nebraska", "nevada", "new hampshire",
  "new jersey", "new mexico", "new york", "north carolina", "north dakota", "ohio", "oklahoma", "oregon", "pennsylvania",
  "rhode island", "south carolina", "south dakota", "tennessee", "texas", "utah", "vermont", "virginia", "washington",
  "west virginia", "wisconsin", "wyoming", "district of columbia", "puerto rico",
];
const AUSTRALIAN_STATES = [
  "queensland", "new south wales", "victoria", "tasmania", "south australia", "western australia",
  "northern territory", "australian capital territory",
];

const PARENTS: Record<string, string[]> = {
  ...Object.fromEntries(US_STATES.map((s) => [s, ["us"]])),
  ...Object.fromEntries(AUSTRALIAN_STATES.map((s) => [s, ["au"]])),
  us: ["north america"],
  // Informal US regions, as a caller names them.
  midwest: ["us"],
  "pacific northwest": ["us"],
  "great plains": ["us"],
  southwest: ["us"],
  southeast: ["us"],
  northeast: ["us"],
  "new england": ["us"],
  "gulf coast": ["us"],
  "great lakes": ["us"],
  canada: ["north america"],
  mexico: ["north america", "latin america"],
  uk: ["europe"],
  nl: ["europe"],
  de: ["europe"],
  es: ["europe"],
  "canary islands": ["es"],
  "balearic islands": ["es"],
  it: ["europe"],
  fr: ["europe"],
  no: ["nordic"],
  se: ["nordic"],
  fi: ["nordic"],
  denmark: ["nordic"],
  iceland: ["nordic"],
  nordic: ["europe"],
  br: ["south america"],
  ar: ["south america"],
  co: ["south america"],
  chile: ["south america"],
  uruguay: ["south america"],
  paraguay: ["south america"],
  bolivia: ["south america"],
  peru: ["south america"],
  ecuador: ["south america"],
  venezuela: ["south america"],
  "south america": ["latin america"],
  jp: ["east asia"],
  kr: ["east asia"],
  cn: ["east asia"],
  "east asia": ["asia"],
  in: ["south asia"],
  "south asia": ["asia"],
  th: ["southeast asia"],
  id: ["southeast asia"],
  "southeast asia": ["asia"],
  au: ["oceania"],
  // Countries by region, so a country name filters instead of only ranking.
  ...Object.fromEntries(["kenya","ethiopia","nigeria","ghana","tanzania","uganda","rwanda","south africa","egypt","morocco","algeria","tunisia","senegal","mali","niger","chad","sudan","south sudan","somalia","zambia","zimbabwe","malawi","mozambique","madagascar","botswana","namibia","angola","cameroon","ivory coast","burkina faso","benin","togo","democratic republic of the congo","congo","gabon","liberia","sierra leone","guinea","mauritania","eritrea","djibouti","burundi","lesotho","eswatini","libya"].map((c) => [c, ["africa"]])),
  ...Object.fromEntries(["poland","austria","switzerland","belgium","portugal","greece","ireland","czech republic","czechia","slovakia","hungary","romania","bulgaria","croatia","serbia","slovenia","bosnia","albania","north macedonia","ukraine","belarus","moldova","lithuania","latvia","estonia","luxembourg","malta","cyprus"].map((c) => [c, ["europe"]])),
  ...Object.fromEntries(["pakistan","bangladesh","nepal","sri lanka","bhutan","afghanistan","maldives"].map((c) => [c, ["south asia"]])),
  ...Object.fromEntries(["vietnam","philippines","malaysia","cambodia","laos","myanmar","singapore","brunei","timor-leste"].map((c) => [c, ["southeast asia"]])),
  ...Object.fromEntries(["taiwan","mongolia","north korea","hong kong"].map((c) => [c, ["east asia"]])),
  ...Object.fromEntries(["turkey","iran","iraq","saudi arabia","israel","jordan","syria","lebanon","yemen","oman","united arab emirates","qatar","kuwait","bahrain"].map((c) => [c, ["middle east"]])),
  ...Object.fromEntries(["kazakhstan","uzbekistan","turkmenistan","kyrgyzstan","tajikistan"].map((c) => [c, ["central asia"]])),
  ...Object.fromEntries(["guatemala","honduras","el salvador","nicaragua","costa rica","panama","belize","cuba","haiti","dominican republic","jamaica"].map((c) => [c, ["central america"]])),
  ...Object.fromEntries(["new zealand","fiji","papua new guinea","samoa","tonga","vanuatu","solomon islands"].map((c) => [c, ["oceania"]])),
  "middle east": ["asia"],
  "central asia": ["asia"],
  "central america": ["latin america", "north america"],
  russia: ["europe", "asia"],
};
// Names REGION_GROUPS doesn't alias yet but PARENTS uses.
REGION_GROUPS.push(["nordic", "nordics", "scandinavia"]);

const canonicalRegion = (name: string): string => regionGroup(norm(name))[0];

/** A region and every larger region containing it (canonical names). */
function withAncestors(region: string): Set<string> {
  const out = new Set<string>();
  const stack = [canonicalRegion(region)];
  while (stack.length) {
    const r = stack.pop()!;
    if (out.has(r)) continue;
    out.add(r);
    stack.push(...(PARENTS[r] ?? []).map(canonicalRegion));
  }
  return out;
}

const GLOBAL = new Set(["global", "quasi global"]);

/** Whether this is a place the region filter knows (an alias, a containment entry, or a
 *  region some source is tagged with). An unknown place ranks instead of filtering. */
export function knownRegion(query: string, tagged: Iterable<string> = []): boolean {
  const parts = norm(query).split(/\s*,\s*/).filter(Boolean);
  const tags = new Set([...tagged].map(canonicalRegion));
  return parts.some((p) => {
    const c = canonicalRegion(p);
    return REGION_GROUPS.some((g) => g.includes(p)) || c in PARENTS || Object.values(PARENTS).flat().includes(c) || tags.has(c);
  });
}

/**
 * How a source's regions relate to the region asked for:
 * - "exact": a source region is the place itself (or an alias of it);
 * - "covers": a source region contains it (US for Iowa);
 * - "part": a source region lies inside it (Germany for Europe);
 * - "global": the source is tagged global;
 * - null: none of these, so the region filter drops the source.
 * A query like "Iowa, United States" is judged by its best-matching part.
 */
export type RegionRelation = "exact" | "covers" | "part" | "global";
export function regionRelation(query: string, regions: string[]): RegionRelation | null {
  const parts = norm(query).split(/\s*,\s*/).filter(Boolean);
  let best: RegionRelation | null = null;
  const rank = { exact: 0, covers: 1, part: 2, global: 3 } as const;
  for (const p of parts) {
    const q = canonicalRegion(p);
    const qUp = withAncestors(p);
    for (const r of regions) {
      const rc = canonicalRegion(r);
      const rel = GLOBAL.has(rc) ? "global" : rc === q ? "exact" : qUp.has(rc) ? "covers" : withAncestors(r).has(q) ? "part" : null;
      if (rel && (best === null || rank[rel] < rank[best])) best = rel;
    }
  }
  return best;
}

/**
 * Whether a query region names one of a source's regions. Whole names only: the old
 * substring test matched "united states" against Italy's "IT" and Spain's "ES". Two-letter
 * codes must match exactly (after aliasing); longer names may also appear as whole words
 * in a longer query ("Iowa, United States").
 */
export function regionMatches(query: string, regions: string[]): boolean {
  const q = norm(query);
  if (!q) return false;
  const qNames = new Set(regionGroup(q));
  for (const region of regions) {
    const r = norm(region);
    if (!r) continue;
    const rNames = regionGroup(r);
    if (rNames.some((n) => qNames.has(n))) return true;
    const words = ` ${q} `;
    if (rNames.some((n) => n.length > 2 && words.includes(` ${n} `))) return true;
  }
  return false;
}
