// FEMA OpenFEMA API v2 (no key). Docs: https://www.fema.gov/about/openfema/api
// OpenFEMA takes only OData-style $-params. A plain field=value param (HydroLang's
// `state=IA`) is silently ignored when alone — the first 1000 nationwide rows come back —
// and a 400 next to any $-param, so only the $-params are offered.

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";

const API = "https://www.fema.gov/api/open/v2";
const DOCS = "https://www.fema.gov/about/openfema/api";

/** The dataset's rows: `{metadata, <Entity>: [...]}` for json, a bare array for jsona. */
const rows = (entity: string) => (b: unknown) =>
  Array.isArray(b) ? b : b && typeof b === "object" ? ((b as Record<string, unknown[]>)[entity] ?? undefined) : undefined;

function params(filterEx: string, selectEx: string, orderEx: string): ParamDef[] {
  return [
    { name: "$filter", example: filterEx, note: "OData filter: eq ne gt ge lt le and or not in, contains/startswith; strings and ISO dates in single quotes" },
    { name: "$select", example: selectEx, note: "comma-separated fields to return" },
    { name: "$orderby", example: orderEx, note: "field [asc|desc], comma-separated" },
    { name: "$top", type: "number", example: "5", note: "rows to return; default 1000, max 10000" },
    { name: "$skip", type: "number", note: "rows to skip (paging)" },
    { name: "$count", type: "boolean", note: "true: put the total match count in metadata.count" },
    { name: "$format", allowed: ["json", "jsona", "jsonl", "csv", "parquet"], note: "default json; jsona is a bare array" },
    { name: "$metadata", type: "boolean", note: "false: drop the metadata block" },
  ];
}

const dataset = (datatype: string, entity: string, description: string, p: ParamDef[], docPage: string, quirks?: string): DatatypeDef => ({
  datatype,
  description,
  url: `${API}/${entity}`,
  params: p,
  response: { records: rows(entity) },
  doc_url: docPage,
  quirks,
});

export const fema: SourceDef = {
  source: "fema",
  agency: "FEMA",
  description:
    "FEMA OpenFEMA — US federal disaster declarations since 1953 (flood, hurricane, severe storm, …, by state/county) " +
    "and Public Assistance funded recovery projects, queried with OData $filter.",
  variables: ["disaster declarations", "disaster", "flood", "hazard", "public assistance"],
  regions: ["US"],
  datatypes: [
    {
      ...dataset(
      "disaster-declarations",
      "DisasterDeclarationsSummaries",
      "Federal disaster declarations (one row per declared county/area) with incident type, dates and programs declared, since 1953.",
      params("state eq 'IA' and incidentType eq 'Flood'", "disasterNumber,state,incidentType,declarationDate", "declarationDate desc"),
      "https://www.fema.gov/openfema-data-page/disaster-declarations-summaries-v2",
      "Filter on state (two-letter), incidentType (Flood, Hurricane, Severe Storm, …), declarationDate, designatedArea, fipsStateCode/fipsCountyCode."
    ),
      // Declarations since 1953-05-02, refreshed every 20 minutes.
      period: { start: "1953-05-02", end: "now" },
    },
    {
      ...dataset(
      "pa-funded-projects",
      "PublicAssistanceFundedProjectsDetails",
      "Public Assistance funded projects per disaster: applicant, county, damage category and obligated project amounts.",
      params("stateAbbreviation eq 'IA' and disasterNumber eq 4732", "disasterNumber,county,damageCategoryCode,projectAmount", "projectAmount desc"),
      "https://www.fema.gov/openfema-data-page/public-assistance-funded-projects-details-v2",
      "The state field here is stateAbbreviation (there is no `state`); filter by disasterNumber to keep results small."
    ),
      // Declarations from 1998-08-26, refreshed daily.
      period: { start: "1998-08-26", end: "now" },
    },
  ],
};
