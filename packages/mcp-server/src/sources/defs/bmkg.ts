// BMKG (Indonesia's met/geophysics agency) open data, no key: the adm4 village forecast
// API and the TEWS earthquake files. Both hosts allow 60 requests/min per IP.
// Docs: https://data.bmkg.go.id/prakiraan-cuaca/ , https://data.bmkg.go.id/gempabumi/
// The province DigitalForecast XML files (forecast-province) were discontinued (301 to the
// portal home) and the air-quality file never existed, so neither is defined.

import type { SourceDef } from "../types.ts";

const TEWS = "https://data.bmkg.go.id/DataMKG/TEWS";
const quakes = (b: unknown) => {
  const g = (b as { Infogempa?: { gempa?: unknown } })?.Infogempa?.gempa;
  return Array.isArray(g) ? g : g ? [g] : [];
};

export const bmkg: SourceDef = {
  source: "bmkg",
  agency: "Badan Meteorologi, Klimatologi, dan Geofisika (BMKG)",
  description:
    "BMKG — Indonesia's meteorology and geophysics agency: 3-day, 3-hourly weather forecasts per village (temperature, humidity, " +
    "rain, cloud, wind) and the latest significant and felt earthquakes with tsunami potential.",
  variables: ["weather", "forecast", "temperature", "precipitation", "humidity", "wind", "earthquake", "tsunami", "seismic"],
  regions: ["Indonesia"],
  quirks: "60 requests per minute per IP. Attribution to BMKG is required.",
  datatypes: [
    {
      datatype: "forecast-adm4",
      period: { start: "now", end: "+P3D" },
      description:
        "3-day weather forecast at 3-hour steps (temperature, humidity, cloud cover, rain, wind, weather description) for one Indonesian village (level-IV admin code).",
      url: "https://api.bmkg.go.id/publik/prakiraan-cuaca",
      params: [
        {
          name: "adm4",
          required: true,
          pattern: "^\\d{2}\\.\\d{2}\\.\\d{2}\\.\\d{4}$",
          example: "31.71.03.1001",
          note: "Kepmendagri level-IV area code, e.g. 31.71.03.1001 Kemayoran (Jakarta), 32.73.01.1001 Bandung, 35.78.01.1001 Surabaya, 51.71.01.1001 Denpasar.",
        },
      ],
      response: { records: (b) => (b as { data?: unknown[] })?.data },
      doc_url: "https://data.bmkg.go.id/prakiraan-cuaca/",
      temporal_res: "3-hourly",
      spatial_query: "point",
    },
    {
      datatype: "earthquake-recent",
      period: { start: "-P1M", end: "now" },
      description:
        "The latest 15 earthquakes of magnitude 5.0+ in and around Indonesia: time, location, magnitude, depth, region and tsunami potential (gempaterkini).",
      // The JSON twin of the documented gempaterkini.xml: same records, structured.
      url: `${TEWS}/gempaterkini.json`,
      params: [],
      response: { records: quakes },
      doc_url: "https://data.bmkg.go.id/gempabumi/",
    },
    {
      datatype: "tsunami-potential",
      period: { start: "-P1M", end: "now" },
      description:
        "The latest 15 earthquakes felt in Indonesia, with location, magnitude, depth and felt intensity (MMI) by place (gempadirasakan); tsunami potential is carried on earthquake-recent.",
      url: `${TEWS}/gempadirasakan.json`,
      params: [],
      response: { records: quakes },
      doc_url: "https://data.bmkg.go.id/gempabumi/",
    },
  ],
};
