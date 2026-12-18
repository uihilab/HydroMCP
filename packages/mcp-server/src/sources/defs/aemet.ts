// AEMET OpenData (Spain). Every param is a PATH segment (the vendor's OpenAPI declares all
// 64 paths' params `in: path`; HydroLang sent them as query strings, which 404s), the key
// goes in the `api_key` header (OpenAPI components.securitySchemes.api_key: in header), and
// every call is two-step: the API answers {descripcion, estado, datos, metadatos} and the
// data itself is at the `datos` URL. Limit: 40 req/min for the whole API, datos fetch included.
// Docs: https://opendata.aemet.es/dist/index.html
// OpenAPI: https://opendata.aemet.es/AEMET_OpenData_specification.json

import type { DatatypeDef, ParamDef, ResponseDef, SourceDef } from "../types.ts";

const API = "https://opendata.aemet.es/opendata/api";
const DOCS = "https://opendata.aemet.es/dist/index.html";

interface Envelope {
  descripcion?: string;
  estado?: number;
  datos?: string;
}

// The datos bodies are `text/plain;charset=ISO-8859-15` (the engine honours the charset).
// `error` runs on both the envelope and the datos body: it fires only on an envelope shape
// ({estado ≠ 200}) and returns null for the data itself (an array, or an object without estado).
const twoStep: ResponseDef = {
  error: (b) => {
    const e = b as Envelope;
    return e && typeof e === "object" && !Array.isArray(e) && "estado" in e && typeof e.estado === "number" && e.estado !== 200
      ? `${e.estado}: ${e.descripcion ?? "no description"}`
      : null;
  },
  follow: (b) => (b as Envelope)?.datos,
  records: (b) => (Array.isArray(b) ? b : null),
};

// The maestro endpoints may answer with the data directly or with the datos envelope
// (the OpenAPI shows the envelope; unverified without a working key): follow when there
// is a pointer, keep the body when there isn't.
const direct: ResponseDef = { ...twoStep, followOptional: true };

const DATE_UTC = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}UTC$";
const YEAR = "^\\d{4}$";

const idema = (o: Partial<ParamDef> = {}): ParamDef => ({
  name: "idema",
  required: true,
  example: "3195",
  note: "station indicativo (climatological id), e.g. 3195 Madrid Retiro, 0076 Barcelona Aeropuerto, C447A Tenerife Norte",
  ...o,
});
const municipio: ParamDef = {
  name: "municipio",
  required: true,
  pattern: "^\\d{5}$",
  example: "28079",
  note: "5-digit INE municipality code, e.g. 28079 Madrid, 08019 Barcelona, 41091 Sevilla, 46250 Valencia",
};
const fechaIni: ParamDef = { name: "fechaIniStr", required: true, type: "date", pattern: DATE_UTC, example: "2026-08-01T00:00:00UTC", note: "AAAA-MM-DDTHH:MM:SSUTC" };
const fechaFin: ParamDef = { name: "fechaFinStr", required: true, type: "date", pattern: DATE_UTC, example: "2026-08-05T23:59:59UTC", note: "AAAA-MM-DDTHH:MM:SSUTC" };

const AMBITO = ["esp", "and", "arn", "ast", "bal", "coo", "can", "cle", "clm", "cat", "val", "ext", "gal", "mad", "mur", "nav", "pva", "rio"];
const MOUNTAIN_AREAS = ["peu1", "nav1", "arn1", "cat1", "rio1", "arn2", "mad2", "gre1", "nev1"];

const dt = (d: Omit<DatatypeDef, "response" | "doc_url"> & Partial<DatatypeDef>): DatatypeDef => ({
  response: twoStep,
  doc_url: DOCS,
  ...d,
});

export const aemet: SourceDef = {
  source: "aemet",
  agency: "Agencia Estatal de Meteorología (AEMET)",
  description:
    "AEMET (Spain's national weather service) — hourly station observations, municipality/beach/UV/mountain forecasts, " +
    "daily/monthly climatology, normals and extremes, satellite NDVI/SST, weather charts and water-balance bulletins for Spain.",
  variables: [
    "temperature",
    "precipitation",
    "wind",
    "humidity",
    "pressure",
    "snow",
    "weather_forecast",
    "uv_index",
    "climate_normals",
    "sea_surface_temperature",
    "ndvi",
    "water_balance",
  ],
  // Spain only; find's region hierarchy already places it in Europe.
  regions: ["Spain", "Canary Islands", "Balearic Islands"],
  quirks:
    "Two-step API: each call returns a `datos` URL which is then fetched for the data (both count against the 40 req/min limit). " +
    "All params are URL path segments; dates are AAAA-MM-DDTHH:MM:SSUTC.",
  auth: { in: "header", name: "api_key", hosts: ["opendata.aemet.es"] },
  datatypes: [
    // --- observación convencional ---
    dt({
      datatype: "stations",
      period: { start: "-PT12H", end: "now" },
      description: "Hourly observations (temperature, precipitation, wind, humidity, pressure) for the last 12 hours at one station.",
      url: `${API}/observacion/convencional/datos/estacion/{idema}`,
      params: [idema()],
      temporal_res: "hourly",
      granularity: "station",
      consumes: ["aemet.idema"],
    }),
    dt({
      datatype: "stations-all",
      shape: "station",
      period: { start: "-PT12H", end: "now" },
      description: "Hourly observations for the last 12 hours at every AEMET station.",
      url: `${API}/observacion/convencional/todas`,
      params: [],
      temporal_res: "hourly",
      produces: ["aemet.idema"],
    }),
    dt({
      datatype: "messages",
      shape: "station",
      period: { start: "-P40D", end: "now" },
      description: "Latest raw observation bulletins of one type (SYNOP/TEMP last 24 h, CLIMAT last 40 days), as a tar.gz of JSON and BUFR files.",
      url: `${API}/observacion/convencional/mensajes/tipomensaje/{tipomensaje}`,
      params: [{ name: "tipomensaje", required: true, allowed: ["climat", "synop", "temp"], example: "synop" }],
    }),
    // --- predicciones específicas ---
    dt({
      datatype: "forecast-municipality-daily",
      period: { start: "now", end: "+P6D" },
      description: "Daily weather forecast (7 days: sky, precipitation probability, temperature, wind, UV) for a Spanish municipality.",
      url: `${API}/prediccion/especifica/municipio/diaria/{municipio}`,
      params: [municipio],
      temporal_res: "daily",
      consumes: ["aemet.municipio"],
    }),
    dt({
      datatype: "forecast-municipality-hourly",
      period: { start: "now", end: "+P2D" },
      description: "Hourly weather forecast (out to 48 h: temperature, precipitation, snow, wind, humidity) for a Spanish municipality.",
      url: `${API}/prediccion/especifica/municipio/horaria/{municipio}`,
      params: [municipio],
      temporal_res: "hourly",
      consumes: ["aemet.municipio"],
    }),
    dt({
      datatype: "forecast-beach",
      period: { start: "now", end: "+P2D" },
      description: "Beach forecast (sky, wind, waves, air and water temperature, UV) for one Spanish beach.",
      url: `${API}/prediccion/especifica/playa/{playa}`,
      params: [
        {
          name: "playa",
          required: true,
          pattern: "^\\d{7}$",
          example: "0801905",
          note: "ID_PLAYA from https://www.aemet.es/documentos/es/eltiempo/prediccion/playas/Playas_codigos.csv, e.g. 1101203, 2006904, 0301401",
        },
      ],
      temporal_res: "daily",
    }),
    dt({
      datatype: "forecast-uv",
      period: { start: "now", end: "+P4D" },
      description: "Forecast maximum UV index for Spanish localities for one day (today … D+4).",
      url: `${API}/prediccion/especifica/uvi/{dia}`,
      params: [{ name: "dia", required: true, allowed: ["0", "1", "2", "3", "4"], example: "0", note: "0 = today … 4 = D+4" }],
      temporal_res: "daily",
    }),
    dt({
      datatype: "forecast-mountain-area",
      period: { start: "-PT36H", end: "now" },
      description: "Observed mountain weather for the last 24-36 h ('pasada') in one mountain area (Pyrenees, Picos de Europa, Gredos, Sierra Nevada, …).",
      url: `${API}/prediccion/especifica/montaña/pasada/area/{area}`,
      params: [
        {
          name: "area",
          required: true,
          allowed: MOUNTAIN_AREAS,
          example: "arn1",
          note: "peu1 Picos de Europa, nav1 Navarre Pyrenees, arn1 Aragon Pyrenees, cat1 Catalan Pyrenees, rio1 Ibérica riojana, arn2 Ibérica aragonesa, mad2 Guadarrama, gre1 Gredos, nev1 Sierra Nevada",
        },
      ],
    }),
    // --- valores climatológicos ---
    dt({
      datatype: "daily-station",
      period: { end: "-P1D", maxSpan: "P6M" },
      description: "Daily climatological values (mean/max/min temperature, precipitation, wind, sunshine, pressure) for one or more stations over a date range.",
      url: `${API}/valores/climatologicos/diarios/datos/fechaini/{fechaIniStr}/fechafin/{fechaFinStr}/estacion/{idema}`,
      params: [fechaIni, fechaFin, idema({ note: "station indicativo, or a comma list (3195,3129); e.g. 3195 Madrid Retiro, 0076 Barcelona Aeropuerto" })],
      temporal_res: "daily",
      granularity: "station",
      consumes: ["aemet.idema"],
      quirks: "The range is capped (about 6 months per request).",
    }),
    dt({
      datatype: "clima-daily-all",
      period: { end: "-P1D", maxSpan: "P15D" },
      description: "Daily climatological values for every station over a date range (at most 15 days per request; keep it short, the reply covers every station).",
      url: `${API}/valores/climatologicos/diarios/datos/fechaini/{fechaIniStr}/fechafin/{fechaFinStr}/todasestaciones`,
      params: [fechaIni, { ...fechaFin, example: "2026-08-01T23:59:59UTC" }],
      temporal_res: "daily",
      produces: ["aemet.idema"],
    }),
    dt({
      datatype: "clima-inventory-station",
      description: "Station metadata (name, province, location, altitude) for one or more climatological stations.",
      url: `${API}/valores/climatologicos/inventarioestaciones/estaciones/{estaciones}`,
      params: [{ name: "estaciones", required: true, example: "3195", note: "indicativo or comma list, e.g. 0076 or 3195,3129" }],
      consumes: ["aemet.idema"],
    }),
    dt({
      datatype: "clima-inventory-all",
      description: "Metadata (indicativo, name, province, location, altitude) for every AEMET climatological station.",
      url: `${API}/valores/climatologicos/inventarioestaciones/todasestaciones`,
      params: [],
      produces: ["aemet.idema"],
    }),
    dt({
      datatype: "clima-monthly-annual",
      period: { end: "-P1M", maxSpan: "P36M" },
      description: "Monthly and annual climatological summaries (temperature, precipitation, …) for one station over a span of years.",
      url: `${API}/valores/climatologicos/mensualesanuales/datos/anioini/{anioIniStr}/aniofin/{anioFinStr}/estacion/{idema}`,
      params: [
        { name: "anioIniStr", required: true, pattern: YEAR, example: "2024", note: "AAAA" },
        { name: "anioFinStr", required: true, pattern: YEAR, example: "2024", note: "AAAA; AEMET caps the span (about 3 years)" },
        idema({ note: "station indicativo, e.g. 3195, 0076, 5783" }),
      ],
      temporal_res: "monthly",
      granularity: "station",
      consumes: ["aemet.idema"],
    }),
    dt({
      datatype: "clima-normals",
      period: { start: "1991-01-01", end: "2020-12-31" },
      description: "1991-2020 monthly climate normals (temperature, precipitation, …) for one station.",
      url: `${API}/valores/climatologicos/normales/estacion/{idema}`,
      params: [idema({ note: "station indicativo, e.g. 3195, 0076, 5783" })],
      temporal_res: "monthly",
      granularity: "station",
      consumes: ["aemet.idema"],
    }),
    dt({
      datatype: "clima-extremes",
      period: { end: "now" },
      description: "Record extreme values of precipitation, temperature or wind, by month, for one station.",
      url: `${API}/valores/climatologicos/valoresextremos/parametro/{parametro}/estacion/{idema}`,
      params: [{ name: "parametro", required: true, allowed: ["P", "T", "V"], example: "T", note: "P precipitation, T temperature, V wind" }, idema()],
      granularity: "station",
      consumes: ["aemet.idema"],
    }),
    // --- información satélite (images) ---
    dt({
      datatype: "sat-ndvi",
      shape: "grid",
      period: { start: "-P7D", end: "now" },
      description: "Latest weekly NDVI (vegetation index) image for the Iberian Peninsula from NOAA-19.",
      url: `${API}/satelites/producto/nvdi`, // vendor's path is 'nvdi' (sic)
      params: [],
      temporal_res: "weekly",
    }),
    dt({
      datatype: "sat-sst",
      shape: "grid",
      period: { start: "-P7D", end: "now" },
      description: "Latest 7-day composite sea-surface-temperature image around Spain.",
      url: `${API}/satelites/producto/sst`,
      params: [],
      temporal_res: "weekly",
    }),
    // --- mapas y gráficos ---
    dt({
      datatype: "map-analysis",
      period: { start: "-P1D", end: "now" },
      description: "Latest surface-analysis weather chart (isobars and fronts), as an image.",
      url: `${API}/mapasygraficos/analisis`,
      params: [],
    }),
    dt({
      datatype: "map-significant",
      description: "Significant-weather forecast map for Spain or one region, for a 12-hour period (archive runs up to 22/01/2020).",
      url: `${API}/mapasygraficos/mapassignificativos/fecha/{fecha}/{ambito}/{dia}`,
      params: [
        { name: "fecha", required: true, type: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$", example: "2020-01-20", note: "AAAA-MM-DD; the vendor's archive stops at 2020-01-22" },
        { name: "ambito", required: true, allowed: AMBITO, example: "esp", note: "esp = Spain, else an autonomous-community code" },
        { name: "dia", required: true, allowed: ["a", "b", "c", "d", "e", "f"], example: "a", note: "a/b = D+0 00-12/12-24, c/d = D+1, e/f = D+2" },
      ],
    }),
    // --- maestro ---
    dt({
      datatype: "master-municipality",
      description: "Reference data (name, coordinates, altitude, population) for one Spanish municipality.",
      url: `${API}/maestro/municipio/{municipio}`,
      params: [{ name: "municipio", required: true, pattern: "^id\\d{5}$", example: "id28079", note: "'id' + 5-digit INE code, as listed by master-municipalities, e.g. id08019" }],
      response: direct,
    }),
    dt({
      datatype: "master-municipalities",
      description: "Reference data (id, name, coordinates, altitude) for every Spanish municipality; the id gives the INE code the forecasts take.",
      url: `${API}/maestro/municipios`,
      params: [],
      response: direct,
      produces: ["aemet.municipio"],
    }),
    // --- productos climatológicos (PDF bulletins) ---
    dt({
      datatype: "product-water-balance",
      period: { end: "now" },
      description: "National 10-day water-balance bulletin (soil moisture, precipitation, evapotranspiration) as a PDF.",
      url: `${API}/productos/climatologicos/balancehidrico/{anio}/{decena}`,
      params: [
        { name: "anio", required: true, pattern: YEAR, example: "2025", note: "AAAA" },
        { name: "decena", required: true, pattern: "^(0[1-9]|[12]\\d|3[0-6])$", example: "01", note: "10-day period of the year, 01..36" },
      ],
      temporal_res: "10-day",
    }),
    dt({
      datatype: "product-climate-summary",
      period: { end: "-P1M" },
      description: "National monthly climate summary (temperature and precipitation anomalies) as a PDF.",
      url: `${API}/productos/climatologicos/resumenclimatologico/nacional/{anio}/{mes}`,
      params: [
        { name: "anio", required: true, pattern: YEAR, example: "2025", note: "AAAA" },
        { name: "mes", required: true, pattern: "^(0[1-9]|1[0-2])$", example: "01", note: "mm" },
      ],
      temporal_res: "monthly",
    }),
  ],
};
