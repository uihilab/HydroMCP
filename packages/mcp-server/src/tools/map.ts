// make_map: stored rasters and vectors on a map. Every client gets the layers drawn as
// a PNG; one that draws views (MCP Apps) also shows ui://hydromcp/map.html, a Leaflet map of
// them on a base map's tiles, with the value under the pointer and each feature's properties.
// The view reads each layer by calling make_map again with `part` (not described, as check_job's
// `poll`), so the pictures and features never pass through the model's context.

import { readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { HandleDescriptor } from "@hydromcp/workspace-store";
import type { ServerContext } from "../context.ts";
import { callContainer, containerUrl, failureText } from "../geo/remote.ts";
import { boundsOf, figure, mapPngs, VECTOR_COLOURS, type MapLayer } from "../map/picture.ts";
import { tiles } from "../map/tiles.ts";
import { errorReply, textReply, type ReplyContent, type ToolReply } from "../lib/tool-io.ts";
import { drawsViews, extAppsBundle } from "./jobs.ts";

export const MAP_VIEW = "ui://hydromcp/map.html";

const RAMP_NAMES = ["viridis", "plasma", "grayscale", "RdBu"] as const;

const LAYER = z.union([
  z.string(),
  z
    .object({
      handle: z.string(),
      label: z.string().optional(),
      ramp: z.enum(RAMP_NAMES).optional(),
      classes: z.union([z.boolean(), z.record(z.string())]).optional(),
      vmin: z.number().optional(),
      vmax: z.number().optional(),
      band: z.number().int().optional(),
      variable: z.string().optional(),
      t1: z.number().int().optional(),
      date: z.string().optional(),
      layer: z.union([z.string(), z.number().int()]).optional(),
      color: z.string().optional(),
    })
    .describe("A raster takes ramp, vmin, vmax, band, classes (true, false, or names by value); a GRIB, NetCDF or Zarr file variable and t1 or date; a vector color and layer"),
]);
type LayerArg = z.infer<typeof LAYER>;

/** A layer as asked for: its handle and what it was asked to be drawn with. */
interface LayerSpec {
  handle: string;
  label?: string;
  ramp?: string;
  vmin?: number;
  vmax?: number;
  band?: number;
  variable?: string;
  t1?: number;
  date?: string;
  layer?: string | number;
  color?: string;
  classes?: boolean | Record<string, string>;
}

const ARGUMENT_NAMES = ["layers", "title", "session"];
/** Other names a caller may give the layers by, read quietly. */
const LAYER_NAMES = ["handles", "handle", "layer"];

/** The layers, from `layers` or one of the names a caller may use instead. */
function layersOf(args: Record<string, unknown>): LayerSpec[] | string {
  const given = args.layers ?? LAYER_NAMES.map((n) => args[n]).find((v) => v !== undefined);
  const list = Array.isArray(given) ? given : given === undefined ? [] : [given];
  if (!list.length) return "make_map needs `layers`: the handles to draw, e.g. [\"ws://k3f9x2q\"], or objects with handle and how to draw it.";
  const specs: LayerSpec[] = [];
  for (const item of list) {
    const parsed = LAYER.safeParse(item);
    if (!parsed.success) return `A layer is a handle, or an object with handle and how to draw it; got ${JSON.stringify(item)}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "layer"} ${i.message}`).join("; ")}.`;
    specs.push(typeof parsed.data === "string" ? { handle: parsed.data.trim() } : { ...(parsed.data as Exclude<LayerArg, string>), handle: parsed.data.handle.trim() });
  }
  return specs;
}

/** Prepared layers, kept for the view's calls: the call that drew the PNG made them. Held in this
 *  process for half an hour; a view asking after that, or of another process, has them made again. */
const prepared = new Map<string, { at: number; layer: MapLayer }>();
const KEEP_MS = 30 * 60_000;
const keyOf = (spec: LayerSpec, i: number): string => JSON.stringify([spec, i]);

/** Units worth saying: none for a number with no units ("1", "-", "dimensionless"). */
export const shownUnits = (u: string | null | undefined): string | undefined =>
  u && !/^(1|-|none|unitless|dimensionless|fraction|unknown)$/i.test(u.trim()) ? u : undefined;

/** What a stored artifact is, for a map: a raster or a vector, or why it isn't one. */
function mapKind(d: HandleDescriptor): "raster" | "vector" | string {
  if (d.kind === "raster" || d.kind === "vector") return d.kind;
  if (d.kind === "artifact" && /geo\+json/.test(d.dtype ?? "")) return "vector";
  const instead =
    d.kind === "timeseries" || d.kind === "table" ? " A series or table is drawn with make_chart." : d.kind === "artifact" && d.dtype === "image/png" ? " A PNG (raster.render's) has no place on the ground; draw the raster it was made from." : "";
  return `${d.handle} is a ${d.kind}${d.kind === "artifact" && d.dtype ? ` (${d.dtype})` : ""}; make_map draws rasters (GeoTIFF, GRIB, NetCDF, Zarr) and vectors (GeoJSON, zipped shapefile).${instead}`;
}

/** One layer made ready by the geo service (map.layer): its input written to the shared volume,
 *  as run_geo_op writes its inputs, and removed after. */
async function prepare(ctx: ServerContext, spec: LayerSpec, i: number): Promise<MapLayer> {
  const key = keyOf(spec, i);
  const kept = prepared.get(key);
  if (kept && Date.now() - kept.at < KEEP_MS) return kept.layer;
  const d = await ctx.store.getDescriptor(spec.handle).catch(() => null);
  if (!d) throw new Error(`No artifact '${spec.handle}'. A handle is in the reply of the call that stored it.`);
  const kind = mapKind(d);
  if (kind !== "raster" && kind !== "vector") throw new Error(kind);
  const payload = await ctx.get(spec.handle);
  const binary = payload instanceof Uint8Array || Buffer.isBuffer(payload);
  const name = join("_geo_in", randomUUID());
  await mkdir(join(ctx.blobRoot, "_geo_in"), { recursive: true });
  await writeFile(join(ctx.blobRoot, name), binary ? Buffer.from(payload as Uint8Array) : Buffer.from(JSON.stringify(payload), "utf8"));
  try {
    const { label, color, handle: _h, ...draw } = spec;
    let resp;
    try {
      resp = await callContainer("map.layer", { kind, ...draw }, { data: name.split("\\").join("/") });
    } catch (e) {
      throw new Error(`geo runtime unavailable at ${containerUrl()} (${(e as Error).message}). Is the transform container running?`);
    }
    if (resp.error) throw new Error(failureText(`make_map (${spec.handle})`, resp.error));
    const s = resp.summary as Record<string, unknown>;
    const units = shownUnits((s.units as string | null | undefined) ?? d.units);
    const named = label ?? (s.variable as string | undefined) ?? d.standard_name ?? spec.handle;
    const layer = (
      kind === "raster"
        ? { ...s, kind, label: named, ...(units ? { units } : {}) }
        : { ...s, kind, label: named, color: color ?? VECTOR_COLOURS[i % VECTOR_COLOURS.length] }
    ) as MapLayer;
    for (const [k, v] of prepared) if (Date.now() - v.at > KEEP_MS) prepared.delete(k);
    prepared.set(key, { at: Date.now(), layer });
    return layer;
  } finally {
    await rm(join(ctx.blobRoot, name), { force: true });
  }
}

/** One stored raster or vector, ready to draw as the map draws it alone: for the data card's
 *  preview, sharing what make_map has made. */
export const readLayer = (ctx: ServerContext, handle: string): Promise<MapLayer> => prepare(ctx, { handle }, 0);

/** A layer in a few words, for the reply. */
function describeLayer(spec: LayerSpec, l: MapLayer): string {
  if (l.kind === "raster") {
    const what = l.variable ? `${l.variable}${l.time ? ` at ${l.time}` : l.step !== undefined ? `, step ${l.step}` : ""}` : `band ${l.band} of ${l.bands}`;
    if (l.classes) {
      const shown = l.classes.slice(0, 12).map((c) => (c.label === String(c.value) ? c.label : `${c.value} ${c.label}`)).join(", ");
      return `${spec.handle}: raster of classes, ${what} (${l.crs ?? "its CRS"}): ${shown}${l.classes.length > 12 ? `, and ${l.classes.length - 12} more` : ""}. A color a class, from ${l.classesFrom}.${l.note && !/^Drawn as \d+ class/.test(l.note) ? ` ${l.note.replace(/\s*Drawn as \d+ class\(es\)[^.]*\./, "")}` : ""}`;
    }
    const range = l.stats ? `values ${figure(l.stats.min)} to ${figure(l.stats.max)}${l.units ? ` ${l.units}` : ""}` : "no values";
    return `${spec.handle}: raster, ${what} (${l.crs ?? "its CRS"}), ${range}; colored ${l.ramp} from ${figure(l.vmin!)} to ${figure(l.vmax!)}.${l.note ? ` ${l.note}` : ""}`;
  }
  const kinds = l.geometryTypes.join(", ") || "no geometry";
  const thinned = l.vertices.drawn < l.vertices.stored ? ` Drawn with ${l.vertices.drawn.toLocaleString("en-US")} of its ${l.vertices.stored.toLocaleString("en-US")} vertices, finer than the picture shows.` : "";
  return `${spec.handle}: vector, ${l.features} feature(s) (${kinds}, ${l.crs ?? "lon/lat"})${l.properties.length ? `, properties ${l.properties.join(", ")}` : ""}.${thinned}${l.note ? ` ${l.note}` : ""}`;
}

/** What the view's list of layers holds: the layer as drawn, less its pictures and features. */
function listed(spec: LayerSpec, l: MapLayer): Record<string, unknown> {
  if (l.kind === "raster") {
    const { png: _p, values: _v, ...rest } = l;
    return { spec, ...rest };
  }
  const { geojson: _g, ...rest } = l;
  return { spec, ...rest };
}

let page: string | undefined;

/** The view's page: Leaflet and the MCP Apps client written in (a page may load no script from
 *  outside), and the base map's settings. */
export function mapPage(): string {
  const require = createRequire(import.meta.url);
  page ??= (() => {
    const html = readFileSync(new URL("../views/map.html", import.meta.url), "utf8");
    const leaflet = readFileSync(require.resolve("leaflet/dist/leaflet.js"), "utf8");
    const css = readFileSync(require.resolve("leaflet/dist/leaflet.css"), "utf8");
    return html
      .replace("/*__LEAFLET_CSS__*/", () => css)
      .replace("/*__LEAFLET__*/", () => leaflet)
      .replace("/*__EXT_APPS_BUNDLE__*/", () => extAppsBundle());
  })();
  const base = tiles().tiles;
  return page.replace("/*__TILES__*/null", () =>
    JSON.stringify(base ? { url: base.url, attribution: base.attribution, short: base.short, dark: base.dark ?? null, maxZoom: base.maxZoom, name: base.name } : null),
  );
}

export function registerMapTools(server: McpServer, ctx: ServerContext): void {
  registerAppTool(
    server,
    "make_map",
    {
      title: "Show data on a map",
      description:
        "Show stored spatial data on a map, several layers at once: rasters (a DEM, a rainfall or temperature grid, land use, a model or geo-op result) " +
        "and vectors (basins, rivers, gauges, polygons). Use it when the user wants to see data over an area (\"map it\", \"show me\", \"overlay the basin\"). " +
        "Takes the handles other tools return; layers are drawn in order, the first at the bottom. Also returns a PNG of the map, shown where the interactive map can't be. " +
        "For series and tables, use make_chart.",
      inputSchema: z
        .object({
          // Not required in the schema, so a call that names them otherwise is read, and one that
          // gives none is told what to give, in the tool's own words.
          layers: z.array(LAYER).optional().describe("Handles, or objects with handle and how to draw it, bottom first"),
          title: z.string().optional(),
          session: z.string().optional(),
        })
        .passthrough() as never, // `part`, the view's own call, is not described
      _meta: { ui: { resourceUri: MAP_VIEW } },
    },
    (async (args: Record<string, unknown>): Promise<ToolReply> => {
      const t0 = Date.now();
      const stray = Object.keys(args).filter((k) => !ARGUMENT_NAMES.includes(k) && !LAYER_NAMES.includes(k) && k !== "part");
      if (stray.length) return errorReply(`make_map has no argument ${stray.map((s) => `"${s}"`).join(", ")}. It takes layers, title and session; how each layer is drawn goes in its object (ramp, vmin, vmax, band, variable, t1, date, layer, color, label).`);
      const specs = layersOf(args);
      if (typeof specs === "string") return errorReply(specs);
      const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;

      // The view's call: one layer, ready to draw. Nothing stored or logged.
      if (args.part !== undefined) {
        const i = Number(args.part);
        if (!Number.isInteger(i) || i < 0 || i >= specs.length) return errorReply(`part must be a layer's place, 0 to ${specs.length - 1}.`);
        try {
          const layer = await prepare(ctx, specs[i], i);
          return textReply(`Layer ${i} of the map, for its view.`, { layer });
        } catch (e) {
          return errorReply((e as Error).message);
        }
      }

      const layers: MapLayer[] = [];
      try {
        for (const [i, spec] of specs.entries()) layers.push(await prepare(ctx, spec, i));
      } catch (e) {
        return errorReply((e as Error).message);
      }
      let pictures: ReturnType<typeof mapPngs>;
      try {
        pictures = mapPngs(title, layers);
      } catch (e) {
        return errorReply(`The map couldn't be drawn: ${(e as Error).message}`);
      }
      const handles = specs.map((s) => s.handle);
      const sid = await ctx.session(typeof args.session === "string" ? args.session : undefined, handles);
      const res = await ctx.put(sid, pictures.full, { kind: "artifact", dtype: "image/png", forceHandle: true, derived_from: handles, method: "make_map" });
      const pngHandle = res.kind === "handle" ? res.descriptor.handle : undefined;
      await ctx.log(sid, {
        tool: "make_map",
        params: { title, layers: specs },
        inputHandles: handles,
        outputHandles: pngHandle ? [pngHandle] : [],
        durationMs: Date.now() - t0,
        status: "ok",
      });

      const [w, s, e, n] = boundsOf(layers);
      const views = drawsViews(server);
      const base = tiles();
      const where = `lon ${figure(w)} to ${figure(e)}, lat ${figure(s)} to ${figure(n)}`;
      const lines = [
        `Map${title ? ` "${title}"` : ""}: ${layers.length} layer(s) over ${where}. Drawn as a PNG (below${pictures.shown === pictures.full ? "" : `, ${pictures.width} px wide to keep the reply small`}), stored ${pictures.shown === pictures.full ? "" : `at ${pictures.fullWidth} px wide `}as ${pngHandle}; it has no base map.`,
        ...layers.map((l, i) => describeLayer(specs[i], l)),
        ...(views
          ? [
              // The client said it draws views; whether this chat shows one is the host's to decide
              // (a cloud chat reaching the server through Desktop's bridge shows none), so the
              // model is told what the view would show, not that it is shown.
              `The client may also show an interactive map of them${base.tiles ? ` on ${base.tiles.name} tiles, which it loads from ${base.tiles.origins.join(", ")}` : ", with no base map (HYDRO_MAP_TILES is none)"}: pan and zoom, the value under the pointer, a feature's properties on a click. Where only the PNG above is shown, the chat has no interactive view, and the PNG has no base map.`,
            ]
          : []),
        ...(base.problem ? [base.problem] : []),
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }, { type: "image", data: pictures.shown.toString("base64"), mimeType: "image/png" }] satisfies ReplyContent[],
        structuredContent: { title, handle: pngHandle, bounds: [w, s, e, n], layers: layers.map((l, i) => listed(specs[i], l)) },
      };
    }) as never,
  );

  registerAppResource(server, "Map", MAP_VIEW, { description: "Stored rasters and vectors on a map." }, async () => {
    const base = tiles().tiles;
    return {
      contents: [
        {
          uri: MAP_VIEW,
          mimeType: RESOURCE_MIME_TYPE,
          text: mapPage(),
          // The base map's tiles, and nothing else from outside.
          _meta: { ui: { csp: { resourceDomains: base?.origins ?? [] } } },
        },
      ],
    };
  });
}
