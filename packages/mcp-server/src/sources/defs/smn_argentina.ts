// Servicio Meteorológico Nacional (Argentina), no key.
//  - forecast / current-weather: the website's undocumented ws.smn.gob.ar backend.
//    Vendor-side 2026-09-25: Cloudflare 503 "No server is available" on every path (the
//    site moved to a JWT-gated ws1.smn.gob.ar/v1). Defined so they work if it returns.
//  - hourly-obs: the documented open-data download (fixed-width text files).
// Docs: https://www.smn.gob.ar/descarga-de-datos

import type { SourceDef } from "../types.ts";

const WS = "https://ws.smn.gob.ar/map_items";

export const smn_argentina: SourceDef = {
  source: "smn_argentina",
  agency: "Servicio Meteorológico Nacional (SMN Argentina)",
  description:
    "SMN Argentina — Argentina's national weather service: hourly station observations (temperature, humidity, pressure, " +
    "wind) and 5-day model forecasts as open-data files, plus the website's current-weather and 1–4 day forecast feeds.",
  variables: ["weather", "forecast", "temperature", "humidity", "pressure", "wind", "precipitation", "weather observations"],
  regions: ["Argentina"],
  datatypes: [
    {
      datatype: "forecast",
      period: { start: "now", end: "+P4D" },
      description: "Forecast for Argentine localities for the given day ahead (1–4), from the SMN website's map feed (JSON).",
      url: `${WS}/forecast/{days}`,
      params: [{ name: "days", required: true, allowed: ["1", "2", "3", "4"], example: "1", note: "Day ahead." }],
      response: { records: (b) => (Array.isArray(b) ? b : null) },
      doc_url: "https://www.smn.gob.ar/",
    },
    {
      datatype: "current-weather",
      period: { start: "-P1D", end: "now" },
      description: "Latest observed weather (temperature, humidity, pressure, wind, sky) at Argentine stations, from the SMN website's map feed (JSON).",
      url: `${WS}/weather`,
      params: [],
      response: { records: (b) => (Array.isArray(b) ? b : null) },
      doc_url: "https://www.smn.gob.ar/",
    },
    {
      datatype: "hourly-obs",
      period: { start: "2017-11-26", end: "+P4D" },
      description:
        "One SMN open-data file (fixed-width text): a day of hourly observations (temperature, humidity, pressure, wind) at every station, or a day's 5-day model forecast.",
      url: "https://ssl.smn.gob.ar/dpd/descarga_opendata.php",
      params: [
        {
          name: "file",
          required: true,
          pattern: "^[A-Za-z0-9_]+/[A-Za-z0-9_.-]+$",
          example: "observaciones/datohorario20260920.txt",
          note:
            "observaciones/datohorario{YYYYMMDD}.txt (hourly obs, all stations) or pron5d/pron{YYYYMMDD}.txt (5-day forecast); " +
            "observations go back to 2017-11-26, forecasts to 2018-01-01; today's observation file appears the next day.",
        },
      ],
      // A missing file is 200 text/html "…El archivo no existe."
      response: {
        error: (b) => (typeof b === "string" && /El archivo no existe/i.test(b.slice(0, 300)) ? "file does not exist (no file for that date/name)" : null),
      },
      doc_url: "https://www.smn.gob.ar/descarga-de-datos",
      temporal_res: "hourly",
    },
  ],
};
