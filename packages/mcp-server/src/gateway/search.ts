// Search for list_analysis_functions, in tiers.
//
// Keyword matches: a function whose keywords (keywords.ts) appear in the query as whole words,
// after light stemming, so "trends" finds the trend keyword and "et" no longer matches
// inside "return period". A method's name is a keyword of its own ("kolmogorov", "hargreaves");
// no other single word matches alone. Ranked by how much of the query the matched words cover,
// each word weighted by its rarity among the functions, so "hargreaves evapotranspiration" puts
// Hargreaves ahead of the four other evapotranspiration methods; ties go in keywords.ts order,
// which puts the standard method first. A query that is a function's id or name finds it first.
//
// The group: a filter of one or two words that name a group ("tests", "rainfall") also brings
// the rest of that group.
//
// Other possible matches: functions that share at least half the query's words with their
// keywords, or with their summary where the word is a rarer one, counting a keyword word spelled
// one or two letters apart ("kendal", "gumbell"). Shown last and capped: they are guesses.

import { KEYWORDS, GROUP_ORDER, type Keyed } from "./keywords.ts";

/** What is searched: anything with an id and a one-line summary (an analysis function, a geo op). */
export interface Searchable {
  id: string;
  summary: string;
}

/** The keywords and group of each id, and the order groups are listed in. The analysis
 *  functions' are in keywords.ts; the geo ops bring their own. */
export interface SearchIndex {
  keywords: Record<string, Keyed>;
  groupOrder: string[];
  /** A keyword of one word also matches a word no keyword has that is a letter or two off it
   *  ("mosiac" for "mosaic"). Such a match counts half and comes after any keyword found as
   *  written. The geo ops set it: their one-word keywords are op names, which a
   *  long query misspells without the rest of it being a guess's worth. */
  typos?: boolean;
}

const ANALYSIS: SearchIndex = { keywords: KEYWORDS, groupOrder: GROUP_ORDER };

/** At most this many other matches are shown. */
export const OTHER_CAP = 5;

const STOP = new Set(
  ("a all an and any are as at be between by can do does each every for from get has have how i if in into is it its " +
    "me my need of on or our over per please should some than that the their them there this to under using v vs versus " +
    "want we what when which will with within without would you your").split(" ")
);

/** Light stemming, so both sides of a match meet: plurals, -ing, -ed, a final e, a doubled final
 *  consonant (fitted, modelled), and British -ise (summarise). */
export function stem(w: string): string {
  if (w.length <= 3 || /\d/.test(w)) return w;
  if (w.endsWith("yses")) return w.slice(0, -2) + "is"; // analyses → analysis
  w = w.replace(/is(e|es|ed|ing|ation|ations)$/, "iz$1");
  if (w.endsWith("ies") && w.length > 4) w = w.slice(0, -3) + "y";
  else if (w.endsWith("sses")) w = w.slice(0, -2);
  else if (w.endsWith("s") && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  if (w.endsWith("ing") && w.length > 5) w = w.slice(0, -3);
  else if (w.endsWith("ed") && w.length > 4) w = w.slice(0, -2);
  if (w.endsWith("e") && w.length > 4) w = w.slice(0, -1);
  if (w.length > 3 && /([b-df-hj-np-rt-z])\1$/.test(w)) w = w.slice(0, -1);
  return w;
}

/** Lowercase words, camelCase and separators split, possessive 's dropped, "Q 95" joined. */
export function words(s: string): string[] {
  return s
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/['’]s\b/g, "")
    .replace(/\bq\s+(\d)/g, "q$1")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const stems = (s: string): string[] => words(s).map(stem);
const content = (ws: string[]): string[] => ws.filter((w) => !STOP.has(w));

/** True when `phrase` occurs in `seq` as consecutive words. */
function occurs(seq: string[], phrase: string[]): boolean {
  if (!phrase.length || phrase.length > seq.length) return false;
  outer: for (let i = 0; i + phrase.length <= seq.length; i++) {
    for (let j = 0; j < phrase.length; j++) if (seq[i + j] !== phrase[j]) continue outer;
    return true;
  }
  return false;
}

/** Edit distance, two neighbouring letters swapped counting as one edit ("mosiac"), stopping
 *  early once past `max`. */
function within(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let before: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], before[j - 2] + 1);
      low = Math.min(low, cur[j]);
    }
    if (low > max) return false;
    before = prev;
    prev = cur;
  }
  return prev[b.length] <= max;
}

interface Doc<D extends Searchable> {
  d: D;
  /** Where keywords.ts lists it: ties go in this order. */
  at: number;
  group?: string;
  /** Each keyword as written, with its stems and its stems without stopwords. */
  phrases: { text: string; all: string[]; bare: string[] }[];
  /** The words of its keywords and of its name. */
  keywordWords: Set<string>;
  summaryWords: Set<string>;
}

export interface Hit<D extends Searchable = Searchable> {
  descriptor: D;
  /** The keywords, the group or the words of the query that matched. */
  matched: string[];
}

export interface Found<D extends Searchable = Searchable> {
  keyword: Hit<D>[];
  /** The rest of a group the filter names. */
  group: Hit<D>[];
  other: Hit<D>[];
  /** Other possible matches left out by the cap. */
  moreOther: number;
}

function docOf<D extends Searchable>(d: D, index: SearchIndex, order: string[]): Doc<D> {
  const texts = index.keywords[d.id]?.keywords ?? [];
  const phrases = texts.map((text) => {
    const all = stems(text);
    return { text, all, bare: content(all) };
  });
  const at = order.indexOf(d.id);
  return {
    d,
    at: at < 0 ? order.length : at,
    group: index.keywords[d.id]?.group,
    phrases,
    // The name's words help a guess, not a keyword match: "discharge" alone is no keyword.
    keywordWords: new Set([...phrases.flatMap((p) => p.bare), ...content(stems(d.id.slice(d.id.lastIndexOf(".") + 1)))]),
    summaryWords: new Set(content(stems(d.summary))),
  };
}

/** How rare each word is among the functions: ln(1 + N/df). */
function rarity(sets: Set<string>[]): (w: string) => number {
  const df = new Map<string, number>();
  for (const s of sets) for (const w of s) df.set(w, (df.get(w) ?? 0) + 1);
  return (w) => Math.log(1 + sets.length / (df.get(w) ?? sets.length));
}

/** The groups a few words name: every word of them is in the group's name. A filter names a
 *  group in one or two words ("tests", "rainfall"). */
export function groupsNamed(query: string, groups: string[] = GROUP_ORDER, most = 2): string[] {
  const q = content(stems(query));
  if (!q.length || q.length > most) return [];
  return groups.filter((g) => {
    const name = stems(g);
    return q.every((w) => name.includes(w));
  });
}

/** Search the functions: keyword matches best first, the rest of a named group, then up to
 *  OTHER_CAP other possible matches. */
export function searchFunctions<D extends Searchable>(descriptors: D[], query: string, limit: number, index: SearchIndex = ANALYSIS): Found<D> {
  const order = Object.keys(index.keywords);
  const docs = descriptors.map((d) => docOf(d, index, order));
  const raw = words(query);
  const all = raw.map(stem);
  const bare = content(all);
  const q = bare.length ? bare : all;
  if (!q.length) return { keyword: [], group: [], other: [], moreOther: 0 };
  // A matched word is reported as the caller wrote it, not as its stem.
  const asWritten = new Map(all.map((s, i) => [s, raw[i]]));
  const kwRare = rarity(docs.map((doc) => doc.keywordWords));
  const vocabulary = new Set(docs.flatMap((doc) => [...doc.keywordWords]));
  const byOrder = (a: { doc: Doc<D> }, b: { doc: Doc<D> }) => a.doc.at - b.doc.at || a.doc.d.id.localeCompare(b.doc.d.id);

  // ---- keyword matches ----
  // A query that is a function's id or name ("stats.MK", "frequency") finds it first. A name
  // inside a longer query is not a keyword: "flood frequency analysis" is not stats.frequency.
  const asked = query.trim().toLowerCase();
  const keyword: { doc: Doc<D>; matched: string[]; score: number; whole: boolean }[] = [];
  for (const doc of docs) {
    const id = doc.d.id.toLowerCase();
    if (asked === id || id.endsWith(`.${asked}`) || id.endsWith(`:${asked}`)) {
      keyword.push({ doc, matched: [doc.d.id.slice(doc.d.id.lastIndexOf(".") + 1)], score: Infinity, whole: true });
      continue;
    }
    const covered = new Set<string>();
    const misspelt = new Set<string>();
    const matched: string[] = [];
    for (const p of doc.phrases) {
      if (occurs(all, p.all) || (p.bare.length && occurs(bare, p.bare))) {
        matched.push(p.text);
        for (const w of p.bare) if (q.includes(w)) covered.add(w);
      } else if (index.typos && p.bare.length === 1 && p.bare[0].length >= 5 && q.some((w) => w.length >= 5 && !vocabulary.has(w) && within(w, p.bare[0], w.length >= 8 ? 2 : 1))) {
        matched.push(p.text);
        misspelt.add(p.bare[0]);
      }
    }
    if (!covered.size && !misspelt.size) continue;
    const score = [...covered].reduce((a, w) => a + kwRare(w), 0) + [...misspelt].reduce((a, w) => a + kwRare(w) / 2, 0);
    keyword.push({ doc, matched, score, whole: covered.size > 0 });
  }
  // A keyword found as written comes before any found only misspelt.
  keyword.sort((a, b) => Number(b.whole) - Number(a.whole) || b.score - a.score || byOrder(a, b));
  const shown = keyword.slice(0, limit);
  // A name asked for is all that was asked for.
  if (shown[0]?.score === Infinity) {
    return { keyword: shown.filter((h) => h.score === Infinity).map((h) => ({ descriptor: h.doc.d, matched: h.matched })), group: [], other: [], moreOther: 0 };
  }
  const taken = new Set(shown.map((h) => h.doc.d.id));

  // ---- the rest of a group the filter names ----
  const named = groupsNamed(query, index.groupOrder);
  const group = docs
    .filter((doc) => doc.group && named.includes(doc.group) && !taken.has(doc.d.id))
    .map((doc) => ({ doc, matched: [`group ${doc.group}`] }))
    .sort((a, b) => index.groupOrder.indexOf(a.doc.group!) - index.groupOrder.indexOf(b.doc.group!) || byOrder(a, b))
    .slice(0, Math.max(0, limit - shown.length));
  for (const h of group) taken.add(h.doc.d.id);

  // ---- other possible matches ----
  // Words in many summaries ("series", "values") say nothing about which function is meant.
  const sumRare = rarity(docs.map((doc) => doc.summaryWords));
  const common = Math.log(1 + 8); // a word in more than an eighth of the summaries
  const other: { doc: Doc<D>; matched: string[]; score: number }[] = [];
  for (const doc of docs) {
    if (taken.has(doc.d.id)) continue;
    let score = 0;
    const matched: string[] = [];
    for (const w of q) {
      if (w.length < 3) continue;
      if (doc.keywordWords.has(w) || (doc.summaryWords.has(w) && sumRare(w) > common)) {
        score += doc.keywordWords.has(w) ? kwRare(w) : sumRare(w);
        matched.push(asWritten.get(w) ?? w);
      } else if (w.length >= 5 && !vocabulary.has(w)) {
        // A misspelling of one of this function's keyword words.
        const max = w.length >= 8 ? 2 : 1;
        const near = [...doc.keywordWords].find((k) => k.length >= 4 && within(w, k, max));
        if (near) {
          score += kwRare(near);
          matched.push(asWritten.get(w) ?? w);
        }
      }
    }
    // A guess has to account for at least half of what was asked.
    if (score > 0 && 2 * matched.length >= q.length) other.push({ doc, matched, score });
  }
  other.sort((a, b) => b.score - a.score || byOrder(a, b));
  const room = Math.min(OTHER_CAP, Math.max(0, limit - shown.length - group.length));

  const hit = ({ doc, matched }: { doc: Doc<D>; matched: string[] }): Hit<D> => ({ descriptor: doc.d, matched: [...new Set(matched)] });
  return { keyword: shown.map(hit), group: group.map(hit), other: other.slice(0, room).map(hit), moreOther: Math.max(0, other.length - room) };
}

// What the word ranking leaves out, beyond the keyword search's filler. The keyword search
// matches phrases somebody wrote, so a stray "where" or "15" cannot match there; the word ranking
// matches any word a text has, and "where" found the vector filters (their summaries name a WHERE
// clause), "does" an op with "does" in its summary, and the "15" and "m" of "taller than 15 m" a
// mask with "above 500 m" in its example. These are words of asking and of speech, not of a task.
const FILLER = new Set(
  [...STOP].concat(
    ("about again also although am another aren been being both but ca could did didn doesn doing don done either else etc ever " +
      "go goes going gone got had he her here him his however im isn ive just let lets like look looking looks maybe might must " +
      "nor not now off other others out own quite really run runs see seem seems shall she so still such then these they " +
      "thing things those though too try trying up us very was way were where while who whom whose why wo yes yet").split(" ")
  )
);

/** The words the word ranking reads of a text or a query, stemmed: no filler, no small number
 *  (a quantity: "15", "100"; a longer one may be a code, "4326"), and no single letter after a
 *  number (a unit: "30 m"; a letter elsewhere may be a name, "t test"). */
function rankable(s: string): { stem: string; raw: string }[] {
  const raw = words(s.replace(/\b(\w+)n['’]t\b/g, "$1"));
  return raw
    .filter((w, i) => !FILLER.has(w) && !/^\d{1,3}$/.test(w) && !(w.length === 1 && /^\d+$/.test(raw[i - 1] ?? "")))
    .map((w) => ({ stem: stem(w), raw: w }))
    .filter((w) => !FILLER.has(w.stem));
}

/**
 * A ranking of texts by the words they share with a query (BM25): every word of the query that a
 * text has counts, the rarer the word among the texts the more, and a long text's words a little
 * less. Words are stemmed and filler dropped (more of it than the keyword search drops: see
 * FILLER). It asks less than the keyword search does (no phrase has to be there whole), so it
 * finds a task asked for in other words, and it ranks rather than answers: something always
 * comes first.
 *
 * Returns, for a query, the texts' places best first with the query's words each has; texts
 * sharing no word are left out.
 */
export function wordRanker(texts: string[]): (query: string) => { at: number; matched: string[] }[] {
  const docs = texts.map((t) => rankable(t).map((w) => w.stem));
  const counts = docs.map((d) => {
    const c = new Map<string, number>();
    for (const w of d) c.set(w, (c.get(w) ?? 0) + 1);
    return c;
  });
  const df = new Map<string, number>();
  for (const c of counts) for (const w of c.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  const mean = docs.reduce((s, d) => s + d.length, 0) / (docs.length || 1);
  const K1 = 1.2, B = 0.75;
  return (query) => {
    // Each word once, reported as the caller wrote it.
    const q = new Map(rankable(query).map((w) => [w.stem, w.raw]));
    return counts
      .map((c, at) => {
        let score = 0;
        const matched: string[] = [];
        for (const [w, written] of q) {
          const f = c.get(w);
          if (!f) continue;
          const n = df.get(w)!;
          score += (Math.log(1 + (docs.length - n + 0.5) / (n + 0.5)) * f * (K1 + 1)) / (f + K1 * (1 - B + B * (docs[at].length / mean)));
          matched.push(written);
        }
        return { at, score, matched };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.at - b.at)
      .map(({ at, matched }) => ({ at, matched }));
  };
}
