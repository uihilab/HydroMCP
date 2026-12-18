// Japan Meteorological Agency, no key: the JMA XML Atom feeds (xml.kishou.go.jp), the
// Himawari tile imagery behind jma.go.jp/bosai/map.html, and the bosai JSON forecasts.
// Docs: https://xml.kishou.go.jp/xmlpull.html , https://www.jma.go.jp/bosai/forecast/
// Downloads over 10 GB/day get an IP blocked.

import type { DatatypeDef, SourceDef } from "../types.ts";

const FEED = "https://www.data.jma.go.jp/developer/xml/feed";
const FEED_DOCS = "https://xml.kishou.go.jp/xmlpull.html";

/** Atom feed entries (the feed is returned as XML text). */
const entries = (b: unknown) => (typeof b === "string" ? (b.match(/<entry[\s>]/g) ?? []) : null);

const feed = (datatype: string, file: string, description: string): DatatypeDef => ({
  datatype,
  description,
  url: `${FEED}/${file}`,
  params: [],
  response: { records: entries },
  doc_url: FEED_DOCS,
  // The feeds hold at least the last 10 minutes of bulletins; about 10 hours in practice.
  period: { start: "-PT10H", end: "now" },
});

const TIME = "^\\d{14}$";

export const jma: SourceDef = {
  source: "jma",
  agency: "Japan Meteorological Agency (JMA)",
  description:
    "Japan Meteorological Agency (JMA) — weather forecasts per forecast office, weather warnings and advisories, scheduled " +
    "bulletins, earthquake/tsunami/volcano information (JMA XML Atom feeds), and Himawari satellite imagery tiles.",
  variables: [
    "weather", "forecast", "weather warnings", "warnings", "advisories", "satellite imagery", "satellite", "himawari",
    "earthquake", "tsunami", "volcano", "temperature", "precipitation",
  ],
  regions: ["Japan", "Western Pacific"],
  datatypes: [
    feed(
      "feed-regular",
      "regular.xml",
      "Atom feed of JMA's scheduled XML bulletins (forecasts, observations summaries), updated every minute; each entry links to the bulletin XML."
    ),
    feed(
      "feed-extra",
      "extra.xml",
      "Atom feed of JMA's as-needed XML bulletins — weather warnings, advisories and special information; each entry links to the bulletin XML."
    ),
    feed(
      "tsunami-info",
      "eqvol.xml",
      "Atom feed of JMA's earthquake, tsunami and volcano bulletins (tsunami warnings/advisories are entries in it); each entry links to the bulletin XML."
    ),
    {
      datatype: "himawari-image",
      shape: "grid",
      period: { start: "-PT36H", end: "now" },
      description:
        "One Himawari-9 satellite image tile (JPEG) — infrared, visible, water vapor, true color or sandwich — for the full disk or the Japan area, from the last ~36 hours.",
      url: "https://www.jma.go.jp/bosai/himawari/data/satimg/{basetime}/{target}/{validtime}/{band}/{product}/{z}/{x}/{y}.jpg",
      params: [
        {
          name: "basetime",
          required: true,
          pattern: TIME,
          example: "20260925120000",
          note: "YYYYMMDDHHMMSS UTC frame time (full disk every 10 min, kept ~36 h; list: bosai/himawari/data/satimg/targetTimes_fd.json).",
        },
        { name: "target", required: true, example: "fd", note: "fd (full disk) | jp (Japan area; zoom 5+ tiles, e.g. z=5 x=28 y=12)." },
        { name: "validtime", required: true, pattern: TIME, example: "20260925120000", note: "Equals basetime for observations." },
        { name: "band", example: "B13", note: "B13 infrared, B03 visible, B08 water vapor, REP true color, SND sandwich. Needed (part of the URL)." },
        { name: "product", example: "TBB", note: "Tied to band: B13/B08 → TBB, B03 → ALBD, REP/SND → ETC. Needed (part of the URL)." },
        { name: "z", required: true, example: "3", note: "Tile zoom." },
        { name: "x", required: true, example: "7" },
        { name: "y", required: true, example: "3" },
      ],
      doc_url: "https://www.jma.go.jp/bosai/map.html#contents=himawari",
      temporal_res: "10-minute",
    },
    {
      datatype: "forecast-office",
      period: { start: "now", end: "+P7D" },
      description:
        "JMA's short-range (3-day) and weekly forecast for one forecast office's areas: weather, precipitation probability, wind, waves and min/max temperature (JSON).",
      url: "https://www.jma.go.jp/bosai/forecast/data/forecast/{office}.json",
      params: [
        {
          name: "office",
          required: true,
          pattern: "^\\d{6}$",
          example: "130000",
          note: "Forecast office code from bosai/common/const/area.json (130000 Tokyo, 270000 Osaka, 016000 Sapporo, 471000 Okinawa).",
        },
      ],
      response: { records: (b) => (Array.isArray(b) ? b : null) },
      doc_url: "https://www.jma.go.jp/bosai/forecast/",
      temporal_res: "daily",
    },
  ],
};
