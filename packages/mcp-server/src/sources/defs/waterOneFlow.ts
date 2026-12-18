// CUAHSI WaterOneFlow 1.1: SOAP web services, one .asmx per HIS network under
// hydroportal.cuahsi.org. `sourceType` picks the network by HydroLang's label. Runs on the
// native adapter (retrievers/wateroneflow.ts), which sends each method's args in WSDL
// order (ArrayOfString site lists included) and normalizes GetValues* WaterML.
// GetValuesForASiteObject is left out: hydroportal answers it "No Data Available" (or with
// no values) for every site and period, on the NWIS networks and GHCN alike, including
// ones GetValues returns data for (live 2026-09-28).
// Docs: https://his.cuahsi.org/wofws.html, https://hydroportal.cuahsi.org/nwisdv/cuahsi_1_1.asmx?WSDL

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";
import { NETWORKS, retrieveWaterOneFlow } from "../../retrievers/wateroneflow.ts";

const URL_TEMPLATE = "https://hydroportal.cuahsi.org/{network}/cuahsi_1_1.asmx";
const DOCS = "https://his.cuahsi.org/wofws.html";

const sourceType: ParamDef = {
  name: "sourceType",
  allowed: Object.keys(NETWORKS),
  example: "USGS Daily Values",
  note: "HIS network (HydroLang label); default Ipswich HydroServer. Codes are prefixed by the network, e.g. NWISDV:05454500.",
};

const site = (note: string, required = true): ParamDef => ({ name: "site", required, example: "NWISDV:05454500", note });
const variable: ParamDef = { name: "variable", required: true, example: "NWISDV:00060/DataType=MEAN", note: "NETWORK:varcode, e.g. NWISDV:00060/DataType=MEAN" };
const startDate: ParamDef = { name: "startDate", required: true, type: "date", example: "2024-01-01" };
const endDate: ParamDef = { name: "endDate", required: true, type: "date", example: "2024-01-31" };
const valuesParams: ParamDef[] = [
  { name: "location", required: true, example: "NWISDV:05454500", note: "NETWORK:sitecode" },
  variable,
  startDate,
  endDate,
];

const method = (datatype: string, description: string, params: ParamDef[], more: Partial<DatatypeDef> = {}): DatatypeDef => ({
  datatype,
  description,
  method: "POST",
  url: URL_TEMPLATE,
  params: [sourceType, ...params],
  doc_url: DOCS,
  ...more,
});

export const waterOneFlow: SourceDef = {
  source: "waterOneFlow",
  shape: "station",
  agency: "CUAHSI",
  description:
    "CUAHSI WaterOneFlow — SOAP services of the HIS networks on hydroportal.cuahsi.org (USGS daily/unit values and groundwater, " +
    "NOAA GHCN, NLDAS forcings, CDEC, CoCoRaHS, LTER and university watersheds): site metadata, variable definitions and time-series values as WaterML.",
  variables: ["streamflow", "discharge", "precipitation", "groundwater", "water_level", "temperature", "water_quality"],
  regions: ["US"],
  native: retrieveWaterOneFlow,
  datatypes: [
    method("GetValues", "Time-series values for one site, one variable and a date range, as WaterML 1.1.", valuesParams, { granularity: "station", period: { end: "now" } }),
    method("GetValuesObject", "Time-series values for one site, one variable and a date range (inline WaterML object).", valuesParams, { granularity: "station", period: { end: "now" } }),
    method("GetSiteInfo", "Metadata for one site (location, and the series of variables measured there), as WaterML 1.1.", [site("NETWORK:sitecode")]),
    method("GetSiteInfoObject", "Metadata for one site (location and its series), as an inline WaterML object.", [site("NETWORK:sitecode")]),
    method("GetSiteInfoMultpleObject", "Metadata for several sites (location and their series), as an inline WaterML object.", [
      { ...site("list of NETWORK:sitecode (array, or comma-separated)"), type: "array", example: "NWISDV:05454500,NWISDV:05455100" },
    ]),
    method("GetSites", "Sites on the network (all of them, or just the listed ones), as WaterML 1.1.", [
      { ...site("list of NETWORK:sitecode (array, or comma-separated); omit to list every site on the network", false), type: "array" },
    ]),
    method("GetSitesObject", "Sites on the network (all of them, or just the listed ones), as an inline WaterML object.", [
      { ...site("list of NETWORK:sitecode (array, or comma-separated); omit to list every site on the network", false), type: "array" },
    ]),
    method(
      "GetSitesByBoxObject",
      "Sites on the network inside a lat/long bounding box, optionally with their series catalog, as an inline WaterML object.",
      [
        { name: "west", required: true, type: "number", example: "-91.7" },
        { name: "south", required: true, type: "number", example: "41.6" },
        { name: "east", required: true, type: "number", example: "-91.4" },
        { name: "north", required: true, type: "number", example: "41.8" },
        { name: "IncludeSeries", required: true, allowed: ["true", "false"], example: "false", note: "true also lists each site's series" },
      ],
      { spatial_query: "bbox" }
    ),
    method("GetVariableInfo", "Metadata for one variable code (name, units, medium, data type), as WaterML 1.1.", [variable]),
    method("GetVariableInfoObject", "Metadata for one variable code, as an inline WaterML object.", [variable]),
    method("GetVariables", "Every variable measured on the network (codes, names, units), as WaterML 1.1.", []),
    method("GetVariablesObject", "Every variable measured on the network, as an inline WaterML object.", []),
  ],
};
