// MRMS vendor facts for dataset-info and for units when GDAL's GRIB tables don't name
// them. Sources: NSSL MRMS operational product tables
// (https://www.nssl.noaa.gov/projects/mrms/operational/tables.php), the NCEP product
// directory (https://mrms.ncep.noaa.gov/2D/) and the AWS registry entry
// (https://registry.opendata.aws/noaa-mrms-pds/).

import type { RetrievedSeries } from "../usgs.ts";

export const MRMS_DOCS = [
  "https://www.nssl.noaa.gov/projects/mrms/operational/tables.php",
  "https://registry.opendata.aws/noaa-mrms-pds/",
  "https://mrms.ncep.noaa.gov/",
];

interface ProductFact {
  product: string;
  description: string;
  units: string;
  cadence: string;
  level: string;
}

const QPE: ProductFact[] = [
  { product: "RadarOnly_QPE_15M", description: "Radar-only QPE, 15-minute accumulation", units: "mm", cadence: "15 min", level: "00.00" },
  ...["01H", "03H", "06H", "12H", "24H", "48H", "72H"].map((w) => ({
    product: `RadarOnly_QPE_${w}`,
    description: `Radar-only QPE, ${w.replace(/^0/, "").replace("H", "-hour")} accumulation`,
    units: "mm",
    cadence: w === "01H" ? "2 min" : "1 h",
    level: "00.00",
  })),
  { product: "RadarOnly_QPE_Since12Z", description: "Radar-only QPE accumulated since 12Z", units: "mm", cadence: "1 h", level: "00.00" },
  ...["01H", "03H", "06H", "12H", "24H", "48H", "72H"].flatMap((w) =>
    ["Pass1", "Pass2"].map((p) => ({
      product: `MultiSensor_QPE_${w}_${p}`,
      description: `Multi-sensor (radar + gauge + model) QPE, ${w.replace(/^0/, "").replace("H", "-hour")} accumulation, ${p === "Pass1" ? "pass 1 (~20 min latency)" : "pass 2 (~60 min latency, more gauges)"}`,
      units: "mm",
      cadence: "1 h",
      level: "00.00",
    }))
  ),
];

const RADAR: ProductFact[] = [
  { product: "PrecipRate", description: "Surface precipitation rate (radar)", units: "mm/h", cadence: "2 min", level: "00.00" },
  { product: "PrecipFlag", description: "Surface precipitation type (flag: -3 no coverage, 0 none, 1 warm stratiform rain, 3 snow, 6 convective rain, 7 rain with hail, 10 cold stratiform rain, 91/96 tropical)", units: "flag", cadence: "2 min", level: "00.00" },
  { product: "RadarQualityIndex", description: "Radar quality index (0-1)", units: "1", cadence: "2 min", level: "00.00" },
  { product: "SyntheticPrecipRateID", description: "Synthetic precipitation rate ID", units: "flag", cadence: "2 min", level: "00.00" },
  { product: "MergedReflectivityQCComposite", description: "Composite reflectivity (QC'd), column maximum", units: "dBZ", cadence: "2 min", level: "00.50" },
  { product: "MergedBaseReflectivityQC", description: "Base (lowest-tilt) reflectivity, QC'd", units: "dBZ", cadence: "2 min", level: "00.50" },
  { product: "ReflectivityAtLowestAltitude", description: "Reflectivity at the lowest altitude (QC'd)", units: "dBZ", cadence: "2 min", level: "00.50" },
  { product: "MergedReflectivityQC", description: "3D reflectivity mosaic, 33 heights 0.5-19 km (product_level, e.g. MergedReflectivityQC_01.50)", units: "dBZ", cadence: "2 min", level: "00.50-19.00" },
  { product: "EchoTop_18", description: "18 dBZ echo top height", units: "km", cadence: "2 min", level: "00.50" },
  { product: "EchoTop_30", description: "30 dBZ echo top height", units: "km", cadence: "2 min", level: "00.50" },
  { product: "VIL", description: "Vertically integrated liquid", units: "kg/m^2", cadence: "2 min", level: "00.50" },
  { product: "MESH", description: "Maximum expected size of hail", units: "mm", cadence: "2 min", level: "00.50" },
  { product: "RotationTrack60min", description: "60-min low-level (0-2 km) azimuthal-shear rotation track", units: "1/s", cadence: "2 min", level: "00.50" },
];

const DATASETS: Record<string, { description: string; products: ProductFact[]; temporal: string }> = {
  "mrms-qpe": {
    description: "MRMS quantitative precipitation estimates: radar-only and multi-sensor (gauge-corrected) accumulations, 15 min to 72 h.",
    products: QPE,
    temporal: "Radar-only QPE every 2 min (01H), 15 min (15M) or hourly (03H-72H, Since12Z); multi-sensor QPE hourly (Pass1 ~20 min, Pass2 ~60 min latency).",
  },
  "mrms-radar": {
    description: "MRMS radar mosaics and derived severe-weather products: reflectivity, precipitation rate/type, echo tops, VIL, hail, rotation.",
    products: RADAR,
    temporal: "Every 2 min (most radar products); stamped at irregular seconds.",
  },
};

/** Units and short quantity name for a product (when GDAL's GRIB tables don't say). */
export function standardNameForMrms(product: string): { units?: string; standard_name?: string } {
  const f = [...QPE, ...RADAR].find((p) => p.product === product);
  if (/QPE/.test(product) && !/Index|ARI|FFG/.test(product)) return { units: f?.units ?? "mm", standard_name: "precipitation" };
  if (product === "PrecipRate") return { units: "mm/h", standard_name: "precipitation_rate" };
  return { units: f?.units };
}

/** dataset-info answered from the facts above (no request). */
export function mrmsDatasetInfo(params: Record<string, unknown>): RetrievedSeries {
  const dataset = String(params.dataset ?? "");
  const d = DATASETS[dataset];
  if (!d) throw new Error(`mrms dataset must be mrms-qpe or mrms-radar; got '${dataset}'.`);
  const info = String(params.info ?? "").trim();
  const all: Record<string, unknown> = {
    dataset,
    description: d.description,
    variables: d.products.map((p) => ({ product: p.product, description: p.description, units: p.units })),
    products: d.products.map((p) => ({ product: p.product, level: p.level, cadence: p.cadence, units: p.units })),
    spatial: {
      domain: "CONUS",
      grid: "7000 x 3500 regular lat/lon, 0.01° (~1 km)",
      extent: { west: -130, south: 20, east: -60, north: 55 },
      crs: "EPSG:4326 (GRIB2 spherical earth)",
    },
    temporal: {
      archive: "AWS noaa-mrms-pds, 2020-10-14 (MRMS v12) to present (minutes behind real time)",
      realtime: "mrms.ncep.noaa.gov/2D/ keeps ~24 h",
      cadence: d.temporal,
      timezone: "UTC",
    },
    metadata: {
      provider: "NOAA NSSL / NCEP",
      format: "GRIB2 (PNG-packed, NSSL local tables, discipline 209), gzipped, one whole-CONUS field per file (~0.7-1.6 MB)",
      missing: "-999 missing, -3 (QPE) / -99 (reflectivity) no radar coverage",
      docs: MRMS_DOCS,
      note: "Full product list: datatype available-products (the archive's own directory listing).",
    },
  };
  const raw = info ? { dataset, [info]: all[info] } : all;
  if (info && all[info] === undefined) throw new Error(`info must be one of variables, spatial, temporal, metadata, products; got '${info}'.`);
  return { points: [], raw };
}
