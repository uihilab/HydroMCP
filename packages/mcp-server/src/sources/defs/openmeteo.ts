// Open-Meteo (no key; free non-commercial use under 10,000 calls/day). Three APIs on
// three hosts: the forecast, the ERA5 historical archive, and the GloFAS flood API. Docs:
// https://open-meteo.com/en/docs
// https://open-meteo.com/en/docs/historical-weather-api
// https://open-meteo.com/en/docs/flood-api

import type { ParamDef, ResponseDef, SourceDef, VocabEntry } from "../types.ts";

const CELL: ParamDef = {
  name: "cell_selection",
  allowed: ["land", "sea", "nearest"],
  note: "Grid-cell choice: land (default, prefers land cells with similar elevation), sea, or nearest.",
};
const TEMP_UNIT: ParamDef = { name: "temperature_unit", allowed: ["celsius", "fahrenheit"], note: "Default celsius." };
const PRECIP_UNIT: ParamDef = { name: "precipitation_unit", allowed: ["mm", "inch"], note: "Default mm." };

/** Every Open-Meteo error is `{error: true, reason}` (normally with a 400). */
const response = (key: "hourly" | "daily"): ResponseDef => ({
  error: (b) => ((b as { error?: boolean })?.error ? String((b as { reason?: unknown }).reason ?? "error") : null),
  records: (b) => {
    const o = b as Record<string, { time?: unknown[] } | undefined>;
    // A request for current conditions only has no time axis to count.
    if (!o || typeof o !== "object" || (!o.hourly && !o.daily && !o.minutely_15)) return undefined;
    return o[key]?.time ?? o.hourly?.time ?? o.daily?.time ?? o.minutely_15?.time;
  },
});

// Selector vocabularies: the variable each Open-Meteo code returns. Each entry
// is checked by the live sweep before find/describe_datasource offer it.
// https://open-meteo.com/en/docs, https://open-meteo.com/en/docs/historical-weather-api
const HOURLY_COMMON: VocabEntry[] = [
  { variable: "air_temperature", code: "temperature_2m", units: "°C", note: "at 2 m" },
  { variable: "relative_humidity", code: "relative_humidity_2m", units: "%" },
  { variable: "dew_point", code: "dew_point_2m", units: "°C" },
  { variable: "precipitation", code: "precipitation", units: "mm" },
  { variable: "snowfall", code: "snowfall", units: "cm" },
  { variable: "snow_depth", code: "snow_depth", units: "m" },
  { variable: "cloud_cover", code: "cloud_cover", units: "%" },
  { variable: "surface_pressure", code: "surface_pressure", units: "hPa" },
  { variable: "wind_speed", code: "wind_speed_10m", units: "km/h", note: "at 10 m" },
  { variable: "wind_direction", code: "wind_direction_10m", units: "°" },
  { variable: "wind_gust", code: "wind_gusts_10m", units: "km/h" },
  { variable: "solar_radiation", code: "shortwave_radiation", units: "W/m²" },
  { variable: "evapotranspiration", code: "et0_fao_evapotranspiration", units: "mm", note: "FAO-56 reference" },
  { variable: "vapor_pressure_deficit", code: "vapour_pressure_deficit", units: "kPa" },
];
const HOURLY_FORECAST: VocabEntry[] = [...HOURLY_COMMON, { variable: "soil_moisture", code: "soil_moisture_0_to_1cm", units: "m³/m³", note: "0-1 cm" }];
// The archive (ERA5) has other soil layers.
const HOURLY_ARCHIVE: VocabEntry[] = [...HOURLY_COMMON, { variable: "soil_moisture", code: "soil_moisture_0_to_7cm", units: "m³/m³", note: "0-7 cm" }];
const DAILY: VocabEntry[] = [
  { variable: "air_temperature", code: "temperature_2m_max", units: "°C", note: "daily maximum" },
  { variable: "air_temperature", code: "temperature_2m_min", units: "°C", note: "daily minimum" },
  { variable: "precipitation", code: "precipitation_sum", units: "mm" },
  { variable: "snowfall", code: "snowfall_sum", units: "cm" },
  { variable: "wind_speed", code: "wind_speed_10m_max", units: "km/h", note: "daily maximum" },
  { variable: "wind_gust", code: "wind_gusts_10m_max", units: "km/h", note: "daily maximum" },
  { variable: "solar_radiation", code: "shortwave_radiation_sum", units: "MJ/m²" },
  { variable: "evapotranspiration", code: "et0_fao_evapotranspiration", units: "mm", note: "FAO-56 reference" },
];

export const openmeteo: SourceDef = {
  source: "openmeteo",
  agency: "Open-Meteo",
  description:
    "Open-Meteo — free global weather API, no key: hourly/daily temperature forecast, precipitation, wind, humidity and soil moisture from many national models, ERA5 historical reanalysis back to 1940, and GloFAS river discharge forecasts and history.",
  // Primary measures first: find_datasource breaks ties on where the asked term sits.
  variables: [
    "temperature",
    "precipitation",
    "weather",
    "weather forecast",
    "temperature forecast",
    "forecast",
    "precipitation forecast",
    "rainfall",
    "wind",
    "humidity",
    "evapotranspiration",
    "soil moisture",
    "river discharge",
    "discharge",
    "flood forecast",
    "reanalysis",
  ],
  regions: ["global"],
  datatypes: [
    {
      datatype: "forecast",
      period: { start: "-P92D", end: "+P15D" },
      description:
        "Weather forecast (and recent past) for a point: hourly, daily or current values of temperature, precipitation, wind, humidity, soil moisture, evapotranspiration and more, from the best-fit or a chosen model.",
      url: "https://api.open-meteo.com/v1/forecast",
      params: [
        { name: "latitude", required: true, type: "number", example: "52.52" },
        { name: "longitude", required: true, type: "number", example: "13.41" },
        {
          name: "hourly",
          example: "temperature_2m",
          note: "Comma-separated variables, e.g. temperature_2m, precipitation, relative_humidity_2m, wind_speed_10m, soil_moisture_0_to_1cm, et0_fao_evapotranspiration.",
          vocabulary: HOURLY_FORECAST,
        },
        { name: "daily", example: "precipitation_sum", note: "Comma-separated, e.g. temperature_2m_max, precipitation_sum, et0_fao_evapotranspiration.", vocabulary: DAILY },
        { name: "current", example: "temperature_2m", note: "Comma-separated variables for current conditions." },
        { name: "models", note: "e.g. ecmwf_ifs025, gfs_seamless, icon_seamless, bom_access_global, meteofrance_seamless, jma_seamless; default best_match." },
        { name: "timezone", note: "IANA name (Europe/Berlin) or auto; default GMT." },
        TEMP_UNIT,
        { name: "wind_speed_unit", allowed: ["kmh", "ms", "mph", "kn"], note: "Default kmh." },
        PRECIP_UNIT,
        { name: "timeformat", allowed: ["iso8601", "unixtime"], note: "Default iso8601." },
        { name: "past_days", type: "number", note: "0-92 days before today." },
        { name: "forecast_days", type: "number", note: "0-16, default 7." },
        { name: "start_date", type: "date", note: "YYYY-MM-DD, with end_date, instead of past/forecast_days." },
        { name: "end_date", type: "date", note: "YYYY-MM-DD." },
        { name: "elevation", type: "number", units: "m", example: "50", note: "Overrides the DEM elevation used for downscaling." },
        CELL,
      ],
      response: response("hourly"),
      doc_url: "https://open-meteo.com/en/docs",
      temporal_res: "hourly",
      coverage: "global, up to 16 days ahead, ~3 months back",
      spatial_query: "point",
      granularity: "point",
    },
    {
      datatype: "historical",
      period: { start: "1940-01-01", end: "now" },
      description:
        "Historical weather for a point from reanalysis (ERA5, ERA5-Land, CERRA; 1940 to ~5 days ago): hourly or daily temperature, precipitation, wind, evapotranspiration and more.",
      url: "https://archive-api.open-meteo.com/v1/archive",
      params: [
        { name: "latitude", required: true, type: "number", example: "52.52" },
        { name: "longitude", required: true, type: "number", example: "13.41" },
        { name: "start_date", required: true, type: "date", example: "2024-06-01", note: "YYYY-MM-DD, from 1940-01-01." },
        { name: "end_date", required: true, type: "date", example: "2024-06-03", note: "YYYY-MM-DD." },
        { name: "hourly", example: "temperature_2m", note: "Comma-separated variables.", vocabulary: HOURLY_ARCHIVE },
        { name: "daily", example: "precipitation_sum", note: "Comma-separated, e.g. precipitation_sum, temperature_2m_max, et0_fao_evapotranspiration.", vocabulary: DAILY },
        { name: "models", note: "e.g. era5, era5_land, era5_seamless, ecmwf_ifs, cerra; default best_match." },
        { name: "timezone", example: "Europe/Berlin", note: "IANA name or auto; default GMT." },
        TEMP_UNIT,
        PRECIP_UNIT,
      ],
      response: response("daily"),
      doc_url: "https://open-meteo.com/en/docs/historical-weather-api",
      temporal_res: "hourly",
      coverage: "global, 1940 to ~5 days ago",
      spatial_query: "point",
      granularity: "point",
    },
    {
      datatype: "flood",
      period: { start: "1984-01-01", end: "+P6M" },
      description:
        "Daily river discharge (m³/s) at the river cell nearest a point from GloFAS: history from 1984 plus forecasts up to ~7 months, optionally the ensemble members or statistics.",
      url: "https://flood-api.open-meteo.com/v1/flood",
      params: [
        { name: "latitude", required: true, type: "number", example: "59.91" },
        { name: "longitude", required: true, type: "number", example: "10.75" },
        {
          name: "daily",
          required: true,
          allowed: [
            "river_discharge",
            "river_discharge_mean",
            "river_discharge_median",
            "river_discharge_max",
            "river_discharge_min",
            "river_discharge_p25",
            "river_discharge_p75",
          ],
          example: "river_discharge",
          note: "Statistics (mean/median/max/min/p25/p75) are over the forecast ensemble.",
          vocabulary: [{ variable: "discharge", code: "river_discharge", units: "m³/s" }],
        },
        { name: "start_date", type: "date", example: "2024-06-01", note: "YYYY-MM-DD, from 1984-01-01; with end_date." },
        { name: "end_date", type: "date", example: "2024-06-03" },
        { name: "past_days", type: "number" },
        { name: "forecast_days", type: "number", note: "Up to 210, default 92." },
        { name: "models", allowed: ["seamless_v4", "forecast_v4", "consolidated_v4", "seamless_v3", "forecast_v3", "consolidated_v3"], note: "Default seamless_v4." },
        { name: "ensemble", type: "boolean", example: "true", note: "Return all 50 ensemble members." },
        CELL,
      ],
      response: response("daily"),
      doc_url: "https://open-meteo.com/en/docs/flood-api",
      temporal_res: "daily",
      coverage: "global rivers, 5 km, 1984 to ~7 months ahead",
      spatial_query: "point",
      granularity: "point",
    },
  ],
};
