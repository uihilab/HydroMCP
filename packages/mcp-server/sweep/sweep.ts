// Live datasource sweep: every case from every domain spec, through retrieve_data,
// against the real upstream services. Not part of `npm test`.
//
//   npm run sweep                                  # everything
//   SWEEP_SOURCES=usgs,wqp npm run sweep           # some sources
//   SWEEP_DOMAINS=usgs-water npm run sweep         # some domains
//   SWEEP_SKIP=prism npm run sweep                 # all but some sources (e.g. a spent quota)
//   SWEEP_TYPES=vocab npm run sweep                # some case types (e.g. the vocabulary checks)
//   SWEEP_UPDATE=1 npm run sweep                   # accept this run into the baseline
//
// Pass/fail is judged against sweep/baseline.json: only a regression (a case that
// passed before and now fails for a reason in our code) fails the run. Known failures
// are reported as TODO, upstream outages/rate limits/missing keys as SKIP. Reports go
// to sweep/reports/ (results.csv, summary.csv, specs.csv, sweep.log).

import { describe, test, before, after } from "node:test";
import { mkdirSync, createWriteStream } from "node:fs";
import { DOMAINS } from "./specs/index.ts";
import { DEFINITIONS_DOMAIN, SPEC_ERRORS } from "./specs/from-definitions.ts";
import { REMOVED_SOURCES } from "../src/sources/removed.ts";
import { expandEndpoint, type Case } from "./lib/cases.ts";
import { startHarness, loadServerEnv, runCaseWithRetry, type Harness } from "./lib/harness.ts";
import { installSweepFetch, setHostLimits, redactValues } from "./lib/net.ts";
import { readBaseline, writeBaseline, writeReports, compare, key, REPORT_DIR, type Row } from "./lib/report.ts";

const list = (v?: string) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : null);
const onlySources = list(process.env.SWEEP_SOURCES);
const onlyDomains = list(process.env.SWEEP_DOMAINS);
const onlyTypes = list(process.env.SWEEP_TYPES);
const skipSources = list(process.env.SWEEP_SKIP) ?? [];
const update = process.env.SWEEP_UPDATE === "1";
const concurrency = Number(process.env.SWEEP_CONCURRENCY ?? 6);
const DEFAULT_TIMEOUT_MS = 100_000;

if (SPEC_ERRORS.length) throw new Error(`a source's sweep could not be built: ${SPEC_ERRORS.join("; ")}`);
// A source named in SWEEP_SOURCES that no spec has (a typo, or one taken out) would run nothing
// and pass; say so instead.
if (onlySources) {
  const known = new Set(DOMAINS.flatMap((d) => d.sources.map((src) => src.source)));
  const unknown = onlySources.filter((src) => !known.has(src));
  if (unknown.length) {
    throw new Error(`SWEEP_SOURCES names ${unknown.map((src) => `'${src}'${src in REMOVED_SOURCES ? " (taken out in src/sources/removed.ts)" : ""}`).join(", ")}, which the sweep has no spec for.`);
  }
}

// A filtered run reports into its own subfolder, so two filtered runs can't clobber
// each other (or the full run's reports).
const filterLabel = [...(onlyDomains ?? []), ...(onlySources ?? []), ...(onlyTypes ?? [])].join("+");
const reportDir = filterLabel ? `${REPORT_DIR}${filterLabel}/` : REPORT_DIR;

// HydroLang logs debug chatter on every request; keep it out of the test output.
mkdirSync(reportDir, { recursive: true });
const log = createWriteStream(`${reportDir}sweep.log`);
for (const m of ["log", "info", "debug", "warn"] as const) {
  console[m] = (...args: unknown[]) => log.write(args.map(String).join(" ") + "\n");
}

loadServerEnv();
installSweepFetch();
redactValues(Object.entries(process.env).filter(([k]) => k.startsWith("HYDRO_KEY_")).map(([, v]) => v));

const domains = DOMAINS.filter((d) => !onlyDomains || onlyDomains.includes(d.domain))
  .map((d) => ({ ...d, sources: d.sources.filter((s) => (!onlySources || onlySources.includes(s.source)) && !skipSources.includes(s.source)) }))
  .filter((d) => d.sources.length > 0);
setHostLimits(domains.flatMap((d) => d.sources.flatMap((s) => s.hosts ?? [])));

const baseline = readBaseline();
const rows: Row[] = [];
const casesByEndpoint = new Map<string, Case[]>();
let h: Harness;

before(async () => {
  h = await startHarness();
});

after(async () => {
  await h?.close();
  writeReports(reportDir, domains, rows, casesByEndpoint);
  if (update) writeBaseline(baseline, rows);
  log.end();
});

describe("datasource sweep", { concurrency }, () => {
  for (const d of domains) {
    for (const src of d.sources) {
      // One source's cases run in order; sources run side by side (per-host limits in net.ts).
      describe(`${d.domain} / ${src.source}`, () => {
        for (const ep of src.endpoints) {
          const cases = expandEndpoint(src, ep).filter((c) => !onlyTypes || onlyTypes.includes(c.type));
          casesByEndpoint.set(`${src.source}/${ep.datatype}`, cases);
          for (const c of cases) {
            test(`${c.id.slice(src.source.length + 1)} — ${c.desc}`, async (t) => {
              const outcome = await runCaseWithRetry(h, c, ep.timeoutMs ?? DEFAULT_TIMEOUT_MS);
              const was = baseline[c.id];
              const change = compare(outcome, was);
              rows.push({ domain: d.domain, c, outcome, baseline: was, change });

              const detail = `${outcome.category}: ${outcome.message}`.slice(0, 300);
              if (outcome.status === "SKIPPED") return t.skip(detail);
              // A 5xx that survived the retry fails a case that never passed (a malformed
              // request earns a 500 too), but on a case that used to pass it is far more
              // likely the vendor having a bad day: skip it rather than go red.
              if (change === "regression" && outcome.category === "http-5xx") return t.skip(`vendor 5xx on a previously passing case — ${detail}`);
              if (change === "improved") t.diagnostic(`IMPROVED (was ${was}) — accept with SWEEP_UPDATE=1`);
              if (outcome.status !== "FAIL") return;
              if (change === "regression" && !update) {
                throw new Error(`REGRESSION (was ${was}) ${detail}`);
              }
              // A source whose checks are kept in its definition: its known-good request and the
              // requests it says must be refused fail outright, with no recorded result to fall back on.
              if (d.domain === DEFINITIONS_DOMAIN && (c.type === "baseline" || c.type === "extra") && !update) throw new Error(detail);
              t.todo(change === "new" ? "new case, no baseline yet" : `known failure (baseline ${was ?? key(outcome)})`);
              throw new Error(detail);
            });
          }
        }
      });
    }
  }
});
