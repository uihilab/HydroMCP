// CUAHSI HIS Central: the SOAP 1.1 catalog of every registered WaterOneFlow service
// (which networks, variables and series exist in a box). HydroLang's SOAP path only runs
// in a browser; these are the WSDL's own operations and element names. Docs (WSDL):
// https://hiscentral.cuahsi.org/webservices/hiscentral.asmx?WSDL

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";

const HISC = "https://hiscentral.cuahsi.org/webservices/hiscentral.asmx";
const NS = "http://hiscentral.cuahsi.org/20100205/";
const DOCS = `${HISC}?WSDL`;

/** SeriesRecord elements (series catalog), or the count GetCountOrData returns. */
function hiscRecords(b: unknown): unknown[] | null {
  if (typeof b !== "string") return null;
  if (/<SeriesRecord[\s>]/.test(b)) return [1];
  const n = /<nseries>(\d+)<\/nseries>/.exec(b);
  if (n) return Number(n[1]) > 0 ? [1] : [];
  // An empty result element: <GetSeriesCatalogForBox2Result />.
  if (/<\w+Result\s*\/>/.test(b)) return [];
  return null;
}

/** A SOAP fault that came back with a 200. */
function soapFault(b: unknown): string | null {
  if (typeof b !== "string") return null;
  const m = /<faultstring>([\s\S]*?)<\/faultstring>/.exec(b);
  return m ? m[1].replace(/\s+/g, " ").slice(0, 300) : null;
}

const box: ParamDef[] = [
  { name: "xmin", in: "body", required: true, type: "number", example: "-91.7", note: "west longitude" },
  { name: "xmax", in: "body", required: true, type: "number", example: "-91.4", note: "east longitude" },
  { name: "ymin", in: "body", required: true, type: "number", example: "41.6", note: "south latitude" },
  { name: "ymax", in: "body", required: true, type: "number", example: "41.8", note: "north latitude" },
];
const conceptKey: ParamDef = { name: "conceptKey", in: "body", as: "conceptKeyword", example: "Discharge", note: "a concept from GetSearchableConcepts" };
const networkID: ParamDef = {
  name: "networkID",
  in: "body",
  as: "networkIDs",
  example: "1",
  note: "comma-separated ServiceIDs from GetWaterOneFlowServiceInfo (1 = NWIS daily values)",
};
const dates = (required: boolean): ParamDef[] => [
  { name: "startDate", in: "body", as: "beginDate", required, example: "01/01/2000", note: "MM/DD/YYYY" },
  { name: "endDate", in: "body", required, example: "12/31/2024", note: "MM/DD/YYYY" },
];
const cvFilters: ParamDef[] = [
  { name: "sampleMedium", in: "body", example: "Surface Water", note: "a term from GetControlledVocabulary(SampleMedium)" },
  { name: "dataType", in: "body", example: "Average", note: "a term from GetControlledVocabulary(DataType)" },
  { name: "valueType", in: "body", example: "Field Observation", note: "a term from GetControlledVocabulary(ValueType)" },
];

// Every string argument of GetCountOrData and GetSeriesCatalogForBox2/3 must be present in
// the SOAP body, empty when unused: omitting conceptKeyword or networkIDs is a
// NullReferenceException fault (HTTP 500). So the optional ones default to "" (sent empty).
const emptyWhenUnused = (p: ParamDef): ParamDef => (p.required ? p : { ...p, default: "" });
const op = (datatype: string, description: string, params: ParamDef[], more: Partial<DatatypeDef> = {}): DatatypeDef => ({
  datatype,
  description,
  url: HISC,
  body: "soap",
  soap: { namespace: NS },
  params: params.map(emptyWhenUnused),
  response: { records: hiscRecords, error: soapFault },
  doc_url: DOCS,
  ...more,
});

export const hisCentral: SourceDef = {
  source: "hisCentral",
  agency: "CUAHSI",
  description:
    "CUAHSI HIS Central — catalog of every registered WaterOneFlow service: which networks, variables (concepts) and time series exist inside a bounding box and date range, and where to fetch them (feeds waterOneFlow).",
  variables: ["series catalog", "data discovery", "controlled vocabulary", "hydrologic observations"],
  regions: ["US"],
  datatypes: [
    op("GetWaterOneFlowServiceInfo", "Every registered WaterOneFlow network: ServiceID, code, title, URL, organization, site/variable/value counts and extent.", [], {
      produces: ["hisCentral.network_id"],
    }),
    op("GetSearchableConcepts", "Every searchable variable concept name (the keywords conceptKey accepts).", []),
    op("GetControlledVocabulary", "Terms and counts of one controlled vocabulary (e.g. SampleMedium, DataType, ValueType, GeneralCategory).", [
      { name: "cvField", in: "body", required: true, example: "SampleMedium", note: "e.g. SampleMedium, DataType, ValueType, GeneralCategory" },
    ]),
    op(
      "GetCountOrData",
      "Number of time series in a bounding box matching the filters (getData=false), or the series themselves (getData=true), optionally faceted on the controlled vocabularies.",
      [
        ...box,
        { name: "getData", in: "body", required: true, allowed: ["true", "false"], example: "false", note: "false: only the count" },
        { name: "getFacetOnCV", in: "body", required: true, allowed: ["true", "false"], example: "false", note: "true: counts per controlled-vocabulary term" },
        ...cvFilters,
        { name: "generalCat", in: "body", as: "generalCategory", example: "Hydrology", note: "a term from GetControlledVocabulary(GeneralCategory)" },
        conceptKey,
        networkID,
        ...dates(false),
      ],
      {
        spatial_query: "bbox",
        // An unsent date goes as "" (see emptyWhenUnused), which HIS Central reads as the
        // earliest date: a start without an end faults "beginDateTime shoud be prior to endDateTime".
        check: (p) => (!p.startDate !== !p.endDate ? "startDate and endDate go together (MM/DD/YYYY); give both or neither." : null),
      }
    ),
    op(
      "GetSeriesCatalogForBox2",
      "Time series available in a bounding box and date range: network, site, variable code/name, period and value count, with the WaterOneFlow URL to fetch each.",
      [...box, conceptKey, networkID, ...dates(true)],
      { spatial_query: "bbox", consumes: ["hisCentral.network_id"] }
    ),
    op(
      "GetSeriesCatalogForBox3",
      "Same series catalog as GetSeriesCatalogForBox2, also filterable by sample medium, data type and value type.",
      [...box, conceptKey, networkID, ...dates(true), ...cvFilters],
      { spatial_query: "bbox", consumes: ["hisCentral.network_id"] }
    ),
  ],
};
