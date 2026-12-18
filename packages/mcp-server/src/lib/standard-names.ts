// The project's short vocabulary for "what does this number measure": the one variable
// table. Artifacts carry these keys as standard_name, and the catalog's
// selector vocabularies (ParamDef.vocabulary) map vendor codes to them.
//
// `kind` says how an artifact is stored ("timeseries") and `dtype` says how it
// is encoded ("float64"). Neither says whether the values are discharge, stage
// or rainfall, so nothing could range-check a series, match it against a
// published procedure's inputs, or refuse to compare stage with discharge.
//
// Short names are used everywhere in the server because a model gets them right
// more often than CF names. `cf` carries the CF standard name for the same
// quantity where one exists, so a NetCDF/GRIB export or an external consumer can
// be handed the conventional spelling without re-deriving it.

export interface QuantityDef {
  /** How people name it ("dew point"); the key underscored otherwise. */
  label?: string;
  /** Other names it's searched by ("streamflow" for discharge). find_datasource matches a
   *  query against the key, the label and these, on whole words. */
  aliases?: string[];
  /** CF standard name, where CF has one for this quantity. */
  cf?: string;
  /** Canonical units for the quantity, used when a tool has to pick one. */
  canonicalUnits: string;
  /** Physically plausible range in `canonicalUnits`, for deterministic checks. */
  plausible?: { min?: number; max?: number };
}

export const QUANTITIES = {
  discharge: {
    label: "discharge",
    aliases: ["streamflow", "stream flow", "river discharge", "flow"],
    cf: "water_volume_transport_in_river_channel",
    canonicalUnits: "m3/s",
    plausible: { min: 0 },
  },
  gage_height: {
    label: "gage height",
    aliases: ["stage", "gauge height", "river stage", "stream stage", "water level"],
    cf: "water_surface_height_above_reference_datum",
    canonicalUnits: "m",
  },
  reservoir_elevation: {
    label: "reservoir elevation",
    aliases: ["lake elevation", "reservoir level", "lake level", "pool elevation"],
    cf: "water_surface_height_above_reference_datum",
    canonicalUnits: "m",
  },
  water_temperature: {
    label: "water temperature",
    aliases: ["stream temperature", "river temperature"],
    cf: "sea_water_temperature",
    canonicalUnits: "degc",
    plausible: { min: -2, max: 45 },
  },
  air_temperature: {
    label: "air temperature",
    aliases: ["temperature", "air temp"],
    cf: "air_temperature",
    canonicalUnits: "degc",
    plausible: { min: -90, max: 60 },
  },
  precipitation: {
    label: "precipitation",
    aliases: ["rain", "rainfall", "precip"],
    cf: "lwe_thickness_of_precipitation_amount",
    canonicalUnits: "mm",
    plausible: { min: 0 },
  },
  precipitation_rate: {
    label: "precipitation rate",
    aliases: ["rain rate", "rainfall rate"],
    cf: "lwe_precipitation_rate",
    canonicalUnits: "mm/d",
    plausible: { min: 0 },
  },
  evaporation_rate: {
    label: "evaporation",
    aliases: ["evaporation rate"],
    cf: "lwe_water_evaporation_rate",
    canonicalUnits: "mm/d",
  },
  runoff: {
    label: "runoff",
    aliases: ["surface runoff"],
    cf: "surface_runoff_amount",
    canonicalUnits: "mm",
    plausible: { min: 0 },
  },
  elevation: {
    label: "elevation",
    aliases: ["terrain height", "altitude", "dem"],
    cf: "surface_altitude",
    canonicalUnits: "m",
  },
  groundwater_level: {
    label: "groundwater level",
    aliases: ["depth to water", "water table", "well water level"],
    cf: "depth_of_water_table",
    canonicalUnits: "m",
  },
  solar_radiation: {
    label: "solar radiation",
    aliases: ["shortwave radiation", "irradiance", "insolation", "global radiation"],
    cf: "surface_downwelling_shortwave_flux_in_air",
    canonicalUnits: "1",
    plausible: { min: 0 },
  },
  relative_humidity: {
    label: "relative humidity",
    aliases: ["humidity", "rh"],
    cf: "relative_humidity",
    canonicalUnits: "%",
    plausible: { min: 0, max: 100 },
  },
  wind_speed: {
    label: "wind speed",
    aliases: ["wind"],
    cf: "wind_speed",
    canonicalUnits: "m/s",
    plausible: { min: 0 },
  },
  // Water quality. No CF name for freshwater; "1" where the unit table has no anchor.
  specific_conductance: { label: "specific conductance", aliases: ["conductivity", "conductance"], canonicalUnits: "1", plausible: { min: 0 } },
  dissolved_oxygen: { label: "dissolved oxygen", aliases: ["oxygen"], canonicalUnits: "1", plausible: { min: 0 } },
  ph: { label: "pH", canonicalUnits: "1", plausible: { min: 0, max: 14 } },
  turbidity: { label: "turbidity", canonicalUnits: "1", plausible: { min: 0 } },
  nitrate: { label: "nitrate", aliases: ["nitrate nitrogen", "nitrate plus nitrite"], canonicalUnits: "1", plausible: { min: 0 } },
  phosphorus: { label: "phosphorus", aliases: ["total phosphorus", "phosphate"], canonicalUnits: "1", plausible: { min: 0 } },
  suspended_sediment: { label: "suspended sediment", aliases: ["suspended sediment concentration", "sediment"], canonicalUnits: "1", plausible: { min: 0 } },
  // Water stores.
  reservoir_storage: { label: "reservoir storage", aliases: ["reservoir volume", "lake storage", "storage"], canonicalUnits: "1", plausible: { min: 0 } },
  snow_water_equivalent: { label: "snow water equivalent", aliases: ["swe"], cf: "lwe_thickness_of_surface_snow_amount", canonicalUnits: "mm", plausible: { min: 0 } },
  snow_depth: { label: "snow depth", aliases: ["snow thickness"], cf: "surface_snow_thickness", canonicalUnits: "m", plausible: { min: 0 } },
  snowfall: { label: "snowfall", aliases: ["snow"], cf: "lwe_thickness_of_snowfall_amount", canonicalUnits: "mm", plausible: { min: 0 } },
  soil_moisture: { label: "soil moisture", aliases: ["soil water", "soil water content", "volumetric soil water"], cf: "volume_fraction_of_condensed_water_in_soil", canonicalUnits: "1", plausible: { min: 0, max: 1 } },
  evapotranspiration: { label: "evapotranspiration", aliases: ["et", "reference evapotranspiration", "potential evapotranspiration"], cf: "lwe_thickness_of_water_evapotranspiration_amount", canonicalUnits: "mm", plausible: { min: 0 } },
  // Computed by hydro.rainfallInterceptionModel from a stored rainfall series; no source publishes it.
  interception_loss: { label: "interception loss", aliases: ["canopy interception loss", "interception"], canonicalUnits: "mm", plausible: { min: 0 } },
  // Atmosphere.
  dew_point: { label: "dew point", aliases: ["dewpoint", "dew point temperature"], cf: "dew_point_temperature", canonicalUnits: "degc", plausible: { min: -90, max: 40 } },
  cloud_cover: { label: "cloud cover", aliases: ["cloudiness", "cloud fraction", "cloud amount"], cf: "cloud_area_fraction", canonicalUnits: "%", plausible: { min: 0, max: 100 } },
  wind_gust: { label: "wind gust", aliases: ["gust", "gusts", "wind gusts"], cf: "wind_speed_of_gust", canonicalUnits: "m/s", plausible: { min: 0 } },
  wind_direction: { label: "wind direction", cf: "wind_from_direction", canonicalUnits: "degree", plausible: { min: 0, max: 360 } },
  surface_pressure: { label: "surface pressure", aliases: ["air pressure", "pressure", "barometric pressure"], cf: "surface_air_pressure", canonicalUnits: "1", plausible: { min: 0 } },
  specific_humidity: { label: "specific humidity", cf: "specific_humidity", canonicalUnits: "1", plausible: { min: 0 } },
  vapor_pressure_deficit: { label: "vapor pressure deficit", aliases: ["vpd", "vapour pressure deficit"], cf: "water_vapor_saturation_deficit_in_air", canonicalUnits: "1", plausible: { min: 0 } },
  longwave_radiation: { label: "longwave radiation", aliases: ["downwelling longwave"], cf: "surface_downwelling_longwave_flux_in_air", canonicalUnits: "1", plausible: { min: 0 } },
  // Indices: unitless, and computed from another series, though a source may publish them too.
  standardized_anomaly: { label: "standardized anomaly", aliases: ["z-score", "standardized value"], canonicalUnits: "1" },
  standardized_precipitation_index: { label: "standardized precipitation index", aliases: ["spi"], canonicalUnits: "1", plausible: { min: -5, max: 5 } },
} satisfies Record<string, QuantityDef>;

export type StandardName = keyof typeof QUANTITIES;

export function isStandardName(name: string | undefined): name is StandardName {
  return !!name && name in QUANTITIES;
}

export function quantity(name: string | undefined): QuantityDef | undefined {
  return isStandardName(name) ? (QUANTITIES[name] as QuantityDef) : undefined;
}

/** How a variable is named in replies: its label, else the key with spaces. */
export function labelOf(name: StandardName): string {
  return (QUANTITIES[name] as QuantityDef).label ?? name.replace(/_/g, " ");
}

/** The names a variable is searched by: its key (as words), label and aliases. */
export function namesOf(name: StandardName): string[] {
  const q = QUANTITIES[name] as QuantityDef;
  return [...new Set([name.replace(/_/g, " "), q.label ?? "", ...(q.aliases ?? [])].filter(Boolean).map((n) => n.toLowerCase()))];
}

/** CF name for a short name, when CF has one. */
export function cfNameFor(name: string | undefined): string | undefined {
  return quantity(name)?.cf;
}

// --- Source-specific mappings -------------------------------------------------

/** USGS NWIS 5-digit parameter codes. Extend as datatypes are wired in. */
const USGS_PARAMETER_CODES: Record<string, StandardName> = {
  "00060": "discharge",
  "00061": "discharge",
  "00065": "gage_height",
  "00062": "reservoir_elevation",
  "00010": "water_temperature",
  "00020": "air_temperature",
  "00045": "precipitation",
  "00095": "specific_conductance",
  "00300": "dissolved_oxygen",
  "00400": "ph",
  "63680": "turbidity",
  "72019": "groundwater_level",
};

export function standardNameForUsgsParameter(code: string | undefined): StandardName | undefined {
  if (!code) return undefined;
  return USGS_PARAMETER_CODES[code.padStart(5, "0")];
}

/** NASA POWER parameter identifiers. */
const POWER_PARAMETERS: Record<string, StandardName> = {
  PRECTOTCORR: "precipitation_rate",
  PRECTOT: "precipitation_rate",
  T2M: "air_temperature",
  T2M_MAX: "air_temperature",
  T2M_MIN: "air_temperature",
  RH2M: "relative_humidity",
  WS2M: "wind_speed",
  WS10M: "wind_speed",
  ALLSKY_SFC_SW_DWN: "solar_radiation",
  CLRSKY_SFC_SW_DWN: "solar_radiation",
};

export function standardNameForPowerParameter(param: string | undefined): StandardName | undefined {
  if (!param) return undefined;
  return POWER_PARAMETERS[param.toUpperCase()];
}

/** Open-Meteo hourly/daily variable names. */
const OPENMETEO_VARIABLES: Record<string, StandardName> = {
  precipitation: "precipitation",
  precipitation_sum: "precipitation",
  rain: "precipitation",
  temperature_2m: "air_temperature",
  temperature_2m_max: "air_temperature",
  temperature_2m_min: "air_temperature",
  relative_humidity_2m: "relative_humidity",
  wind_speed_10m: "wind_speed",
  shortwave_radiation: "solar_radiation",
  river_discharge: "discharge",
};

export function standardNameForOpenMeteoVariable(name: string | undefined): StandardName | undefined {
  if (!name) return undefined;
  return OPENMETEO_VARIABLES[name.toLowerCase()];
}

/**
 * Name for a quantity the vocabulary doesn't cover yet.
 *
 * A source whose variable isn't mapped still has to be storable — refusing the
 * write would make adding a source a two-step job. The `unknown:` prefix keeps
 * the field honest: `quantity()` returns undefined for it, so no range check or
 * procedure precondition treats it as a known quantity, and it is visible in the
 * descriptor as something to map.
 */
export function unknownQuantity(variableName?: string): string {
  const slug = (variableName ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return slug ? `unknown:${slug}` : "unknown";
}
