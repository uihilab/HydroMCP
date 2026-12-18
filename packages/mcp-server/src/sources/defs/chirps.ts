// CHIRPS v2.0 rainfall grids from the Climate Hazards Center (UCSB), one file per day or
// month on data.chc.ucsb.edu. Run by the native adapter (retrievers/chirps.ts), which maps
// datatype + resolution + format to the product's directory layout and file name (they
// differ per product and format, so no single URL template fits).
// Docs: https://data.chc.ucsb.edu/products/CHIRPS-2.0/README-CHIRPS.txt
// The README encourages moving to CHIRPS v3; v2.0 is still updated (to 2026-08 at check).

import type { ParamDef, SourceDef } from "../types.ts";
import { retrieveChirps } from "../../retrievers/chirps.ts";

const BASE = "https://data.chc.ucsb.edu/products/CHIRPS-2.0";
const README = `${BASE}/README-CHIRPS.txt`;

const year: ParamDef = { name: "year", required: true, pattern: "^\\d{4}$", example: "2024", note: "Four-digit year, 1981 onward." };
const month: ParamDef = { name: "month", required: true, pattern: "^(0?[1-9]|1[0-2])$", example: "01", note: "01-12." };
const day: ParamDef = { name: "day", required: true, pattern: "^(0?[1-9]|[12]\\d|3[01])$", example: "01", note: "01-31." };
const resolution: ParamDef = {
  name: "resolution",
  allowed: ["0.05", "0.25"],
  example: "0.25",
  units: "degrees",
  note: "Grid spacing (default 0.05); the vendor's p05/p25 directories.",
};

// Whole-grid files (no bbox param): clip with the raster tools after retrieving.
const grid = { doc_url: README, granularity: "gridded", produces: ["raster"] };

export const chirps: SourceDef = {
  source: "chirps",
  agency: "UCSB Climate Hazards Center",
  description:
    "CHIRPS v2.0 — quasi-global (50°S-50°N) satellite-and-station rainfall estimates since 1981, as daily or monthly " +
    "precipitation grids (0.05° or 0.25°), including a dedicated Africa daily product.",
  variables: ["precipitation", "rainfall", "rain", "satellite rainfall", "drought monitoring"],
  regions: ["global", "quasi-global", "Africa", "Latin America", "Asia", "tropics"],
  quirks: "Whole-grid files (daily global 0.05° tif ≈ 3.4 MB gzipped); clip with the raster tools. Record starts 1981; latest files lag about a month.",
  native: retrieveChirps,
  datatypes: [
    {
      datatype: "global-daily",
      period: { start: "1981-01-01", end: "-P1M" },
      description: "One day of quasi-global CHIRPS rainfall (mm/day) as a GeoTIFF grid (or a cloud-optimized GeoTIFF).",
      url: `${BASE}/global_daily/{tifs|cogs}/{p05|p25}/{year}/chirps-v2.0.{year}.{month}.{day}.tif.gz`,
      params: [
        year,
        month,
        day,
        { ...resolution, example: "0.05" },
        { name: "format", example: "cog", note: "tif (default, gzipped GeoTIFF) or cog (cloud-optimized GeoTIFF, larger)." },
      ],
      temporal_res: "P1D",
      ...grid,
    },
    {
      datatype: "africa-daily",
      period: { start: "1981-01-01", end: "-P1M" },
      description: "One day of CHIRPS rainfall (mm/day) for Africa as a GeoTIFF grid (or ESRI BIL in a .tar.gz).",
      url: `${BASE}/africa_daily/{tifs|bils}/{p05|p25}/{year}/chirps-v2.0.{year}.{month}.{day}.tif.gz`,
      params: [year, month, day, resolution, { name: "format", example: "bil", note: "tif (default, gzipped GeoTIFF) or bil (ESRI BIL, .tar.gz)." }],
      temporal_res: "P1D",
      ...grid,
    },
    {
      datatype: "global-monthly",
      period: { start: "1981-01-01", end: "-P1M" },
      description:
        "One month's quasi-global CHIRPS rainfall total (mm/month) as a 0.05° GeoTIFF; use this rather than summing daily grids.",
      url: `${BASE}/global_monthly/tifs/chirps-v2.0.{year}.{month}.tif.gz`,
      params: [year, month],
      temporal_res: "P1M",
      ...grid,
    },
  ],
};
