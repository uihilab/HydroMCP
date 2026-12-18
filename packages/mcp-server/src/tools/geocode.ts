// geocode — the missing entry point for spatial workflows. Turns a place name
// ("southwest Louisiana", "Lake Charles, LA") into a geographic bounding box + centroid
// in EPSG:4326, so the agent can drive spatial site-discovery params (e.g. USGS
// site-information `bBox`) instead of defaulting to a single hard-coded lat/lon point.
//
// Backed by OpenStreetMap Nominatim (free, no key). Nominatim asks for a descriptive
// User-Agent — the server installs a default global one (lib/fetch-ua.ts) — and rate-
// limits to ~1 req/s, which is fine for interactive use. It's a stateless lookup, so
// (like find_datasource) it produces no artifact and logs no provenance.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerContext } from "../context.ts";
import { textReply, errorReply, type ToolReply } from "../lib/tool-io.ts";

const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";

/** One geocoded candidate: bbox as [W,S,E,N] and centroid, both EPSG:4326. */
export interface GeocodeHit {
  name: string;
  /** [west, south, east, north] — lon/lat, EPSG:4326. */
  bbox: [number, number, number, number];
  /** Centroid { lat, lon }, EPSG:4326. */
  centroid: { lat: number; lon: number };
  type?: string;
}

interface NominatimRow {
  lat: string;
  lon: string;
  display_name: string;
  // Nominatim order is [south, north, west, east] (strings).
  boundingbox: [string, string, string, string];
  type?: string;
  addresstype?: string;
}

/** Resolve a place name to bounding boxes (best match first). Throws on transport error. */
export async function geocode(place: string, limit = 1, countrycodes?: string): Promise<GeocodeHit[]> {
  const url = new URL(NOMINATIM_URL);
  url.searchParams.set("q", place);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("limit", String(Math.max(1, Math.min(limit, 10))));
  if (countrycodes) url.searchParams.set("countrycodes", countrycodes);

  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`Nominatim ${res.status} ${res.statusText}`);
  const rows = (await res.json()) as NominatimRow[];

  return rows.map((r) => {
    const [south, north, west, east] = r.boundingbox.map(Number);
    return {
      name: r.display_name,
      bbox: [west, south, east, north] as [number, number, number, number],
      centroid: { lat: Number(r.lat), lon: Number(r.lon) },
      type: r.addresstype ?? r.type,
    };
  });
}

export function registerGeocode(server: McpServer, _ctx: ServerContext): void {
  server.registerTool(
    "geocode",
    {
      title: "Geocode a place to a bounding box",
      description:
        "Resolve a place name to a geographic bounding box + centroid (EPSG:4326). Use this to turn " +
        "a place like 'southwest Louisiana' or 'Lake Charles, LA' into a bbox for spatial bounding-box " +
        "queries — instead of guessing a single lat/lon point. `bbox` is returned as [W,S,E,N] " +
        "(west,south,east,north) lon/lat EPSG:4326 values.",
      inputSchema: {
        place: z.string().describe("Place name, e.g. 'southwest Louisiana', 'Lake Charles, LA', 'Iowa'."),
        limit: z.number().int().min(1).max(10).default(1).describe("Max candidates to return (best first)."),
        countrycodes: z.string().optional().describe("Comma-separated ISO country codes to constrain results, e.g. 'us'."),
      },
    },
    async (a): Promise<ToolReply> => {
      let hits: GeocodeHit[];
      try {
        hits = await geocode(a.place, a.limit, a.countrycodes);
      } catch (e) {
        return errorReply(`Geocoding failed: ${(e as Error).message}`);
      }
      if (hits.length === 0) {
        return textReply(`No place matched '${a.place}'. Try a more specific name or add a region/country.`, {
          place: a.place,
          hits: [],
        });
      }
      const text = hits
        .map((h) => `  ${h.name}${h.type ? ` [${h.type}]` : ""}\n    bbox [W,S,E,N]: [${h.bbox.join(", ")}]  centroid: ${h.centroid.lat}, ${h.centroid.lon}`)
        .join("\n");
      return textReply(`Geocoded '${a.place}' (EPSG:4326, best first):\n${text}`, { place: a.place, hits: hits as unknown[] });
    }
  );
}
