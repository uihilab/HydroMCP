// Korea Meteorological Administration, key-gated: the data.go.kr open APIs (apis.data.go.kr,
// `serviceKey` query param — a header is ignored) and, for PM10, the separate KMA API Hub
// (apihub.kma.go.kr, its own `authKey`). Docs:
// https://www.data.go.kr/data/15057210/openapi.do (ASOS hourly)
// https://www.data.go.kr/data/15084084/openapi.do (village forecast)
// https://www.data.go.kr/data/15043565/openapi.do (typhoon)
// https://apihub.kma.go.kr/ (PM10)
// Use data.go.kr's "Decoding" key in HYDRO_KEY_KMA (the engine URL-encodes it).

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";

const DATA_GO = "https://apis.data.go.kr/1360000";
const YMD = "^\\d{8}$";

type KmaBody = {
  response?: { header?: { resultCode?: string; resultMsg?: string }; body?: { items?: { item?: unknown[] } | "" } };
  OpenAPI_ServiceResponse?: { cmmMsgHeader?: { errMsg?: string; returnAuthMsg?: string } };
};

/** data.go.kr reports errors inside 200s: JSON resultCode ≠ "00", or an XML envelope
 *  (always XML for auth failures, whatever dataType was asked for). */
const kmaError = (b: unknown): string | null => {
  if (typeof b === "string") {
    const code = /<resultCode>(\d+)<\/resultCode>/.exec(b)?.[1];
    if (code && code !== "00") return `${code} ${/<resultMsg>([^<]*)</.exec(b)?.[1] ?? ""}`.trim();
    const auth = /<returnAuthMsg>([^<]*)</.exec(b)?.[1] ?? /<errMsg>([^<]*)</.exec(b)?.[1];
    return auth ?? null;
  }
  const o = b as KmaBody;
  if (o?.OpenAPI_ServiceResponse) return o.OpenAPI_ServiceResponse.cmmMsgHeader?.errMsg ?? "service error";
  const h = o?.response?.header;
  if (h?.resultCode && h.resultCode !== "00") return `${h.resultCode} ${h.resultMsg ?? ""}`.trim();
  return null;
};
const kmaItems = (b: unknown) => {
  const items = (b as KmaBody)?.response?.body?.items;
  if (items === undefined) return null;
  return items && typeof items === "object" && Array.isArray(items.item) ? items.item : [];
};

const paging: ParamDef[] = [
  { name: "pageNo", type: "number", example: "1" },
  { name: "numOfRows", type: "number", example: "24" },
  { name: "dataType", allowed: ["XML", "JSON"], example: "JSON", note: "Default XML." },
];

const dataGo = (d: Omit<DatatypeDef, "response">): DatatypeDef => ({ ...d, response: { error: kmaError, records: kmaItems } });

export const kma: SourceDef = {
  source: "kma",
  agency: "Korea Meteorological Administration (KMA)",
  description:
    "Korea Meteorological Administration (KMA) — hourly ASOS station observations (temperature, precipitation, humidity, " +
    "wind, pressure) since 1904, 5 km village-scale short-term weather forecasts, typhoon track bulletins, and PM10 dust " +
    "concentrations for South Korea (data.go.kr / KMA API Hub keys).",
  variables: [
    "temperature", "precipitation", "humidity", "wind", "pressure", "weather", "weather forecast", "forecast",
    "typhoon", "tropical cyclone", "dust", "pm10", "air quality",
  ],
  regions: ["South Korea", "Korea", "Western Pacific"],
  quirks: "data.go.kr dev accounts: 10,000 calls/day. PM10 (atmospheric-dust) is on the KMA API Hub, a separate key system.",
  // ENGINE-GAP: KMA uses two key systems — data.go.kr's `serviceKey` (apis.data.go.kr) and
  // the KMA API Hub's `authKey` (apihub.kma.go.kr, atmospheric-dust). The engine has one
  // key and one name per source, so only serviceKey is defined; atmospheric-dust goes out
  // without a key (401 "유효한 인증키가 아닙니다"). Needed: per-datatype auth (name + host +
  // its own env var, e.g. HYDRO_KEY_KMA_APIHUB).
  auth: { in: "query", name: "serviceKey", hosts: ["apis.data.go.kr"] },
  datatypes: [
    dataGo({
      datatype: "obs-asos",
      period: { start: "1904-04-01", end: "-P1D" },
      description: "Hourly ASOS surface observations (temperature, precipitation, humidity, wind, pressure, sunshine, snow) for one South Korean station, 1904 through yesterday.",
      url: `${DATA_GO}/AsosHourlyInfoService/getWthrDataList`,
      params: [
        ...paging,
        { name: "dataCd", required: true, allowed: ["ASOS"], example: "ASOS" },
        { name: "dateCd", required: true, allowed: ["HR"], example: "HR" },
        { name: "startDt", required: true, pattern: YMD, example: "20240601", note: "YYYYMMDD" },
        { name: "startHh", required: true, pattern: "^\\d{2}$", example: "01", note: "HH" },
        { name: "endDt", required: true, pattern: YMD, example: "20240601", note: "YYYYMMDD, at most yesterday" },
        { name: "endHh", required: true, pattern: "^\\d{2}$", example: "03", note: "HH" },
        { name: "stnIds", required: true, example: "108", note: "ASOS station id (108 Seoul, 159 Busan, 143 Daegu, 184 Jeju)." },
      ],
      doc_url: "https://www.data.go.kr/data/15057210/openapi.do",
      temporal_res: "hourly",
      granularity: "station",
    }),
    dataGo({
      datatype: "forecast-village",
      shape: "grid",
      period: { start: "-P1D", end: "+P4D" },
      description: "Short-term (village) forecast on KMA's 5 km grid — temperature, precipitation amount/probability/type, sky, humidity, wind — for 3 days from one base time (4 days from the 17, 20 and 23 KST runs; only about the last day of base times is served).",
      url: `${DATA_GO}/VilageFcstInfoService_2.0/getVilageFcst`,
      params: [
        ...paging.map((p) => (p.name === "numOfRows" ? { ...p, example: "100" } : p)),
        { name: "base_date", required: true, pattern: YMD, example: "20260924", note: "YYYYMMDD (KST), yesterday or today." },
        { name: "base_time", required: true, allowed: ["0200", "0500", "0800", "1100", "1400", "1700", "2000", "2300"], example: "2300", note: "HHMM (KST)." },
        { name: "nx", required: true, type: "number", example: "55", note: "Grid X (60 central Seoul, 98 Busan)." },
        { name: "ny", required: true, type: "number", example: "127", note: "Grid Y (127 central Seoul, 76 Busan)." },
      ],
      doc_url: "https://www.data.go.kr/data/15084084/openapi.do",
      temporal_res: "hourly",
      spatial_query: "point",
    }),
    dataGo({
      datatype: "typhoon-track",
      description: "Typhoon bulletins (position, central pressure, maximum wind, movement, forecast track) issued between two dates.",
      url: `${DATA_GO}/TyphoonInfoService/getTyphoonInfo`,
      params: [
        ...paging.map((p) => (p.name === "numOfRows" ? { ...p, example: "10" } : p)),
        { name: "fromTmFc", required: true, pattern: YMD, example: "20240820", note: "YYYYMMDD bulletin date" },
        { name: "toTmFc", required: true, pattern: YMD, example: "20240822", note: "YYYYMMDD" },
      ],
      doc_url: "https://www.data.go.kr/data/15043565/openapi.do",
    }),
    {
      datatype: "atmospheric-dust",
      shape: "station",
      period: { start: "2003-04-01", end: "now" },
      description: "PM10 (yellow dust) concentrations at KMA's monitoring stations over a time window (plain-text table, KMA API Hub).",
      url: "https://apihub.kma.go.kr/api/typ01/url/kma_pm10.php",
      params: [
        { name: "tm1", required: true, pattern: "^\\d{12}$", example: "202408010000", note: "Start, YYYYMMDDHHMI (KST)" },
        { name: "tm2", required: true, pattern: "^\\d{12}$", example: "202408010100", note: "End, YYYYMMDDHHMI (KST)" },
      ],
      response: {
        error: (b) => {
          const r = (b as { result?: { status?: number; message?: string } })?.result;
          return r?.status && r.status !== 200 ? `${r.status} ${r.message ?? ""}`.trim() : null;
        },
      },
      doc_url: "https://apihub.kma.go.kr/apiList.do?seqApi=2&seqApiSub=243&apiMov=PM10",
      temporal_res: "hourly",
    },
  ],
};
