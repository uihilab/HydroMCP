// DWD (Deutscher Wetterdienst) open data at opendata.dwd.de, no key. It is a plain file
// server, so each datatype turns its params into one file's URL; the file comes back as
// bytes (GRIB2/bz2, KMZ, tar/HDF5/BUFR radar, zipped CSV). Docs:
// https://opendata.dwd.de/README.txt  https://www.dwd.de/opendata
//
// Filenames are the server's current ones (checked 2026-09-25 against the directory
// listings). HydroLang's radar patterns (DE1200_RV..., PAAH21EDZW...) are stale.
//
// Filenames repeat directory params (`{run}`, icon-d2's `{parameter}`, MOSMIX's
// `{station}`: the engine fills every occurrence of a slot). Two parts are derived from
// other params by `encode(value, params)`: icon's uppercase parameter token (default: the
// parameter uppercased) and each radar product's own filename pattern.

import type { ParamDef, SourceDef } from "../types.ts";

const DWD = "https://opendata.dwd.de";
const NWP = `${DWD}/weather/nwp`;

type All = Record<string, unknown>;
const pad = (v: unknown, n: number) => String(v).padStart(n, "0");

// --- ICON model files: <dir>/{run}/{parameter}/<prefix>_{date}{run}_{time}...grib2.bz2
const lower = (v: unknown) => String(v).toLowerCase();
/** icon/icon-eu {time} slot → HHH_<PARAMETER>: the filename token is the parameter in
 *  uppercase (parameterUpper overrides it when the two differ). */
const timeUpper = (v: unknown, p: All) => `${pad(v, 3)}_${String(p.parameterUpper ?? p.parameter).toUpperCase()}`;

const iconParams = (runs: string[], hours: string, upper: boolean): ParamDef[] => [
  { name: "run", required: true, allowed: runs, example: "00", note: "model run hour (UTC); only the latest run per cycle hour is on the server" },
  { name: "parameter", required: true, example: "t_2m", encode: lower, pattern: "^[A-Za-z0-9_]+$", note: "lowercase variable name, e.g. t_2m, tot_prec, pmsl, relhum_2m, u_10m" },
  ...(upper
    ? [{ name: "parameterUpper", in: "path" as const, pattern: "^[A-Za-z0-9_]+$", note: "uppercase filename token when it differs from the parameter; default: parameter uppercased (T_2M)" }]
    : []),
  { name: "time", required: true, example: "000", pattern: "^\\d{1,3}$", encode: upper ? timeUpper : (v) => pad(v, 3), note: `forecast hour, ${hours}` },
  { name: "date", required: true, pattern: "^\\d{8}$", note: "run date YYYYMMDD (UTC); only the current run is kept (~24 h)" },
];

// --- Radar composites: one file per product and 5-minute step, kept ~48 h.
const RADAR: Record<string, [(t: RadarTime) => string, string]> = {
  wn: [(t) => `composite_wn_${t.ymd}_${t.hm}.tar`, "composite_wn__LATEST.tar"],
  hx: [(t) => `composite_hx_${t.ymd}_${t.hm}-hd5`, "composite_hx_LATEST-hd5"],
  rs: [(t) => `composite_rs_${t.ymd}_${t.hm}.tar`, "composite_rs_LATEST.tar"],
  rv: [(t) => `composite_rv_${t.ymd}_${t.hm}.tar`, "composite_rv_LATEST.tar"],
  dmax: [(t) => `composite_dmax_${t.ymd}_${t.hm}-hd5`, "composite_dmax_LATEST-hd5"],
  hg: [(t) => `HG${t.ymd.slice(2)}${t.hm}_000.bz2`, "HG_LATEST_000.bz2"],
  vii: [(t) => `composite_VII_${t.ymd}_${t.hm}-hd5`, "composite_VII_latest-hd5"],
  hymecng: [(t) => `composite_HymecNG_${t.ymd}_${t.hm}_000-hd5`, "composite_HymecNG_LATEST_000-hd5"],
  pg: [(t) => `raa00-pg_bfr26-${t.ymd.slice(2)}${t.hm}-dwd---bufr`, "raa00-pg_bfr26-latest-dwd---bufr"],
};
interface RadarTime {
  ymd: string;
  hm: string;
}
/** {date} slot → the product's filename for that 5-minute step (or its LATEST file). */
function radarFile(v: unknown, p: All): string {
  const product = String(p.product);
  const [pattern, latest] = RADAR[product] ?? [];
  if (!pattern) throw new Error(`dwd radar-composite: unknown product '${product}'.`);
  const s = String(v).trim();
  if (s.toLowerCase() === "latest") return latest!;
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`dwd radar-composite: date '${s}' is not an ISO time (e.g. 2026-09-25T12:00:00Z) or 'latest'.`);
  const t = new Date(Math.floor(d.getTime() / 300_000) * 300_000).toISOString();
  return pattern({ ymd: t.slice(0, 10).replace(/-/g, ""), hm: t.slice(11, 16).replace(":", "") });
}

export const dwd: SourceDef = {
  source: "dwd",
  shape: "grid",
  agency: "Deutscher Wetterdienst (DWD)",
  description:
    "Deutscher Wetterdienst (DWD) Open Data — Germany's weather forecasts (ICON global/Europe/Germany model output as GRIB2, MOSMIX station forecasts), " +
    "precipitation radar composites, and daily climate station observations (temperature, precipitation, wind, sunshine).",
  variables: [
    "precipitation", "weather forecast", "forecast", "radar", "precipitation radar", "temperature", "wind", "pressure",
    "numerical weather prediction", "climate observations", "weather observations",
  ],
  regions: ["Germany", "Europe", "global"],
  quirks: "File server: returns whole files (GRIB2.bz2, KMZ, tar/HDF5/BUFR, zip). NWP keeps only the latest run per cycle; radar ~48 h.",
  datatypes: [
    {
      datatype: "icon-global",
      regions: ["global"],
      period: { start: "-P1D", end: "+P7D" },
      description: "ICON global model forecast: one variable at one forecast hour from the latest run, as a bzip2-compressed GRIB2 file on the icosahedral grid (~3 MB).",
      url: `${NWP}/icon/grib/{run}/{parameter}/icon_global_icosahedral_single-level_{date}{run}_{time}.grib2.bz2`,
      params: iconParams(["00", "06", "12", "18"], "000-078 hourly, then 3-hourly to 180", true),
      doc_url: "https://opendata.dwd.de/weather/nwp/icon/grib/",
      coverage: "global",
      temporal_res: "PT1H",
    },
    {
      datatype: "icon-eu",
      regions: ["Europe"],
      period: { start: "-P1D", end: "+P5D" },
      description: "ICON-EU model forecast for Europe: one variable at one forecast hour from the latest run, as a bzip2-compressed regular lat-lon GRIB2 file (~1 MB).",
      url: `${NWP}/icon-eu/grib/{run}/{parameter}/icon-eu_europe_regular-lat-lon_single-level_{date}{run}_{time}.grib2.bz2`,
      params: iconParams(["00", "06", "12", "18"], "000-078 hourly, then 3-hourly to 120", true),
      doc_url: "https://opendata.dwd.de/weather/nwp/icon-eu/grib/",
      coverage: "Europe",
      temporal_res: "PT1H",
    },
    {
      datatype: "icon-d2",
      regions: ["Germany"],
      period: { start: "-P1D", end: "+P2D" },
      description: "ICON-D2 high-resolution (2 km) forecast for Germany: one variable at one forecast hour from the latest 3-hourly run, as a bzip2-compressed GRIB2 file.",
      url: `${NWP}/icon-d2/grib/{run}/{parameter}/icon-d2_germany_regular-lat-lon_single-level_{date}{run}_{time}_2d_{parameter}.grib2.bz2`,
      params: iconParams(["00", "03", "06", "09", "12", "15", "18", "21"], "000-048", false),
      doc_url: "https://opendata.dwd.de/weather/nwp/icon-d2/grib/",
      coverage: "Germany and neighbors",
      temporal_res: "PT1H",
    },
    {
      datatype: "mosmix",
      regions: ["global"],
      period: { start: "now", end: "+P10D" },
      description: "MOSMIX-L statistical point forecast for one station (temperature, precipitation, wind, cloud, ~115 elements, 10 days), latest issue, as KMZ.",
      url: `${DWD}/weather/local_forecasts/mos/MOSMIX_L/single_stations/{station}/kml/MOSMIX_L_LATEST_{station}.kmz`,
      params: [{ name: "station", required: true, example: "10382", pattern: "^[A-Za-z0-9]+$", note: "MOSMIX station id, e.g. 10382 Berlin-Tegel, 10865, 10637, 10147" }],
      // Served as application/vnd.google-earth.kmz (a zip), not a type the engine treats
      // as binary by itself.
      response: { binary: true },
      doc_url: "https://www.dwd.de/EN/ourservices/met_application_mosmix/met_application_mosmix.html",
      granularity: "station",
    },
    {
      datatype: "radar-composite",
      regions: ["Germany"],
      period: { start: "-P2D", end: "now" },
      description: "German radar composite for one 5-minute step (precipitation/reflectivity products such as wn, rv, rs, hx), within the last ~48 h, as tar/HDF5/BUFR.",
      url: `${DWD}/weather/radar/composite/{product}/{date}`,
      params: [
        { name: "product", required: true, allowed: Object.keys(RADAR), example: "wn", note: "wn reflectivity; rv 5-minute precipitation (RADVOR); dmax maximum reflectivity; vii vertically integrated ice; hymecng hydrometeor class; hx, pg reflectivity (HDF5, BUFR); rs, hg see DWD's radar docs. Formats: wn/rv/rs tar, hx/dmax/vii/hymecng HDF5, hg bz2, pg BUFR" },
        { name: "date", required: true, encode: radarFile, example: "latest", note: "ISO time (UTC), rounded down to the 5-minute step, within ~48 h; or 'latest'" },
      ],
      doc_url: "https://opendata.dwd.de/weather/radar/composite/",
      coverage: "Germany",
      temporal_res: "PT5M",
    },
    {
      datatype: "cdc-daily-kl",
      regions: ["Germany"],
      period: { start: "-P550D", end: "-P1D" },
      description: "Daily climate observations for one German station over the last ~550 days (temperature mean/max/min, precipitation, sunshine, wind, snow depth), as zipped CSV.",
      url: `${DWD}/climate_environment/CDC/observations_germany/climate/daily/kl/recent/tageswerte_KL_{station}_akt.zip`,
      params: [{ name: "station", required: true, example: "00433", pattern: "^\\d{1,5}$", encode: (v) => pad(v, 5), note: "DWD station id (5 digits), e.g. 00433 Berlin-Tempelhof, 01766, 03379" }],
      doc_url: "https://opendata.dwd.de/climate_environment/CDC/observations_germany/climate/daily/kl/recent/",
      granularity: "station",
      temporal_res: "P1D",
    },
  ],
};
