// Server-side chart rendering for make_chart: vega-lite compiles a Vega-Lite spec, vega renders
// it to SVG headlessly (no browser or canvas, so text widths are estimated, which is fine at
// chart sizes), and resvg rasterizes the SVG to PNG. MCP clients that can't draw Vega-Lite
// (Claude Code and Claude Desktop among them) still show the PNG, and the model can read it.

import * as vega from "vega";
import { compile, type TopLevelSpec } from "vega-lite";
import { Resvg } from "@resvg/resvg-js";
import { existsSync } from "node:fs";

/** Font stack for chart text. The Docker image installs DejaVu (fonts-dejavu-core); a
 *  Windows host has Arial. */
export const CHART_FONT = "DejaVu Sans, Arial, Helvetica, sans-serif";

/** The regular and bold files of the chart font, where they are found. With these named, resvg
 *  loads two files. Asked for the system's fonts instead, it reads every font installed, for
 *  every image: on a Windows host that was 110 of the 145 ms an image took. In the Docker image,
 *  which has only DejaVu, there was nothing to gain, and the image is the same either way. */
const FONT_FILES = [
  { family: "DejaVu Sans", files: ["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"] },
  { family: "Arial", files: ["arial.ttf", "arialbd.ttf"].map((f) => `${process.env.WINDIR ?? "C:/Windows"}/Fonts/${f}`) },
].find((font) => font.files.every(existsSync));

/** Warnings that say nothing a caller can act on. Vega warns of an "infinite extent" when one
 *  layer of a chart has no rows, which is the ordinary state of a boxplot with no outliers; a
 *  chart with nothing on it at all is caught by `drawnMarks`. */
const NOISE = /^Infinite extent for field/;

/** A logger for Vega and Vega-Lite that keeps what they say instead of printing it. */
function collector(errors: string[], warnings: string[]): vega.LoggerInterface {
  const text = (args: readonly unknown[]): string => args.map((a) => (a instanceof Error ? a.message : String(a))).join(" ");
  const keep = (list: string[]) => (...args: readonly unknown[]) => {
    const message = text(args);
    if (!list.includes(message) && !NOISE.test(message)) list.push(message);
    return log;
  };
  const log = {
    level: (level?: number) => (level === undefined ? vega.Warn : log),
    error: keep(errors),
    warn: keep(warnings),
    info: () => log,
    debug: () => log,
  } as unknown as vega.LoggerInterface;
  return log;
}

/**
 * Render a Vega-Lite spec to an SVG string. Throws on a spec Vega-Lite rejects, and on an error
 * Vega meets while drawing: left alone, Vega logs such an error and carries on, and the chart
 * comes back empty or partial as if nothing were wrong. What Vega and Vega-Lite warn about is
 * added to `warnings`.
 */
export async function renderSvg(spec: TopLevelSpec, warnings: string[] = []): Promise<string> {
  const errors: string[] = [];
  const logger = collector(errors, warnings);
  const view = new vega.View(vega.parse(compile(spec, { logger }).spec), { renderer: "none", logger, logLevel: vega.Warn });
  try {
    const svg = await view.toSVG();
    if (errors.length) throw new Error(errors.join("; "));
    return svg;
  } finally {
    view.finalize();
  }
}

/** How many shapes the data put on the chart: the paths in the SVG's mark groups, leaving out
 *  axes, legends and the title. Zero means the chart is an empty frame. */
export function drawnMarks(svg: string): number {
  const groups = svg.match(/<g class="mark-(?!group|text)\w+ role-mark[\s\S]*?<\/g>/g) ?? [];
  return groups.reduce((n, g) => n + (g.match(/<path\b[^>]*\sd="[^"]+"/g)?.length ?? 0), 0);
}

/** Rasterize an SVG to PNG at `scale` times its size (2 keeps text crisp on high-DPI screens). */
export function svgToPng(svg: string, scale = 2): Buffer {
  const resvg = new Resvg(svg, {
    fitTo: { mode: "zoom", value: scale },
    background: "white",
    font: FONT_FILES
      ? { loadSystemFonts: false, fontFiles: FONT_FILES.files, defaultFontFamily: FONT_FILES.family }
      : {
          // Neither font is where it is expected: fall back to whatever the system has.
          loadSystemFonts: true,
          // resvg's own system-font search misses /usr/share/fonts in the Debian image (labels came
          // out blank); naming the folders finds the fonts installed there.
          fontDirs: process.platform === "win32" ? [] : ["/usr/share/fonts", "/usr/local/share/fonts"],
          defaultFontFamily: process.platform === "win32" ? "Arial" : "DejaVu Sans",
        },
  });
  return resvg.render().asPng();
}
