// Milestone 4 conformance audit — RUN BEFORE relying on the gateway. Reports, per
// indexed Analyze component: how many static methods conform to the uniform
// { params, args, data } calling convention (safe to invoke), which don't (and why),
// and how many lack JSDoc. The gateway only marks conforming, documented methods
// invokable.

import { buildHydrolangIndex } from "../src/gateway/hydrolang-index.ts";

const { descriptors, audit } = await buildHydrolangIndex();
const line = (s = "") => console.log(s);

line("HydroLang Analyze — gateway conformance audit (master d8852888)\n");
let totalDocumented = 0;
let totalInvokable = 0;
for (const a of audit) {
  const documented = a.conforming + a.nonConforming.length;
  totalDocumented += documented;
  totalInvokable += a.conforming;
  line(`## analyze.${a.component}`);
  line(`  static methods (total):    ${a.total}`);
  line(`  documented (JSDoc):        ${documented}`);
  line(`  undocumented:              ${a.noDoc}`);
  line(`  conforming:                ${a.conforming}`);
  line(`  delisted:     ${a.delisted}`);
  line(`  listed by the gateway:     ${a.conforming - a.delisted}`);
  line(`  non-conforming:            ${a.nonConforming.length}`);
  if (a.nonConforming.length) {
    for (const nc of a.nonConforming.slice(0, 12)) line(`     - ${nc.name}: ${nc.reason}`);
    if (a.nonConforming.length > 12) line(`     … ${a.nonConforming.length - 12} more`);
  }
  line();
}
line(`TOTAL documented: ${totalDocumented} | invokable via gateway: ${totalInvokable}`);

// Spot-check a marquee function is present and well-formed.
const mk = descriptors.find((d) => d.id === "hydrolang:analyze.stats.MK");
line("\nSpot check — hydrolang:analyze.stats.MK");
line(JSON.stringify(mk, null, 2));
