// The discoverability query set: searches an agent would make, each with the
// sources that belong in find_datasource's top 5 (`must`) and the ones that must not show
// there (`mustNot`). It measures what search returns, not whether retrieval works (that's
// the live sweep). Sources are listed only where they really serve the variable.

export interface DiscoveryQuery {
  variable: string;
  region?: string;
  /** ISO-8601 duration, as find_datasource asks for it. */
  resolution?: string;
  /** Dates the data must reach, as find_datasource asks for them. */
  period?: string;
  /** station | grid | geometry. */
  shape?: string;
  must: string[];
  mustNot?: string[];
  /** Nothing in the catalog serves it: the result must be empty. */
  none?: boolean;
  /** Why the query is here (what it probes). */
  why?: string;
}

export const QUERIES: DiscoveryQuery[] = [
  // --- Streamflow, stage, forecasts --------------------------------------------------
  { variable: "streamflow", region: "US", must: ["usgs"], mustNot: ["prism", "nasapower"] },
  { variable: "discharge", region: "Sweden", must: ["smhi"] },
  { variable: "river discharge", must: ["openmeteo"], why: "global river discharge (GloFAS via Open-Meteo)" },
  { variable: "gage height", region: "US", must: ["usgs", "ifis"], mustNot: ["prism"] },
  { variable: "river stage forecast", region: "US", must: ["nws_prediction"] },
  { variable: "streamflow forecast", region: "US", must: ["nwm", "nws_prediction"] },
  { variable: "flood forecast", must: ["openmeteo"], mustNot: ["meteostat", "metno"], why: "weather 'forecast' synonym pulled in weather sources" },
  { variable: "water level", region: "England", must: ["eauk"] },
  { variable: "reservoir storage", region: "US", must: ["usgs"], mustNot: ["nhdplus", "hydro_geospatial"], why: "geometry sources don't hold storage" },
  { variable: "sea level", region: "Sweden", must: ["smhi"], mustNot: ["usgs", "hydroShare"] },
  { variable: "groundwater level", region: "US", must: ["usgs"] },

  // --- Precipitation --------------------------------------------------------------------
  { variable: "precipitation", region: "US", resolution: "P1D", must: ["noaa", "prism"] },
  { variable: "precipitation", region: "US", resolution: "PT1H", must: ["noaa", "aorc"], why: "resolution spelled PT1H / hourly / 1h in the defs" },
  // dwd is fine here: its ICON global model covers India.
  { variable: "rainfall", region: "India", must: ["imd", "chirps"], mustNot: ["eauk", "meteofrance"], why: "region only ranked, and global didn't match a country" },
  { variable: "rainfall", region: "Africa", must: ["tamsat", "chirps"] },
  { variable: "rainfall", region: "Australia", must: ["silo"] },
  { variable: "radar precipitation", region: "US", must: ["mrms"] },
  { variable: "precipitation radar", region: "Germany", must: ["dwd"] },
  { variable: "precipitation", region: "Colombia", must: ["ideam"] },
  { variable: "precipitation forcing", region: "US", resolution: "PT1H", must: ["aorc", "nldas"] },
  { variable: "snowfall", region: "US", must: ["noaa"] },

  // --- Long tail of wide sources (the selector vocabulary) --------------------------------
  { variable: "dew point", must: ["openmeteo", "nasapower"], why: "long-tail variable of wide sources" },
  { variable: "dew point", region: "Italy", must: ["meteoit"] },
  { variable: "cloud cover", must: ["openmeteo", "nasapower"], mustNot: ["hisCentral"] },
  { variable: "wind gust", must: ["openmeteo"] },
  { variable: "vapor pressure deficit", region: "US", must: ["prism"] },
  { variable: "solar radiation", must: ["nasapower"] },
  { variable: "relative humidity", must: ["nasapower", "openmeteo"] },
  { variable: "turbidity", region: "US", must: ["wqp", "usgs"] },
  { variable: "nitrate", region: "US", must: ["wqp"] },
  { variable: "dissolved oxygen", region: "US", must: ["wqp", "usgs"] },

  // --- Misleading single words ----------------------------------------------------------
  { variable: "snow water equivalent", region: "US", must: ["nwm"], mustNot: ["aemet", "wbd", "nhdplus", "wqp", "worldbank"], why: "'water' matched every water source" },
  { variable: "water temperature", region: "US", must: ["usgs"], mustNot: ["prism", "nasapower"], why: "'temperature' matched air temperature" },
  { variable: "water temperature", region: "Sweden", must: ["smhi"] },
  // A gauge attribute, not a measured variable: only checks nothing precipitation-related shows.
  { variable: "drainage area", region: "US", must: [], mustNot: ["chirps", "prism", "mrms"], why: "'drainage' contains 'rain'" },

  // --- Temperature and weather ------------------------------------------------------------
  { variable: "air temperature", region: "US", resolution: "P1D", must: ["noaa", "prism"] },
  { variable: "temperature", region: "Japan", must: ["jma"] },
  { variable: "temperature", region: "Finland", must: ["fmi"] },
  { variable: "weather forecast", region: "Norway", must: ["metno"] },
  { variable: "weather forecast", region: "France", must: ["meteofrance"] },
  { variable: "weather forecast", region: "US", resolution: "PT1H", must: ["nws", "hrrr"] },
  { variable: "snow depth", must: ["meteostat"] },
  { variable: "reanalysis", must: ["ecmwf", "openmeteo"] },
  { variable: "seasonal forecast", must: ["ecmwf"] },
  { variable: "climate projections", must: ["ecmwf", "worldbank"] },
  { variable: "wave height", must: ["metno"] },

  // --- Land surface, soil, evapotranspiration ---------------------------------------------
  { variable: "soil moisture", must: ["openmeteo"] },
  { variable: "soil organic carbon", must: ["isric"] },
  { variable: "soil texture", must: ["isric"] },
  { variable: "evapotranspiration", region: "US", must: ["epa"] },
  { variable: "evapotranspiration", region: "Australia", must: ["silo"] },

  // --- Geometry and hydrography -----------------------------------------------------------
  { variable: "elevation", region: "US", must: ["threedep"] },
  { variable: "watershed boundary", region: "US", must: ["wbd", "nldi"] },
  { variable: "upstream basin", region: "US", must: ["nldi"] },
  { variable: "stream network", region: "US", must: ["nhdplus", "nldi"] },
  { variable: "surface water extent", must: ["hydro_geospatial"] },

  // --- Hazards ------------------------------------------------------------------------------
  { variable: "drought", region: "US", must: ["drought"] },
  { variable: "drought index", region: "Argentina", must: ["sissa"] },
  { variable: "flood warnings", region: "UK", must: ["eauk"] },
  { variable: "flood damage", region: "Iowa", must: ["flooddamage_dt", "mitigation_dt"] },
  { variable: "disaster declarations", region: "US", must: ["fema"] },
  { variable: "earthquake", region: "Japan", must: ["jma"] },
  { variable: "earthquake", region: "Indonesia", must: ["bmkg"] },
  { variable: "tropical cyclone", region: "India", must: ["imd"] },
  { variable: "typhoon", region: "Korea", must: ["kma"] },
  { variable: "air quality", region: "Finland", must: ["fmi"] },

  // --- As a small model phrases them: filler words, informal regions, a fine resolution --------
  { variable: "water quality samples", region: "Iowa", must: ["wqp"], why: "'samples' made the all-words match fail" },
  { variable: "streamflow data", region: "US", must: ["usgs"] },
  { variable: "streamflow", region: "Midwest", must: ["usgs"], mustNot: ["smhi", "eauk"], why: "an informal region" },
  { variable: "precipitation", region: "US", resolution: "PT15M", must: ["noaa"], mustNot: ["prism", "nldas"], why: "coarser-only sources left out" },

  // --- Dates and shape (period, shape) ------------------------------------------------------------
  { variable: "precipitation", region: "US", period: "1950/1960", must: ["noaa", "prism"], mustNot: ["mrms", "hrrr", "nldas", "nws"], why: "archives that start later are left out" },
  { variable: "weather forecast", region: "Norway", period: "now/+P7D", must: ["metno"], mustNot: ["meteostat"], why: "a forecast window" },
  { variable: "air temperature", period: "1935", must: ["ecmwf"], mustNot: ["openmeteo", "nasapower"], why: "only CMIP6 historical runs (ecmwf climate-projections) reach back to 1935" },
  { variable: "precipitation", region: "US", shape: "station", must: ["noaa"], mustNot: ["prism", "mrms", "aorc"], why: "gauge data, not grids" },
  { variable: "precipitation", region: "US", shape: "grid", must: ["prism", "mrms"], mustNot: ["noaa"], why: "grids, not gauges" },
  { variable: "streamflow", region: "US", shape: "grid", must: ["nwm"], mustNot: ["usgs"], why: "modelled streamflow" },

  // --- Other ----------------------------------------------------------------------------------
  { variable: "fishing areas", must: ["fao"] },
  { variable: "gdp", must: ["worldbank"] },
  { variable: "electricity usage", must: [], none: true, why: "nothing serves it: the answer must be empty" },
];
