// make_map's picture, for every client: its layers drawn in Web Mercator as the view
// draws them, with a legend, a scale bar and the corners' coordinates, on no base map (tiles are
// the client's to load). An SVG, made a PNG by resvg as make_chart's charts are.

import { CHART_FONT, svgToPng } from "../lib/chart-render.ts";

export interface RasterLayer {
  kind: "raster";
  label: string;
  units?: string;
  /** [west, south, east, north] in lon/lat: the picture's corners in Web Mercator. */
  bounds: [number, number, number, number];
  width: number;
  height: number;
  /** The coloured picture, a PNG in base64, one pixel per Web Mercator cell. */
  png: string;
  /** The values under the picture, nearest cells, Float32 little-endian in base64, row by row from the north. */
  values: { width: number; height: number; data: string };
  /** A raster of amounts: its ramp and the values its ends stand for. */
  ramp?: string;
  colours?: number[][];
  vmin?: number;
  vmax?: number;
  /** A raster of classes: each class present, its name and colour, and where that was read. */
  classes?: { value: number; label: string; color: number[]; cells: number }[];
  classesFrom?: string;
  stats: { min: number; max: number; mean: number; cells: number } | null;
  band: number;
  bands: number;
  crs: string | null;
  variable?: string;
  time?: string | null;
  step?: number;
  steps?: number;
  note?: string;
}

export interface VectorLayer {
  kind: "vector";
  label: string;
  color: string;
  geojson: { type: "FeatureCollection"; features: { type: "Feature"; properties: Record<string, unknown> | null; geometry: Geometry }[] };
  bounds: [number, number, number, number];
  features: number;
  geometryTypes: string[];
  properties: string[];
  crs: string | null;
  vertices: { stored: number; drawn: number };
  note?: string;
}

export type MapLayer = RasterLayer | VectorLayer;
type Geometry = { type: string; coordinates?: unknown; geometries?: Geometry[] };

/** Colours for vector layers not given one, in turn. */
export const VECTOR_COLOURS = ["#d7301f", "#2166ac", "#1a9850", "#762a83", "#e08214", "#4d4d4d"];

const R = 6378137;
const MAX_LAT = 85.0511287798;
export const mercX = (lon: number): number => (R * lon * Math.PI) / 180;
export const mercY = (lat: number): number => R * Math.log(Math.tan(Math.PI / 4 + (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 360));

/** The box holding every layer, in lon/lat. */
export function boundsOf(layers: MapLayer[]): [number, number, number, number] {
  return layers.reduce<[number, number, number, number]>(
    (b, l) => [Math.min(b[0], l.bounds[0]), Math.min(b[1], l.bounds[1]), Math.max(b[2], l.bounds[2]), Math.max(b[3], l.bounds[3])],
    [Infinity, Infinity, -Infinity, -Infinity],
  );
}

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A number for a legend: four significant figures, no exponent for everyday sizes. */
export function figure(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  if (v !== 0 && (Math.abs(v) >= 1e6 || Math.abs(v) < 1e-3)) return v.toExponential(2);
  return String(Number(v.toPrecision(4)));
}

const degrees = (v: number, pos: string, neg: string): string => `${Math.abs(v).toFixed(Math.abs(v) < 10 ? 3 : 2)}°${v >= 0 ? pos : neg}`;

/** A length on the ground, rounded down to 1, 2 or 5 times a power of ten. */
function niceLength(metres: number): number {
  const p = 10 ** Math.floor(Math.log10(metres));
  return [5, 2, 1].map((k) => k * p).find((v) => v <= metres) ?? p;
}

export function mapSvg(title: string | undefined, layers: MapLayer[], plotWidth = 760): string {
  const PAD = 16;
  const [w, s, e, n] = boundsOf(layers);
  let x0 = mercX(w), x1 = mercX(e), y0 = mercY(s), y1 = mercY(n);
  // A point, or a line along one axis, has no extent of its own: a kilometre around it.
  if (x1 - x0 < 1) { x0 -= 500; x1 += 500; }
  if (y1 - y0 < 1) { y0 -= 500; y1 += 500; }
  // A margin of 4%, and the shape held between 1:2.5 and 2.5:1 by widening the shorter side.
  const mx = (x1 - x0) * 0.04, my = (y1 - y0) * 0.04;
  x0 -= mx; x1 += mx; y0 -= my; y1 += my;
  const ratio = (y1 - y0) / (x1 - x0);
  if (ratio > 2.5) { const add = ((y1 - y0) / 2.5 - (x1 - x0)) / 2; x0 -= add; x1 += add; }
  if (ratio < 0.4) { const add = ((x1 - x0) * 0.4 - (y1 - y0)) / 2; y0 -= add; y1 += add; }
  const plotHeight = Math.round((plotWidth * (y1 - y0)) / (x1 - x0));
  const top = title ? 40 : PAD;
  const px = (x: number): number => PAD + ((x - x0) / (x1 - x0)) * plotWidth;
  const py = (y: number): number => top + ((y1 - y) / (y1 - y0)) * plotHeight;
  const at = ([lon, lat]: number[]): string => `${px(mercX(lon)).toFixed(1)},${py(mercY(lat)).toFixed(1)}`;

  const body: string[] = [];
  const defs: string[] = [`<clipPath id="plot"><rect x="${PAD}" y="${top}" width="${plotWidth}" height="${plotHeight}"/></clipPath>`];
  body.push(`<rect x="${PAD}" y="${top}" width="${plotWidth}" height="${plotHeight}" fill="#f3f3f0"/>`);
  const drawn: string[] = [];
  layers.forEach((l, i) => {
    if (l.kind === "raster") {
      const [a, b, c, d] = l.bounds;
      const X = px(mercX(a)), Y = py(mercY(d));
      drawn.push(
        `<image x="${X.toFixed(1)}" y="${Y.toFixed(1)}" width="${(px(mercX(c)) - X).toFixed(1)}" height="${(py(mercY(b)) - Y).toFixed(1)}" ` +
          `preserveAspectRatio="none" image-rendering="optimizeSpeed" href="data:image/png;base64,${l.png}"/>`,
      );
      return;
    }
    const paths: string[] = [], dots: string[] = [];
    const ring = (r: number[][]): string => `M${r.map(at).join("L")}`;
    const walk = (g: Geometry): void => {
      const c = g.coordinates as never;
      switch (g.type) {
        case "Point": dots.push(at(c)); break;
        case "MultiPoint": (c as number[][]).forEach((p) => dots.push(at(p))); break;
        case "LineString": paths.push(`<path d="${ring(c)}" fill="none"/>`); break;
        case "MultiLineString": (c as number[][][]).forEach((r) => paths.push(`<path d="${ring(r)}" fill="none"/>`)); break;
        case "Polygon": paths.push(`<path d="${(c as number[][][]).map((r) => ring(r) + "Z").join("")}" fill-rule="evenodd"/>`); break;
        case "MultiPolygon": (c as number[][][][]).forEach((p) => paths.push(`<path d="${p.map((r) => ring(r) + "Z").join("")}" fill-rule="evenodd"/>`)); break;
        case "GeometryCollection": (g.geometries ?? []).forEach(walk); break;
      }
    };
    l.geojson.features.forEach((f) => f.geometry && walk(f.geometry));
    drawn.push(
      `<g id="layer${i}" stroke="${l.color}" stroke-width="1.6" stroke-linejoin="round" fill="${l.color}" fill-opacity="0.15">${paths.join("")}</g>`,
      dots.length ? `<g fill="${l.color}" stroke="#fff" stroke-width="1.2">${dots.map((d) => `<circle cx="${d.split(",")[0]}" cy="${d.split(",")[1]}" r="4"/>`).join("")}</g>` : "",
    );
  });
  body.push(`<g clip-path="url(#plot)">${drawn.join("")}</g>`);
  body.push(`<rect x="${PAD}" y="${top}" width="${plotWidth}" height="${plotHeight}" fill="none" stroke="#888" stroke-width="1"/>`);

  // The corners, and a scale bar for the middle latitude (Mercator's scale changes with it).
  const lonW = (x0 / R) * (180 / Math.PI), lonE = (x1 / R) * (180 / Math.PI);
  const latOf = (y: number): number => (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * (180 / Math.PI);
  const small = `font-size="11" fill="#555"`;
  body.push(
    `<text x="${PAD + 4}" y="${top + plotHeight - 6}" ${small}>${degrees(latOf(y0), "N", "S")}, ${degrees(lonW, "E", "W")}</text>`,
    `<text x="${PAD + plotWidth - 4}" y="${top + 14}" ${small} text-anchor="end">${degrees(latOf(y1), "N", "S")}, ${degrees(lonE, "E", "W")}</text>`,
  );
  const midLat = latOf((y0 + y1) / 2);
  const groundPerPx = ((x1 - x0) / plotWidth) * Math.cos((midLat * Math.PI) / 180);
  const length = niceLength(groundPerPx * plotWidth * 0.25);
  const barPx = length / groundPerPx;
  const bx = PAD + plotWidth - 12 - barPx, by = top + plotHeight - 12;
  body.push(
    `<rect x="${bx - 6}" y="${by - 16}" width="${barPx + 12}" height="24" fill="#fff" fill-opacity="0.75"/>`,
    `<path d="M${bx},${by - 4}V${by}H${bx + barPx}V${by - 4}" fill="none" stroke="#333" stroke-width="1.5"/>`,
    `<text x="${bx + barPx / 2}" y="${by - 6}" font-size="11" fill="#333" text-anchor="middle">${length >= 1000 ? `${length / 1000} km` : `${length} m`}</text>`,
  );

  // The legend: a bar of colours for each raster of amounts, a swatch for each class and vector.
  let y = top + plotHeight + 18;
  layers.forEach((l, i) => {
    if (l.kind === "raster" && l.classes) {
      body.push(`<text x="${PAD}" y="${y + 11}" font-size="12" fill="#222">${esc(l.label)}</text>`);
      y += 18;
      // Two columns of swatches, each class's colour and name.
      const half = Math.ceil(l.classes.length / 2);
      l.classes.forEach((c, k) => {
        const cx = PAD + (k < half ? 0 : plotWidth / 2), cy = y + (k % half) * 18;
        body.push(
          `<rect x="${cx}" y="${cy + 2}" width="14" height="10" fill="rgb(${c.color.join(",")})" stroke="#888" stroke-width="0.5"/>`,
          `<text x="${cx + 20}" y="${cy + 11}" ${small}>${esc(`${c.label}${c.label === String(c.value) ? "" : ` (${c.value})`}`)}</text>`,
        );
      });
      y += half * 18 + 8;
      return;
    }
    if (l.kind === "raster") {
      const id = `ramp${i}`;
      const k = l.colours!.length - 1;
      defs.push(`<linearGradient id="${id}">${l.colours!.map((c, j) => `<stop offset="${(j / k).toFixed(3)}" stop-color="rgb(${c.join(",")})"/>`).join("")}</linearGradient>`);
      const name = `${l.label}${l.units ? ` (${l.units})` : ""}`;
      body.push(
        `<text x="${PAD}" y="${y + 11}" font-size="12" fill="#222">${esc(name)}</text>`,
        `<rect x="${PAD}" y="${y + 16}" width="240" height="10" fill="url(#${id})" stroke="#888" stroke-width="0.5"/>`,
        `<text x="${PAD}" y="${y + 40}" ${small}>${figure(l.vmin!)}</text>`,
        `<text x="${PAD + 240}" y="${y + 40}" ${small} text-anchor="end">${figure(l.vmax!)}</text>`,
      );
      y += 50;
    } else {
      const dot = l.geometryTypes.every((t) => /Point/.test(t));
      body.push(
        dot
          ? `<circle cx="${PAD + 7}" cy="${y + 7}" r="4" fill="${l.color}" stroke="#fff"/>`
          : `<rect x="${PAD}" y="${y + 2}" width="14" height="10" fill="${l.color}" fill-opacity="0.15" stroke="${l.color}" stroke-width="1.6"/>`,
        `<text x="${PAD + 22}" y="${y + 11}" font-size="12" fill="#222">${esc(l.label)} (${l.features} feature${l.features === 1 ? "" : "s"})</text>`,
      );
      y += 20;
    }
  });
  const height = y + PAD - 6;
  const width = plotWidth + PAD * 2;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${CHART_FONT}">` +
    `<defs>${defs.join("")}</defs><rect width="${width}" height="${height}" fill="#fff"/>` +
    (title ? `<text x="${PAD}" y="26" font-size="16" font-weight="bold" fill="#222">${esc(title)}</text>` : "") +
    body.join("") +
    `</svg>`
  );
}

export const mapPng = (title: string | undefined, layers: MapLayer[]): Buffer => svgToPng(mapSvg(title, layers), 1.5);

/** The base64 characters a reply's picture may take: Claude passes a tool result of more than
 *  about 150,000 characters to its code sandbox as a file instead, and a view never receives it
 *  (claude.com/docs/connectors/building/mcp-apps/troubleshooting). A default, the machine's
 *  owner may set it. */
export const replyPictureChars = (): number => {
  const n = Number(process.env.HYDRO_MAP_REPLY_MAX_CHARS);
  return Number.isFinite(n) && n > 0 ? n : 100_000;
};

/** The map at its full size, to store, and the largest copy of it that fits a reply. */
export function mapPngs(title: string | undefined, layers: MapLayer[], maxChars = replyPictureChars()): { full: Buffer; shown: Buffer; width: number; fullWidth: number } {
  const svg = mapSvg(title, layers);
  const width = Number(/width="(\d+)"/.exec(svg)?.[1] ?? 792);
  const full = svgToPng(svg, 1.5);
  let shown = full, scale = 1.5;
  for (const k of [1, 0.75, 0.5, 0.35]) {
    if (Math.ceil(shown.length / 3) * 4 <= maxChars) break;
    shown = svgToPng(svg, k);
    scale = k;
  }
  return { full, shown, width: Math.round(width * scale), fullWidth: Math.round(width * 1.5) };
}
