// Finding a geo op: searching the ops by task, saying what each takes and
// returns, and telling which op an id means. Pure functions over the op descriptors the
// service serves, so they are tested with no service running.
//
// The search is the gateway's (gateway/search.ts): keywords matched as whole phrases, then the
// rest of a group the filter names, then a few guesses, and beside those a ranking by the words
// a query shares with each op. The ops bring their own keywords and groups, written beside the
// op code (containers/geo-transform/src/ops/meta.mjs). A one-word keyword, an op's name, is also
// found misspelt.

import type { OpDescriptor } from "./ops-registry.ts";
import { searchFunctions, wordRanker, type Found, type SearchIndex } from "../gateway/search.ts";
import { nearestNames } from "../catalog/suggest.ts";

/** The ops in the order their keyword table lists them, with the index the search runs on.
 *  That order breaks ties in a search and orders the unfiltered list. */
export function geoIndex(ops: OpDescriptor[]): { ops: OpDescriptor[]; index: SearchIndex } {
  const rank = (o: OpDescriptor) => o.rank ?? Number.MAX_SAFE_INTEGER;
  const ordered = [...ops].sort((a, b) => rank(a) - rank(b));
  const keywords: SearchIndex["keywords"] = {};
  for (const o of ordered) keywords[o.id] = { group: o.group ?? OTHER, keywords: o.keywords ?? [] };
  return { ops: ordered, index: { keywords, groupOrder: [...new Set(ordered.map((o) => o.group ?? OTHER))], typos: true } };
}

/** Where an op with no group is listed. */
export const OTHER = "Other";

/** Search the ops by task: keyword matches best first, the rest of a named group, then guesses. */
export function searchOps(ops: OpDescriptor[], query: string, limit: number): Found<OpDescriptor> {
  const { ops: ordered, index } = geoIndex(ops);
  return searchFunctions(ordered, query, limit, index);
}

/** An op found for a task, and how: by a keyword of its own, as the rest of a group the filter
 *  names, as a guess from the words, or by the words it shares with the query. */
export interface FoundOp {
  op: OpDescriptor;
  match: "keyword" | "group" | "other" | "words";
  /** The keywords, the group or the words that matched. */
  matched: string[];
}

export interface FoundOps {
  /** Best first. */
  rows: FoundOp[];
  /** Guesses from the words left out by the cap. */
  moreOther: number;
}

/** What the word ranking reads of an op: its name, its summary and its keywords. */
const opText = (o: OpDescriptor): string => `${o.id.replace(/^gdal\./, "").replace(/[.-]/g, " ")}: ${o.summary} (${(o.keywords ?? []).join(", ")})`;

/** The most ops the word ranking adds that the keyword search did not find. */
export const WORDS_CAP = 5;
// How the rankings are put together (reciprocal rank fusion): an op's score is the sum, over the
// rankings it is in, of weight / (K + its place). A keyword of its own counts three times, a
// group or a guess from the words twice, and the word ranking once (its first twenty). Chosen
// on the four sets a change has been made for.
const K = 10, WEIGHT = { keyword: 3, group: 2, other: 2, words: 1 } as const, DEPTH = 20;

/**
 * Find ops for a task. Two rankings are put together: the keyword search (a keyword of the op's
 * own, found whole in the query), and the words the query shares with each op's name, summary
 * and keywords, the rarer the word the more it counts. Every op the keyword search finds is
 * returned, with at most WORDS_CAP more that only the words find, all best first. A caller that
 * names the op is answered by the keyword, which the words do not outvote; one that asks in its
 * own words ("my dem has pits in it") is answered by the words where they are the op's.
 */
export function findOps(ops: OpDescriptor[], query: string, limit: number): FoundOps {
  const { ops: ordered, index } = geoIndex(ops);
  const found = searchFunctions(ordered, query, limit, index);
  const lexical: FoundOp[] = [
    ...found.keyword.map((h) => ({ op: h.descriptor, match: "keyword" as const, matched: h.matched })),
    ...found.group.map((h) => ({ op: h.descriptor, match: "group" as const, matched: h.matched })),
    ...found.other.map((h) => ({ op: h.descriptor, match: "other" as const, matched: h.matched })),
  ];
  // A name asked for is all that was asked for.
  const asked = query.trim().toLowerCase();
  const named = ordered.some((o) => o.id.toLowerCase() === asked || o.id.toLowerCase().endsWith(`.${asked}`));
  if (named || !asked) return { rows: lexical, moreOther: found.moreOther };

  const score = new Map<string, number>();
  const add = (id: string, weight: number, place: number) => score.set(id, (score.get(id) ?? 0) + weight / (K + place));
  found.keyword.forEach((h, i) => add(h.descriptor.id, WEIGHT.keyword, i));
  [...found.group, ...found.other].forEach((h, i) => add(h.descriptor.id, WEIGHT.group, i));
  const rows = [...lexical];
  const have = new Set(rows.map((r) => r.op.id));

  const byWords = wordRanker(ordered.map(opText))(query).slice(0, DEPTH);
  byWords.forEach((w, i) => add(ordered[w.at].id, WEIGHT.words, i));
  for (const w of byWords.filter((w) => !have.has(ordered[w.at].id)).slice(0, WORDS_CAP)) {
    rows.push({ op: ordered[w.at], match: "words", matched: w.matched });
    have.add(ordered[w.at].id);
  }

  const place = new Map(ordered.map((o, i) => [o.id, i]));
  rows.sort((a, b) => score.get(b.op.id)! - score.get(a.op.id)! || place.get(a.op.id)! - place.get(b.op.id)!);
  return { rows, moreOther: found.moreOther };
}

/** What an op takes and gives, by kind: "raster → raster", "raster + vector → inline". */
export function flow(op: OpDescriptor): string {
  const takes = op.consumes?.kind ?? op.id.slice(0, op.id.indexOf("."));
  const gives = op.produces?.kind ?? (/^inline/.test(op.returns) ? "inline" : /^artifact/.test(op.returns) ? "picture" : op.returns.split(" ")[0]);
  return `${takes}${op.handleB ? ` + ${op.handleBKind ?? "a second input"}` : ""} → ${gives === "artifact" ? "picture" : gives}`;
}

export type Resolved =
  | { op: OpDescriptor }
  /** A name several ops have, one per namespace. */
  | { ambiguous: string[] }
  /** Not an op; the ids it most likely meant. */
  | { near: string[] };

const nameOf = (id: string): string => id.slice(id.indexOf(".") + 1);

/**
 * The op an id means. Its id, or a former one; the same in another letter case; or its name
 * without the namespace when one op has that name. A name two ops share ("reproject") is
 * settled by `kind`, the kind of the handle it is to run on, when that is known.
 */
export function resolveOp(ops: OpDescriptor[], id: string, kind?: string): Resolved {
  const asked = id.trim();
  const exact = ops.find((o) => o.id === asked) ?? ops.find((o) => o.aliases?.includes(asked));
  if (exact) return { op: exact };
  const lower = asked.toLowerCase();
  const cased = ops.filter((o) => o.id.toLowerCase() === lower || o.aliases?.some((a) => a.toLowerCase() === lower));
  if (cased.length === 1) return { op: cased[0] };
  // Raster ids are camelCase and the others kebab-case: either spelling of an id is that id
  // (raster.clip-to-polygon, vector.clipToPolygon).
  const fold = (s: string) => s.toLowerCase().replace(/[-_]/g, "");
  const spelt = ops.filter((o) => fold(o.id) === fold(asked) || o.aliases?.some((a) => fold(a) === fold(asked)));
  if (spelt.length === 1) return { op: spelt[0] };
  if (!asked.includes(".")) {
    const named = ops.filter((o) => fold(nameOf(o.id)) === fold(asked) || o.aliases?.some((a) => fold(nameOf(a)) === fold(asked)));
    if (named.length === 1) return { op: named[0] };
    if (named.length > 1) {
      const ofKind = named.filter((o) => o.id.startsWith(`${kind}.`));
      return ofKind.length === 1 ? { op: ofKind[0] } : { ambiguous: named.map((o) => o.id) };
    }
  }
  // The nearest ids, and the ids of the nearest names when the namespace was left out or is wrong.
  const ids = ops.map((o) => o.id);
  const byName = nearestNames(nameOf(asked), [...new Set(ids.map(nameOf))]).flatMap((n) => ids.filter((i) => nameOf(i) === n));
  return { near: [...new Set([...nearestNames(asked, ids), ...byName])].slice(0, 3) };
}

/** The refusal for an id that is no op, or that names several. */
export function unresolved(id: string, r: Exclude<Resolved, { op: OpDescriptor }>): string {
  if ("ambiguous" in r) return `'${id}' is the name of ${r.ambiguous.join(" and ")}. Say which.`;
  const meant = r.near.length ? ` Did you mean ${r.near.map((n) => `'${n}'`).join(" or ")}?` : "";
  return `'${id}' is not a geo op.${meant} list_geo_ops finds ops by task.`;
}
