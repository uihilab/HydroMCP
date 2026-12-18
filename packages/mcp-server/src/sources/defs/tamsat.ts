// TAMSAT (University of Reading): satellite rainfall estimates for Africa, v3.1, one
// NetCDF per day. The files moved from www.tamsat.org.uk/public_data (now a 301 to the
// homepage) to JASMIN. No key. Docs: https://research.reading.ac.uk/tamsat/data-access/

import type { SourceDef } from "../types.ts";

const pad2 = (v: unknown): string => String(v).padStart(2, "0");

export const tamsat: SourceDef = {
  source: "tamsat",
  agency: "TAMSAT, University of Reading",
  description:
    "TAMSAT — daily satellite (thermal-infrared) rainfall estimates for all of Africa, 4 km, 1983 to present, calibrated against rain gauges.",
  variables: ["rainfall", "precipitation", "rainfall estimate", "satellite rainfall"],
  regions: ["Africa"],
  datatypes: [
    {
      datatype: "rainfall-estimate",
      period: { start: "1983-01-01", end: "-P3D" },
      description: "One day of TAMSAT v3.1 rainfall estimates (mm/day) for all of Africa, as a NetCDF grid (~1.3 MB).",
      // {year}/{month} appear twice (directory and file name); the engine fills every slot.
      url: "https://gws-access.jasmin.ac.uk/public/tamsat/rfe/data/v3.1/daily/{year}/{month}/rfe{year}_{month}_{day}.v3.1.nc",
      params: [
        { name: "year", required: true, example: "2023", note: "1983 onwards." },
        { name: "month", required: true, example: "01", encode: pad2, note: "01-12." },
        { name: "day", required: true, example: "01", encode: pad2, note: "01-31." },
        { name: "format", allowed: ["nc"], note: "NetCDF only (the default)." },
      ],
      doc_url: "https://research.reading.ac.uk/tamsat/data-access/",
      temporal_res: "daily",
      coverage: "Africa, 0.0375° (~4 km), 1983 to ~3 days ago",
      granularity: "gridded",
    },
  ],
};
