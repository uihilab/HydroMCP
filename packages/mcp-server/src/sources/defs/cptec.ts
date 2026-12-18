// CPTEC/INPE (Brazil) XML forecast services, no key. Docs: http://servicos.cptec.inpe.br/XML/
// Vendor-side 2026-09-25: every servicos.cptec.inpe.br URL (docs included) answers 403
// (CPTEC reports system instability). Defined anyway so it works when the service returns.

import type { SourceDef } from "../types.ts";

const XML = "https://servicos.cptec.inpe.br/XML";
const DOCS = "http://servicos.cptec.inpe.br/XML/";

/** CPTEC answers an unknown locality with an XML document holding "null"/"undefined" fields. */
const cptecError = (b: unknown): string | null =>
  typeof b === "string" && /<nome>\s*(null|undefined)\s*<\/nome>/i.test(b) ? "unknown locality (CPTEC returned an empty record)" : null;

export const cptec: SourceDef = {
  source: "cptec",
  agency: "CPTEC/INPE (Centro de Previsão de Tempo e Estudos Climáticos)",
  description:
    "CPTEC/INPE — Brazil's weather-forecast center: 4-day city forecasts (weather, min/max temperature, UV index) and " +
    "wave forecasts (wave height, direction, wind) for coastal Brazilian localities.",
  variables: ["weather", "forecast", "temperature", "wave height", "waves", "ocean", "wind"],
  regions: ["Brazil"],
  datatypes: [
    {
      datatype: "city-forecast",
      period: { start: "now", end: "+P3D" },
      description: "4-day forecast (weather condition, min/max temperature, UV index) for one Brazilian locality (XML).",
      url: `${XML}/cidade/{cityCode}/previsao.xml`,
      params: [
        {
          name: "cityCode",
          required: true,
          pattern: "^\\d+$",
          example: "244",
          note: "CPTEC locality id (244 São Paulo, 241 Rio de Janeiro); look ids up via servicos.cptec.inpe.br/XML/listaCidades?city=<name>.",
        },
      ],
      response: { error: cptecError },
      doc_url: DOCS,
      temporal_res: "daily",
    },
    {
      datatype: "wave-forecast",
      period: { start: "now", end: "+P5D" },
      description: "Wave forecast (wave height, direction, agitation, wind) for one coastal Brazilian locality and day (XML).",
      url: `${XML}/cidade/{cityCode}/dia/{day}/ondas.xml`,
      params: [
        { name: "cityCode", required: true, pattern: "^\\d+$", example: "241", note: "CPTEC locality id; coastal localities only (241 Rio de Janeiro)." },
        { name: "day", required: true, pattern: "^\\d$", example: "0", note: "Day offset from today (0 = today … 5)." },
      ],
      response: { error: cptecError },
      doc_url: DOCS,
    },
  ],
};
