// What the server deliberately doesn't offer: vendor endpoints the live sweep
// found retired, licensed-only or broken (sweep/specs: status retired | unsupported). Named in a
// search or a request, they get the reason and the replacement, so a client doesn't present
// something else as them (ERA5 as "MARS data") or keep retrying a retired datatype.

// The written specs only: this is read while the definitions load, and a spec kept in a
// definition has no retired or unsupported endpoint.
import { WRITTEN_DOMAINS as DOMAINS } from "../../sweep/specs/written.ts";

export interface NotOffered {
  source: string;
  datatype: string;
  status: "retired" | "unsupported";
  reason: string;
}

const LIST: NotOffered[] = DOMAINS.flatMap((d) =>
  d.sources.flatMap((s) =>
    s.endpoints
      .filter((ep) => ep.status === "retired" || ep.status === "unsupported")
      .map((ep) => ({ source: s.source, datatype: ep.datatype, status: ep.status as "retired" | "unsupported", reason: (ep.note ?? "").trim() }))
  )
);

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
// Name parts too generic to identify an endpoint on their own.
const GENERIC = new Set(["data", "get", "grib2", "country", "basin", "list", "site", "sites", "station", "stations", "single", "date", "object", "for", "a"]);

/** The not-offered entry for a source's datatype, if it is one. */
export function notOffered(source: string, datatype: string): NotOffered | null {
  return LIST.find((n) => n.source === source && n.datatype.toLowerCase() === datatype.toLowerCase()) ?? null;
}

/** Entries a free-text query names: the source (or its datatype's distinctive words) and the
 *  datatype together, e.g. "ECMWF MARS archive" → ecmwf/mars-data. */
export function notOfferedIn(query: string): NotOffered[] {
  const q = new Set(words(query));
  return LIST.filter((n) => {
    if (!q.has(n.source.toLowerCase())) return false;
    const key = words(n.datatype).filter((w) => !GENERIC.has(w));
    return key.length > 0 && key.every((w) => q.has(w));
  });
}

/** One line for a reply: what isn't offered and why (the sweep's note, shortened). */
export function describeNotOffered(n: NotOffered): string {
  const reason = n.reason.length > 220 ? `${n.reason.slice(0, 219).trimEnd()}…` : n.reason;
  return `${n.source} ${n.datatype} is not offered (${n.status}): ${reason}`;
}
