// The base map under make_map's view: tiles a client that draws views loads straight
// from a tile server, which this server neither runs nor reaches. HYDRO_MAP_TILES names one of
// the servers below, gives a URL template of another ({z}/{x}/{y}, with
// HYDRO_MAP_TILES_ATTRIBUTION for its credit), or is `none`, for the layers alone. The view's
// page may load images from the chosen server's origin and nothing else (MCP Apps' csp).

export interface Tiles {
  /** The setting's name, or "custom". */
  name: string;
  /** Leaflet's template: {z}/{x}/{y}, and {s} for a subdomain where the server has them. */
  url: string;
  attribution: string;
  /** The credit as the map shows it, a few characters; the whole of it on hover. */
  short: string;
  /** Its dark version, from the same server (so the page's one origin holds for both): the base
   *  and the labels over it. Without one, the view darkens the light tiles itself. */
  dark?: { url: string; labels?: string };
  maxZoom: number;
  /** The origins the page is allowed to load images from: the template's, `*.` for {s}. */
  origins: string[];
}

const PRESETS: Record<string, Omit<Tiles, "name" | "origins">> = {
  "esri-topo": {
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}",
    attribution: "Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ, TomTom, Intermap, iPC, USGS, FAO, NPS, NRCAN, GeoBase, Kadaster NL, Ordnance Survey, Esri Japan, METI, Esri China (Hong Kong), and the GIS User Community",
    short: "&copy; Esri",
    dark: {
      url: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
      labels: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
    },
    maxZoom: 19,
  },
  "esri-imagery": {
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    attribution: "Tiles &copy; Esri &mdash; Source: Esri, i-cubed, USDA, USGS, AEX, GeoEye, Getmapping, Aerogrid, IGN, IGP, UPR-EGP, and the GIS User Community",
    short: "&copy; Esri",
    // Imagery is dark enough as it is.
    dark: { url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}" },
    maxZoom: 19,
  },
  osm: {
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    short: "&copy; OpenStreetMap",
    maxZoom: 19,
  },
  "usgs-topo": {
    url: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}",
    attribution: 'Tiles courtesy of the <a href="https://usgs.gov/">U.S. Geological Survey</a>',
    short: "USGS",
    maxZoom: 16,
  },
  "usgs-imagery": {
    url: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer/tile/{z}/{y}/{x}",
    attribution: 'Tiles courtesy of the <a href="https://usgs.gov/">U.S. Geological Survey</a>',
    short: "USGS",
    maxZoom: 16,
  },
};

export const DEFAULT_TILES = "esri-topo";
export const TILE_NAMES = Object.keys(PRESETS);

/** The origin a template's tiles come from, with `*.` for a {s} subdomain. */
function originOf(url: string): string {
  const u = new URL(url.replace("{s}", "a").replace(/\{[a-z]+\}/gi, "0"));
  return url.includes("{s}.") ? `${u.protocol}//*.${u.host.split(".").slice(1).join(".")}` : u.origin;
}

/** The base map the setting names; null for none. A setting not understood is said in `problem`,
 *  and the default is used. Read at each call, as the other settings are. */
export function tiles(env: NodeJS.ProcessEnv = process.env): { tiles: Tiles | null; problem?: string } {
  const set = env.HYDRO_MAP_TILES?.trim() || DEFAULT_TILES;
  if (set.toLowerCase() === "none") return { tiles: null };
  const preset = PRESETS[set.toLowerCase()];
  if (preset) return { tiles: { name: set.toLowerCase(), ...preset, origins: [originOf(preset.url)] } };
  if (/^https:\/\/[^\s]+$/.test(set) && ["{z}", "{x}", "{y}"].every((p) => set.includes(p))) {
    try {
      return {
        tiles: (() => {
          const credit = env.HYDRO_MAP_TILES_ATTRIBUTION?.trim() || new URL(set.replace(/\{[a-z]+\}/gi, "0")).host;
          return { name: "custom", url: set, attribution: credit, short: credit.length > 24 ? new URL(set.replace(/\{[a-z]+\}/gi, "0")).host : credit, maxZoom: 19, origins: [originOf(set)] };
        })(),
      };
    } catch { /* below */ }
  }
  const fallback = PRESETS[DEFAULT_TILES];
  return {
    tiles: { name: DEFAULT_TILES, ...fallback, origins: [originOf(fallback.url)] },
    problem: `HYDRO_MAP_TILES '${set}' is not one of ${TILE_NAMES.join(", ")}, none, or an https URL template with {z}, {x} and {y}; the base map is ${DEFAULT_TILES}.`,
  };
}
