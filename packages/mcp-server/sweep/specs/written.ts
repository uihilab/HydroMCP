// The domain specs written for the sources that come with HydroMCP, one file per domain, each with
// several sources and all their endpoints; a source taken out in src/sources/removed.ts is left
// out. Apart from index.ts, which adds the specs kept in definitions, because the catalog reads
// these while the definitions are still loading (src/catalog/not-offered.ts): a spec kept in a
// definition has live endpoints only, which the not-offered list does not hold.

import type { DomainSpec } from "../lib/spec.ts";
import { usgsWater } from "./usgs-water.ts";
import { hydrofabric } from "./hydrofabric.ts";
import { usModels } from "./us-models.ts";
import { usClimateHazards } from "./us-climate-hazards.ts";
import { globalSources } from "./global.ts";
import { europeSouthWest } from "./europe-south-west.ts";
import { europeNorth } from "./europe-north.ts";
import { intlMet } from "./intl-met.ts";
import { REMOVED_SOURCES } from "../../src/sources/removed.ts";

const WRITTEN: DomainSpec[] = [usgsWater, hydrofabric, usModels, usClimateHazards, globalSources, europeSouthWest, europeNorth, intlMet];

export const WRITTEN_DOMAINS: DomainSpec[] = Object.keys(REMOVED_SOURCES).length
  ? WRITTEN.map((d) => ({ ...d, sources: d.sources.filter((s) => !(s.source in REMOVED_SOURCES)) }))
  : WRITTEN;
