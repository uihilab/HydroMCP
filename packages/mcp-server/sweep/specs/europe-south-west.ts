import type { DomainSpec, EndpointSpec, ParamSpec, ParamValue } from "../lib/spec.ts";

// ---------------------------------------------------------------------------------------
// AEMET (Spain). Every param is a PATH segment in the vendor's OpenAPI spec
// (https://opendata.aemet.es/AEMET_OpenData_specification.json, 64 paths, all `in: path`),
// never a query-string param. Key goes in the `api_key` header. Every call is two-step:
// the API answers {descripcion, estado, datos, metadatos} and the data itself is at the
// `datos` URL (same host; the second GET counts against the quota too).
// ---------------------------------------------------------------------------------------
const AEMET = "https://opendata.aemet.es/opendata/api";
const AEMET_DOCS = ["https://opendata.aemet.es/dist/index.html", "https://opendata.aemet.es/AEMET_OpenData_specification.json"];
const AEMET_NOTE = "two-step: first response carries a `datos` URL that must be fetched for the data";

const idema = (o: Partial<ParamSpec> = {}): ParamSpec => ({ name: "idema", required: true, note: "EMA climatological indicativo (path)", ...o });
const MUNICIPIO_SAMPLES = ["08019", "41091", "46250"]; // Barcelona, Sevilla, Valencia (INE codes)
const AMBITO = ["esp", "and", "arn", "ast", "bal", "coo", "can", "cle", "clm", "cat", "val", "ext", "gal", "mad", "mur", "nav", "pva", "rio"];
const MOUNTAIN_AREAS = ["peu1", "nav1", "arn1", "cat1", "rio1", "arn2", "mad2", "gre1", "nev1"];

/** Météo-France SYNOP keeps ~5 days: a window from 2 days ago to yesterday, whole UTC hours. */
const mfHour = (daysAgo: number) => new Date(Math.floor(Date.now() / 86_400_000 - daysAgo) * 86_400_000).toISOString().replace(".000Z", "Z");

const aemetEndpoints: EndpointSpec[] = [
  // --- observación convencional ---
  {
    datatype: "stations",
    endpoint: `${AEMET}/observacion/convencional/datos/estacion/{idema}`,
    docs: AEMET_DOCS,
    note: `last 12 h of hourly obs for one station; ${AEMET_NOTE}`,
    params: [idema({ samples: ["0076", "5783", "C447A"] })],
    baseline: { idema: "3195" },
    extra: [{ id: "bad-idema", desc: "nonexistent station", params: { idema: "ZZZZ9" }, expect: "reject" }],
  },
  {
    datatype: "stations-all",
    endpoint: `${AEMET}/observacion/convencional/todas`,
    docs: AEMET_DOCS,
    note: AEMET_NOTE,
    params: [],
    baseline: {},
  },
  {
    datatype: "messages",
    endpoint: `${AEMET}/observacion/convencional/mensajes/tipomensaje/{tipomensaje}`,
    docs: AEMET_DOCS,
    note: `datos is a tar.gz of json+bufr bulletins (SYNOP/TEMP last 24 h, CLIMAT last 40 d); ${AEMET_NOTE}`,
    params: [{ name: "tipomensaje", required: true, enum: ["climat", "synop", "temp"] }],
    baseline: { tipomensaje: "synop" },
    extra: [{ id: "bad-type", desc: "unknown message type", params: { tipomensaje: "metar" }, expect: "reject" }],
  },
  // --- predicciones específicas ---
  {
    datatype: "forecast-municipality-daily",
    endpoint: `${AEMET}/prediccion/especifica/municipio/diaria/{municipio}`,
    docs: AEMET_DOCS,
    note: AEMET_NOTE,
    params: [{ name: "municipio", required: true, samples: MUNICIPIO_SAMPLES, note: "5-digit INE code" }],
    baseline: { municipio: "28079" },
    extra: [{ id: "bad-municipio", desc: "nonexistent municipality", params: { municipio: "99999" }, expect: "reject" }],
  },
  {
    datatype: "forecast-municipality-hourly",
    endpoint: `${AEMET}/prediccion/especifica/municipio/horaria/{municipio}`,
    docs: AEMET_DOCS,
    note: `hourly out to 48 h; ${AEMET_NOTE}`,
    params: [{ name: "municipio", required: true, samples: MUNICIPIO_SAMPLES, note: "5-digit INE code" }],
    baseline: { municipio: "28079" },
  },
  {
    datatype: "forecast-beach",
    endpoint: `${AEMET}/prediccion/especifica/playa/{playa}`,
    docs: [...AEMET_DOCS, "https://www.aemet.es/documentos/es/eltiempo/prediccion/playas/Playas_codigos.csv"],
    note: AEMET_NOTE,
    params: [{ name: "playa", required: true, samples: ["1101203", "2006904", "0301401"], note: "ID_PLAYA from Playas_codigos.csv" }],
    baseline: { playa: "0801905" },
    extra: [
      // HydroLang's example code; not in AEMET's beach list.
      { id: "hydrolang-example", desc: "HydroLang example playa=1100101 is not a listed beach", params: { playa: "1100101" }, expect: "reject" },
    ],
  },
  {
    datatype: "forecast-uv",
    endpoint: `${AEMET}/prediccion/especifica/uvi/{dia}`,
    docs: AEMET_DOCS,
    note: AEMET_NOTE,
    params: [{ name: "dia", required: true, enum: ["0", "1", "2", "3", "4"], note: "0 = today … 4 = D+4" }],
    baseline: { dia: "0" },
    extra: [{ id: "bad-dia", desc: "day offset beyond D+4", params: { dia: "9" }, expect: "reject" }],
  },
  {
    datatype: "forecast-mountain-area",
    endpoint: `${AEMET}/prediccion/especifica/montaña/pasada/area/{area}`,
    docs: AEMET_DOCS,
    note: `observed-conditions summary for the last 24-36 h ('pasada'); the per-day forecast is /area/{area}/dia/{dia}, which HydroLang lacks; ${AEMET_NOTE}`,
    params: [{ name: "area", required: true, enum: MOUNTAIN_AREAS }],
    baseline: { area: "arn1" },
    extra: [{ id: "hydrolang-example", desc: "HydroLang example area=py1 is not an AEMET area code", params: { area: "py1" }, expect: "reject" }],
  },
  // --- valores climatológicos ---
  {
    datatype: "daily-station",
    endpoint: `${AEMET}/valores/climatologicos/diarios/datos/fechaini/{fechaIniStr}/fechafin/{fechaFinStr}/estacion/{idema}`,
    docs: AEMET_DOCS,
    note: `dates AAAA-MM-DDTHH:MM:SSUTC; idema may be a comma list; ${AEMET_NOTE}`,
    params: [
      { name: "fechaIniStr", required: true },
      { name: "fechaFinStr", required: true },
      idema({ samples: ["0076", "5783", "3195,3129"] }),
    ],
    baseline: { fechaIniStr: "2026-08-01T00:00:00UTC", fechaFinStr: "2026-08-05T23:59:59UTC", idema: "3195" },
    extra: [
      { id: "reversed-dates", desc: "end before start", params: { fechaIniStr: "2026-08-05T00:00:00UTC", fechaFinStr: "2026-08-01T23:59:59UTC" }, expect: "reject" },
      { id: "bad-date-format", desc: "plain YYYY-MM-DD instead of …THH:MM:SSUTC", params: { fechaIniStr: "2026-08-01", fechaFinStr: "2026-08-05" }, expect: "reject" },
    ],
  },
  {
    datatype: "clima-daily-all",
    endpoint: `${AEMET}/valores/climatologicos/diarios/datos/fechaini/{fechaIniStr}/fechafin/{fechaFinStr}/todasestaciones`,
    docs: AEMET_DOCS,
    note: `all stations; keep the range to a day (AEMET caps the all-stations range); ${AEMET_NOTE}`,
    params: [
      { name: "fechaIniStr", required: true },
      { name: "fechaFinStr", required: true },
    ],
    baseline: { fechaIniStr: "2026-08-01T00:00:00UTC", fechaFinStr: "2026-08-01T23:59:59UTC" },
  },
  {
    datatype: "clima-inventory-station",
    endpoint: `${AEMET}/valores/climatologicos/inventarioestaciones/estaciones/{estaciones}`,
    docs: AEMET_DOCS,
    note: AEMET_NOTE,
    params: [{ name: "estaciones", required: true, samples: ["0076", "3195,3129"], note: "comma list of indicativos" }],
    baseline: { estaciones: "3195" },
  },
  {
    datatype: "clima-inventory-all",
    endpoint: `${AEMET}/valores/climatologicos/inventarioestaciones/todasestaciones`,
    docs: AEMET_DOCS,
    note: AEMET_NOTE,
    params: [],
    baseline: {},
  },
  {
    datatype: "clima-monthly-annual",
    endpoint: `${AEMET}/valores/climatologicos/mensualesanuales/datos/anioini/{anioIniStr}/aniofin/{anioFinStr}/estacion/{idema}`,
    docs: AEMET_DOCS,
    note: `years AAAA; AEMET caps the span (≈36 months); ${AEMET_NOTE}`,
    params: [{ name: "anioIniStr", required: true }, { name: "anioFinStr", required: true }, idema({ samples: ["0076", "5783"] })],
    baseline: { anioIniStr: "2024", anioFinStr: "2024", idema: "3195" },
  },
  {
    datatype: "clima-normals",
    endpoint: `${AEMET}/valores/climatologicos/normales/estacion/{idema}`,
    docs: AEMET_DOCS,
    note: `1991-2020 normals; ${AEMET_NOTE}`,
    params: [idema({ samples: ["0076", "5783"] })],
    baseline: { idema: "3195" },
  },
  {
    datatype: "clima-extremes",
    endpoint: `${AEMET}/valores/climatologicos/valoresextremos/parametro/{parametro}/estacion/{idema}`,
    docs: AEMET_DOCS,
    note: AEMET_NOTE,
    params: [{ name: "parametro", required: true, enum: ["P", "T", "V"], note: "precipitation / temperature / wind" }, idema()],
    baseline: { parametro: "T", idema: "3195" },
    extra: [{ id: "bad-parametro", desc: "unknown parameter code", params: { parametro: "X" }, expect: "reject" }],
  },
  // --- información satélite (images) ---
  {
    datatype: "sat-ndvi",
    endpoint: `${AEMET}/satelites/producto/nvdi`,
    docs: AEMET_DOCS,
    note: `vendor path is 'nvdi' (sic); weekly NOAA-19 NDVI image; ${AEMET_NOTE}`,
    params: [],
    baseline: {},
  },
  {
    datatype: "sat-sst",
    endpoint: `${AEMET}/satelites/producto/sst`,
    docs: AEMET_DOCS,
    note: `7-day composite SST image; ${AEMET_NOTE}`,
    params: [],
    baseline: {},
  },
  // --- mapas y gráficos ---
  {
    datatype: "map-analysis",
    endpoint: `${AEMET}/mapasygraficos/analisis`,
    docs: AEMET_DOCS,
    note: `latest surface-analysis chart (image); ${AEMET_NOTE}`,
    params: [],
    baseline: {},
  },
  {
    datatype: "map-significant",
    endpoint: `${AEMET}/mapasygraficos/mapassignificativos/fecha/{fecha}/{ambito}/{dia}`,
    docs: AEMET_DOCS,
    note: `vendor description ends "Hasta el 22/01/2020" — archive appears to stop there, so the baseline uses a date before it; ${AEMET_NOTE}`,
    params: [
      { name: "fecha", required: true, note: "AAAA-MM-DD" },
      { name: "ambito", required: true, enum: AMBITO },
      { name: "dia", required: true, enum: ["a", "b", "c", "d", "e", "f"], note: "D+0..D+2, 00-12 / 12-24" },
    ],
    baseline: { fecha: "2020-01-20", ambito: "esp", dia: "a" },
    extra: [{ id: "recent-date", desc: "date after the documented 22/01/2020 cut-off", params: { fecha: "2026-09-20" }, expect: "reject" }],
  },
  // --- maestro ---
  {
    datatype: "master-municipality",
    endpoint: `${AEMET}/maestro/municipio/{municipio}`,
    docs: AEMET_DOCS,
    note: `id as listed by /maestro/municipios ('id' + INE code); ${AEMET_NOTE}`,
    params: [{ name: "municipio", required: true, samples: ["id08019", "id41091"] }],
    baseline: { municipio: "id28079" },
  },
  {
    datatype: "master-municipalities",
    endpoint: `${AEMET}/maestro/municipios`,
    docs: AEMET_DOCS,
    note: AEMET_NOTE,
    params: [],
    baseline: {},
  },
  // --- productos climatológicos (PDF bulletins) ---
  {
    datatype: "product-water-balance",
    endpoint: `${AEMET}/productos/climatologicos/balancehidrico/{anio}/{decena}`,
    docs: AEMET_DOCS,
    note: `national 10-day water-balance bulletin (PDF); ${AEMET_NOTE}`,
    params: [
      { name: "anio", required: true },
      { name: "decena", required: true, note: "01..36" },
    ],
    baseline: { anio: "2025", decena: "01" },
    extra: [{ id: "bad-decena", desc: "decad out of range", params: { decena: "40" }, expect: "reject" }],
  },
  {
    datatype: "product-climate-summary",
    endpoint: `${AEMET}/productos/climatologicos/resumenclimatologico/nacional/{anio}/{mes}`,
    docs: AEMET_DOCS,
    note: `national monthly climate summary (PDF); ${AEMET_NOTE}`,
    params: [
      { name: "anio", required: true },
      { name: "mes", required: true, note: "mm" },
    ],
    baseline: { anio: "2025", mes: "01" },
  },
];

// ---------------------------------------------------------------------------------------
// UK Environment Agency flood-monitoring + water-quality APIs (no key).
// ---------------------------------------------------------------------------------------
const EA = "https://environment.data.gov.uk/flood-monitoring";
const EA_DOCS = ["https://environment.data.gov.uk/flood-monitoring/doc/reference"];
const WQ = "https://environment.data.gov.uk/water-quality";
const WQ_DOCS = ["https://environment.data.gov.uk/water-quality/api-docs", "https://environment.data.gov.uk/water-quality/openapi.json"];
const WQ_RETIRED =
  "legacy Water Quality Archive API retired 11 Dec 2025 (https://environment.data.gov.uk/support/announcements/275811447/1156939777); " +
  "old /water-quality/id/... paths now 404 (HTML). Replacement: /water-quality/sampling-point[/{pointNotation}/observation], see wq-* datatypes";

// /id/stations filters (doc reference §"Real time measurements"). Examples all hold for
// Welland-catchment stations (inside both baselines), so each one narrows the baseline instead of emptying it.
const stationParams: ParamSpec[] = [
  { name: "parameter", samples: ["level", "flow", "rainfall"], example: "flow", note: "short parameter name" },
  { name: "parameterName", example: "Flow" },
  { name: "qualifier", samples: ["Stage", "Downstream Stage", "Groundwater", "Tidal Level"], example: "Tidal Level" },
  { name: "label", example: "Hudds Mill", note: "exact match" },
  { name: "town", example: "Stamford" },
  { name: "catchmentName", note: "exact match" },
  { name: "riverName", note: "exact match" },
  { name: "stationReference", example: "E2647" },
  { name: "RLOIid", example: "6030" },
  { name: "search", example: "Bridge", note: "substring of label" },
  { name: "lat" },
  { name: "long" },
  { name: "dist", note: "km; only with lat+long (dist alone → 400)" },
  { name: "status", enum: ["Active", "Closed", "Suspended"] },
  { name: "type", enum: ["SingleLevel", "MultiTraceLevel", "Coastal", "Groundwater", "Meteorological"] },
  { name: "_view", enum: ["full"] },
  { name: "_limit", example: 5 },
  { name: "_offset", example: 5 },
];
const stationWhere: { name: string; alternatives: Record<string, ParamValue>[] } = {
  name: "where",
  alternatives: [{ catchmentName: "Welland" }, { riverName: "River Welland" }, { lat: 52.846, long: -0.1, dist: 5 }],
};

const eaukEndpoints: EndpointSpec[] = [
  {
    datatype: "flood-warnings",
    endpoint: `${EA}/id/floods`,
    docs: EA_DOCS,
    note: "current warnings only — the list is legitimately empty when nothing is in force (it was empty on 2026-09-25)",
    params: [
      { name: "min-severity", enum: ["1", "2", "3", "4"], note: "1 = severe … 4 = no longer in force; returns levels ≤ x" },
      { name: "county", note: "substring; comma list allowed" },
      { name: "lat" },
      { name: "long" },
      { name: "dist", note: "km, with lat+long" },
    ],
    baseline: {},
    oneOf: [{ name: "where", alternatives: [{ county: "Somerset" }, { lat: 51.05, long: -2.9, dist: 30 }] }],
  },
  {
    datatype: "flood-areas",
    endpoint: `${EA}/id/floodAreas`,
    docs: EA_DOCS,
    note: "HydroLang's endpoint '/id/floodAreas/context.jsonId' does not exist (400/404); the list is /id/floodAreas (default limit 500)",
    params: [
      { name: "lat" },
      { name: "long" },
      { name: "dist", note: "km" },
      { name: "_limit", example: 5 },
      { name: "_offset", example: 5 },
    ],
    baseline: { lat: 51.86, long: -2.24, dist: 5 },
    extra: [{ id: "search-unsupported", desc: "search is not a floodAreas filter (vendor 400)", params: { search: "Severn" }, expect: "reject" }],
  },
  {
    datatype: "flood-stations",
    endpoint: `${EA}/id/stations`,
    docs: EA_DOCS,
    params: stationParams,
    baseline: { catchmentName: "Welland" },
    oneOf: [stationWhere],
    extra: [{ id: "dist-alone", desc: "dist without lat/long (vendor 400)", params: { dist: 5 }, expect: "reject" }],
  },
  {
    datatype: "list-floodstations",
    endpoint: `${EA}/id/stations`,
    docs: EA_DOCS,
    note: "same vendor endpoint as flood-stations; HydroLang just exposes a different subset of its filters (baseline uses lat/long/dist, which this subset has)",
    params: stationParams,
    baseline: { lat: 52.7, long: -0.4, dist: 40 },
    oneOf: [{ name: "where", alternatives: [{ lat: 52.7, long: -0.4, dist: 40 }, { catchmentName: "Welland" }, { riverName: "River Welland" }] }],
  },
  {
    datatype: "data-floodstations",
    endpoint: `${EA}/data/readings`,
    docs: EA_DOCS,
    note: "readings kept ~4 weeks: roll the dated alternatives forward. latest/today are flags (vendor accepts =true)",
    params: [
      { name: "stationReference", example: "E2043" },
      { name: "latest" },
      { name: "today" },
      { name: "date" },
      { name: "startdate" },
      { name: "enddate" },
      { name: "parameter", samples: ["level", "flow"], example: "level" },
      { name: "qualifier", example: "Stage" },
      { name: "station", example: "http://environment.data.gov.uk/flood-monitoring/id/stations/E2043", note: "station URI" },
      { name: "_view", enum: ["full"] },
      { name: "_sorted", example: true },
      { name: "_limit", example: 10, note: "default 500, hard max 10000" },
    ],
    baseline: { stationReference: "E2043", latest: true },
    oneOf: [
      {
        name: "period",
        alternatives: [{ latest: true }, { today: true }, { date: "2026-09-20" }, { startdate: "2026-09-20", enddate: "2026-09-21" }],
      },
    ],
    extra: [
      { id: "since-unsupported", desc: "since is only for /id/measures|stations/{id}/readings (vendor 400 here)", params: { since: "2026-09-24T00:00:00Z" }, expect: "reject" },
      { id: "parameterName-unsupported", desc: "parameterName is in the doc summary table but the vendor 400s it on data/readings", params: { parameterName: "Water Level" }, expect: "reject" },
    ],
  },
  {
    datatype: "list-wq-sampling",
    endpoint: `${WQ}/id/sampling-point`,
    docs: WQ_DOCS,
    status: "retired",
    note: WQ_RETIRED,
    params: [{ name: "lat" }, { name: "lon" }, { name: "easting" }, { name: "northing" }, { name: "dist" }],
    baseline: { lat: 51.86, lon: -2.24, dist: 5 },
  },
  {
    datatype: "data-wqsite",
    endpoint: `${WQ}/id/sampling-point/{id}/measurements`,
    docs: WQ_DOCS,
    status: "retired",
    note: WQ_RETIRED,
    params: [{ name: "id", required: true }, { name: "startDate" }, { name: "endDate" }, { name: "year" }, { name: "purpose" }],
    baseline: { id: "AN-WAL01", startDate: "2020-01-01", endDate: "2020-12-31" },
  },
  // Replacements for the two retired WQ datatypes (new keys; not in HydroLang/catalog).
  {
    datatype: "wq-sampling-points",
    endpoint: `${WQ}/sampling-point`,
    docs: WQ_DOCS,
    note: "new WQ API: requires Accept: application/ld+json or application/geo+json (default Accept → 404 HTML, application/json → 400)",
    params: [
      { name: "latitude" },
      { name: "longitude" },
      { name: "radius", note: "km" },
      { name: "easting" },
      { name: "northing" },
      { name: "limit", example: 5, note: "max 250" },
      { name: "skip", example: 2 },
      { name: "samplingPointStatus", samples: ["O", "C"], note: "status notation (O open, C closed)" },
      { name: "samplingPointType", example: "FJ", note: "type notation (FJ freshwater canals)" },
      { name: "pointNotation" },
      { name: "prefLabel", example: "GLOUCESTER & SHARPNESS CANAL - LLANTHONY BRIDGE" },
      { name: "region", note: "region notation, e.g. MD; not combinable with area/subArea or a location" },
      { name: "area", example: "4", note: "area notation" },
      { name: "subArea", example: "4-C", note: "sub-area notation" },
    ],
    baseline: { latitude: 51.86, longitude: -2.24, radius: 2 },
    oneOf: [
      {
        name: "where",
        alternatives: [
          { latitude: 51.86, longitude: -2.24, radius: 2 },
          { easting: 382650, northing: 218140, radius: 2 },
          { pointNotation: "MD-00020730" },
          { region: "MD", limit: 5 },
        ],
      },
    ],
  },
  {
    datatype: "wq-observations",
    endpoint: `${WQ}/sampling-point/{pointNotation}/observation`,
    docs: WQ_DOCS,
    note: "same Accept requirement as wq-sampling-points; limit max 250 (default 100)",
    params: [
      { name: "pointNotation", required: true },
      { name: "date" },
      { name: "dateFrom" },
      { name: "dateTo" },
      { name: "determinand", example: "2921", note: "determinand notation; comma list allowed" },
      { name: "samplingPurpose", example: "MN", note: "purpose notation" },
      { name: "sampleMaterialType", example: "2AZZ", note: "material notation" },
      { name: "complianceOnly", example: true },
      { name: "limit", example: 5 },
      { name: "skip", example: 5 },
    ],
    baseline: { pointNotation: "MD-00020730", dateFrom: "2024-01-01", dateTo: "2024-12-31" },
    oneOf: [{ name: "period", alternatives: [{ dateFrom: "2024-01-01", dateTo: "2024-12-31" }, { date: "2024-02-26" }] }],
  },
];

// ---------------------------------------------------------------------------------------
// Météo-France public API portal. Gateway answers 404 for unknown paths even without a
// key and 401 for known ones — that is how the HydroLang paths below were checked.
// ---------------------------------------------------------------------------------------
const MF = "https://public-api.meteofrance.fr/public";
const MF_WCS_DOCS = [
  "https://confluence-meteofrance.atlassian.net/wiki/spaces/OpenDataMeteoFrance/pages/854032416",
  "https://portail-api.meteofrance.fr/",
];
// Model runs are kept 5 days: roll the run date in the coverageId forward.
const RUN = "2026-09-25T00.00.00Z";
const wcsParams = (): ParamSpec[] => [
  { name: "service", required: true, enum: ["WCS"] },
  { name: "version", required: true, enum: ["2.0.1"] },
  { name: "coverageId", vendorName: "coverageid", required: true, note: "<PARAM>__<LEVEL_TYPE>___<run YYYY-MM-DDTHH.MM.SSZ>[_PTnH]; from GetCapabilities" },
  { name: "subset", required: true, note: "repeat subset= per axis: time(..), height/pressure(..), lat(a,b), long(a,b); result must be 2D" },
  { name: "format", required: true, enum: ["image/tiff", "application/wmo-grib"] },
];

const meteofranceEndpoints: EndpointSpec[] = [
  {
    datatype: "arome",
    endpoint: `${MF}/arome/1.0/wcs/MF-NWP-HIGHRES-AROME-001-FRANCE-WCS/GetCoverage`,
    docs: MF_WCS_DOCS,
    note: "WCS returns GeoTIFF/GRIB only (HydroLang's default format=application/json is not offered); runs kept 5 days",
    params: wcsParams(),
    baseline: {
      service: "WCS",
      version: "2.0.1",
      coverageId: `TEMPERATURE__SPECIFIC_HEIGHT_LEVEL_ABOVE_GROUND___${RUN}`,
      subset: ["time(2026-09-25T12:00:00Z)", "height(2)", "lat(48.5,49)", "long(2,2.5)"],
      format: "image/tiff",
    },
    extra: [
      {
        id: "wind-gust",
        desc: "another coverage (10 m gust)",
        params: { coverageId: `WIND_SPEED_GUST__SPECIFIC_HEIGHT_LEVEL_ABOVE_GROUND___${RUN}`, subset: ["time(2026-09-25T12:00:00Z)", "height(10)", "lat(48.5,49)", "long(2,2.5)"] },
      },
      { id: "bad-coverage", desc: "nonexistent coverageId", params: { coverageId: `NOT_A_FIELD__GROUND_OR_WATER_SURFACE___${RUN}` }, expect: "reject" },
    ],
  },
  {
    datatype: "arpege",
    endpoint: `${MF}/arpege/1.0/wcs/MF-NWP-GLOBAL-ARPEGE-025-GLOBE-WCS/GetCoverage`,
    docs: MF_WCS_DOCS,
    note: "HydroLang's MF-NWP-GLOBAL-ARPEGE-05-GLOBE-WCS does not exist (gateway 404); live services are -025-GLOBE and -01-EUROPE",
    params: wcsParams(),
    baseline: {
      service: "WCS",
      version: "2.0.1",
      coverageId: `TEMPERATURE__SPECIFIC_HEIGHT_LEVEL_ABOVE_GROUND___${RUN}`,
      subset: ["time(2026-09-25T12:00:00Z)", "height(2)", "lat(48,49)", "long(2,3)"],
      format: "image/tiff",
    },
  },
  {
    datatype: "observation-synop",
    endpoint: `${MF}/DPObs/v2/synop`,
    docs: ["https://confluence-meteofrance.atlassian.net/wiki/spaces/OpenDataMeteoFrance/pages/853639294"],
    note: "HydroLang's /DPPObs/v1/models/synop does not exist (gateway 404). Without dates → last 5 days; no id_station → all stations",
    params: [
      { name: "id_station", samples: ["07149", "07110,07120"], note: "5-digit WMO id(s), comma list" },
      { name: "date_debut", example: mfHour(2), note: "AAAA-MM-JJThh:00:00Z" },
      { name: "date_fin", example: mfHour(1) },
      { name: "format", required: true, enum: ["json", "csv", "geojson"] },
    ],
    baseline: { id_station: "07149", format: "json" },
  },
  {
    datatype: "vigilance",
    endpoint: `${MF}/DPVigilance/v1/cartevigilance/encours`,
    docs: ["https://confluence-meteofrance.atlassian.net/wiki/spaces/OpenDataMeteoFrance/pages/854065168"],
    note: "current metropole vigilance map (JSON), no params. HydroLang's /DPVigilance/v1/map?domain=… does not exist (gateway 404); siblings: textesvigilance/encours, vignettenationale-J-et-J1/encours",
    params: [],
    baseline: {},
  },
  {
    datatype: "radar-mosaic",
    endpoint: `${MF}/DPRadar/v1/mosaiques/{zone}/observations/{observation}/produit`,
    docs: ["https://confluence-meteofrance.atlassian.net/wiki/spaces/OpenDataMeteoFrance/pages/853639355"],
    note: "latest product only (BUFR/HDF5, gz); zones listed by /mosaiques. HydroLang's /DPPrecip/v1/map/mosaic does not exist (gateway 404); no dateTime on the vendor side",
    params: [
      { name: "domain", vendorName: "zone", required: true, note: "path; METROPOLE or an outre-mer zone from /mosaiques" },
      { name: "observation", required: true, enum: ["REFLECTIVITE", "LAME_D_EAU"] },
      { name: "maille", enum: ["500", "1000"], note: "grid metres; 500 only for LAME_D_EAU" },
    ],
    baseline: { domain: "METROPOLE", observation: "LAME_D_EAU" },
    extra: [{ id: "bad-maille", desc: "maille other than 500/1000 (vendor 400)", params: { maille: "250" }, expect: "reject" }],
  },
];

// ---------------------------------------------------------------------------------------
// MeteoNetwork (Italy). Only v3 is live: GET, `Authorization: Bearer <token>` (token from
// POST /v3/login). The v1/v2 xml_rpc/jsonrpc services are marked DEPRECATED and answer
// 200 with an empty body; v1/v2 tokens (MT…) are not valid for v3.
// ---------------------------------------------------------------------------------------
const MNW = "https://api.meteonetwork.it/v3";
const MNW_DOCS = ["https://api.meteonetwork.it/documentation.html", "https://api.meteonetwork.it/swagger.yaml", "https://www.meteonetwork.it/supporto/meteonetwork-api/"];
const MNW_RETIRED =
  "v1/v2 JSON-RPC API: docs page http://api.meteonetwork.it/docs/ is marked DEPRECATED; endpoint now returns 200 with an empty body. " +
  "Replacement: v3 (Bearer token) /data-daily/{station_code}, /data-daily and /stations (lat/lon/range, country; BULK token)";
const legacy = (datatype: string, method: string, params: ParamSpec[], baseline: Record<string, string | number>): EndpointSpec => ({
  datatype,
  endpoint: `http://api.meteonetwork.it/xml_rpc/public/jsonrpc/${method}`,
  docs: ["http://api.meteonetwork.it/docs/", ...MNW_DOCS.slice(0, 1)],
  status: "retired",
  note: MNW_RETIRED,
  params,
  baseline,
});

const meteoitEndpoints: EndpointSpec[] = [
  {
    datatype: "station-daily",
    endpoint: `${MNW}/data-daily/{station_code}`,
    docs: MNW_DOCS,
    note: "GET with station_code in the PATH; HydroLang POSTs a JSON body to /v3/data-daily, which the vendor answers 405. Throttled 5 req/min",
    params: [
      { name: "station_code", required: true, note: "e.g. lmb015 (vendor example)" },
      { name: "observation_date", example: "2026-09-20", note: "YYYY-MM-DD, default today" },
      { name: "data_quality", enum: ["true", "false"], note: "false disables QC filtering" },
    ],
    baseline: { station_code: "lmb015" },
    extra: [{ id: "bad-station", desc: "nonexistent station code", params: { station_code: "zzz999" }, expect: "reject" }],
  },
  legacy("stations-lastdays", "getDailyStationLastDays", [{ name: "stationCode", required: true }, { name: "stationValidity" }], { stationCode: "lmb015" }),
  legacy(
    "station-singledate",
    "getDailyStationSingleDate",
    [{ name: "stationCode", required: true }, { name: "date", required: true }, { name: "stationValidity" }],
    { stationCode: "lmb015", date: "2020-01-01" }
  ),
  legacy("stations-singledate", "getDailyStationsSingleDate", [{ name: "date", required: true }, { name: "stationValidity" }], { date: "2020-01-01" }),
  legacy(
    "stations-singledate-country",
    "getDailyStationsSingleDateByCountry",
    [{ name: "date", required: true }, { name: "countryCode", required: true }, { name: "stationValidity" }],
    { date: "2020-01-01", countryCode: "IT" }
  ),
  legacy(
    "NearStations",
    "getNearStations",
    [{ name: "lat", required: true }, { name: "lon", required: true }, { name: "range", required: true }, { name: "stationValidity" }],
    { lat: 45.4642, lon: 9.19, range: 10 }
  ),
  // New key: v3 realtime, the vendor's other per-station product (standard token).
  {
    datatype: "station-realtime",
    endpoint: `${MNW}/data-realtime/{station_code}`,
    docs: MNW_DOCS,
    note: "not in HydroLang; latest observation for one station. Throttled 5 req/min",
    params: [
      { name: "station_code", required: true },
      { name: "data_quality", enum: ["true", "false"] },
    ],
    baseline: { station_code: "lmb015" },
  },
];

export const europeSouthWest: DomainSpec = {
  domain: "europe-south-west",
  sources: [
    {
      source: "aemet",
      requiresKey: true,
      find: [
        { variable: "temperature", region: "Spain" },
        { variable: "precipitation", region: "Spain" },
      ],
      hosts: [
        {
          host: "opendata.aemet.es",
          concurrency: 1,
          minIntervalMs: 1500,
          basis: "AEMET FAQ 4.5: 'límite individual general para toda la API de 40 consultas por minuto' (https://opendata.aemet.es/centrodedescargas/faqs); the datos fetch counts too",
        },
      ],
      endpoints: aemetEndpoints,
    },
    {
      source: "eauk",
      find: [
        { variable: "flood", region: "UK" },
        { variable: "water_level", region: "England" },
        { variable: "water quality", region: "England" },
      ],
      hosts: [
        {
          host: "environment.data.gov.uk",
          concurrency: 1,
          minIntervalMs: 500,
          basis:
            "no documented rate limit; doc asks for cache-friendly use, and 503s were seen at ~1 req/s on 2026-09-25 — keep it sequential. " +
            "(The Water Quality API's gateway 403s User-Agents containing 'Agent', regardless of rate.)",
        },
      ],
      endpoints: eaukEndpoints,
    },
    {
      source: "meteofrance",
      requiresKey: true,
      find: [
        { variable: "temperature", region: "France" },
        { variable: "precipitation", region: "France" },
      ],
      hosts: [
        {
          host: "public-api.meteofrance.fr",
          concurrency: 1,
          minIntervalMs: 1200,
          basis:
            "per-API per-account quota, 50 req/min (100/min for some APIs in a 2026 trial), HTTP 429 beyond; MF asks to sequentialise (Confluence pages 1426423810, 457803452)",
        },
      ],
      endpoints: meteofranceEndpoints,
    },
    {
      source: "meteoit",
      requiresKey: true,
      find: [
        { variable: "temperature", region: "Italy" },
        { variable: "precipitation", region: "Italy" },
      ],
      hosts: [
        {
          host: "api.meteonetwork.it",
          concurrency: 1,
          minIntervalMs: 20000,
          basis:
            "usage policy: max 1 req/s, 1 thread; data-daily/{code} and data-realtime/{code} throttled to 5 req/min (swagger.yaml); " +
            "our token's responses carry X-RateLimit-Limit: 3 (2026-09-25). " +
            // Corrected 2026-09-25: the window is longer than a minute — X-RateLimit-Remaining went
            // 2→1→0 over three calls 90 s apart, and calls 21 s apart after a sweep all got 429.
            // Spacing above ~60 s would outlast the engine's fetch timeout while waiting at this
            // gate, so the sweep can't honour it: run meteoit alone (SWEEP_CONCURRENCY=1) and expect 429s after 3 calls.
            "Observed window is longer than 1 min (Remaining 2→1→0 at 90 s spacing); expect 429 after ~3 calls",
        },
      ],
      endpoints: meteoitEndpoints,
    },
  ],
};
