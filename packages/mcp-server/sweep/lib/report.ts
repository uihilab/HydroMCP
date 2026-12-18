// Baseline + CSV reports. The baseline (sweep/baseline.json, committed) records each
// case's last accepted outcome, so the sweep fails only on regressions: a case that
// used to pass and now fails for a reason in our code. Known failures stay visible as
// TODO; fixes show up as improvements to accept with SWEEP_UPDATE=1.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Case } from "./cases.ts";
import type { Outcome } from "./harness.ts";
import type { DomainSpec } from "./spec.ts";

const SWEEP_DIR = fileURLToPath(new URL("../", import.meta.url));
const BASELINE = `${SWEEP_DIR}baseline.json`;
export const REPORT_DIR = `${SWEEP_DIR}reports/`;

export type Baseline = Record<string, string>;

export function readBaseline(): Baseline {
  return existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : {};
}

/** Merge this run's outcomes into the baseline (cases not run keep their entry). */
export function writeBaseline(prev: Baseline, rows: Row[]): void {
  const next = { ...prev };
  for (const r of rows) {
    if (r.outcome.status === "SKIPPED") continue;
    // A vendor 5xx on a case that used to pass is an outage, not the case's new state.
    if (r.outcome.category === "http-5xx" && prev[r.c.id] && !prev[r.c.id].startsWith("FAIL")) continue;
    next[r.c.id] = key(r.outcome);
  }
  const sorted = Object.fromEntries(Object.keys(next).sort().map((k) => [k, next[k]]));
  writeFileSync(BASELINE, JSON.stringify(sorted, null, 2) + "\n");
}

/** Baseline value for an outcome: PASS, PASS-EMPTY, or FAIL:<category>. */
export const key = (o: Outcome): string => (o.status === "FAIL" ? `FAIL:${o.category}` : o.status);

export type Change = "" | "regression" | "improved" | "new" | "changed-failure";

/** Compare an outcome with its baseline entry. */
export function compare(o: Outcome, base: string | undefined): Change {
  if (o.status === "SKIPPED") return "";
  if (base === undefined) return "new";
  const was = base.startsWith("FAIL") ? "FAIL" : "OK";
  const now = o.status === "FAIL" ? "FAIL" : "OK";
  if (was === "OK" && now === "FAIL") return "regression";
  if (was === "FAIL" && now === "OK") return "improved";
  if (was === "FAIL" && base !== key(o)) return "changed-failure";
  return "";
}

export interface Row {
  domain: string;
  c: Case;
  outcome: Outcome;
  baseline?: string;
  change: Change;
}

const csvCell = (v: unknown): string => {
  const s = v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (header: string[], rows: unknown[][]): string =>
  "﻿" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\n") + "\n";

export function writeReports(dir: string, domains: DomainSpec[], rows: Row[], casesByEndpoint: Map<string, Case[]>): void {
  mkdirSync(dir, { recursive: true });

  writeFileSync(
    `${dir}results.csv`,
    csv(
      ["group", "source", "datatype", "case_type", "case_id", "case_desc", "params", "expect", "status", "error_category",
       "error_message", "duration_s", "result_summary", "baseline", "change", "upstream_requests"],
      rows.map(({ domain, c, outcome: o, baseline, change }) => [
        domain, c.source, c.datatype, c.type, c.id, c.desc, c.params, c.expect, o.status, o.category,
        o.message, o.durationS.toFixed(2), o.summary, baseline ?? "", change,
        o.requests.map((r) => `${r.method} ${r.status ?? r.error ?? "?"} ${r.ms}ms ${r.url}`).join(" | "),
      ])
    )
  );

  // One line per (source, datatype) actually run.
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const k = `${r.c.source}\u0000${r.c.datatype}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  const summary = [...groups.values()].map((rs) => {
    // The verdict is about returning data. A refused negative control proves nothing
    // about that (a source that refuses everything refuses those too), so negatives
    // get their own column.
    const retired = rs.every((r) => r.c.type === "retired");
    const judged = retired ? rs : rs.filter((r) => r.c.expect === "data");
    const negatives = rs.filter((r) => r.c.expect === "reject" && !retired && r.outcome.status !== "SKIPPED");
    const n = (s: string) => judged.filter((r) => r.outcome.status === s).length;
    const pass = n("PASS"), empty = n("PASS-EMPTY"), fail = n("FAIL"), skipped = n("SKIPPED");
    const run = pass + empty + fail;
    const cats = [...new Set(rs.filter((r) => r.outcome.category).map((r) => r.outcome.category))].sort().join("; ");
    const verdict =
      run === 0 ? "UNTESTED"
      : retired ? (fail === 0 ? "REFUSED-OK" : "SHOULD-BE-REFUSED")
      : fail === 0 ? "WORKING"
      : pass + empty === 0 ? "BROKEN"
      : "PARTIAL";
    return [rs[0].domain, rs[0].c.source, rs[0].c.datatype, run, pass, empty, fail, skipped,
      run ? `${Math.round(((pass + empty) / run) * 100)}%` : "",
      negatives.length ? `${negatives.filter((r) => r.outcome.status !== "FAIL").length}/${negatives.length}` : "",
      cats, rs.filter((r) => r.change === "regression").length, rs.filter((r) => r.change === "improved").length, verdict];
  });
  writeFileSync(
    `${dir}summary.csv`,
    csv(["group", "source", "datatype", "data_cases_run", "pass", "pass_empty", "fail", "skipped", "pass_rate",
         "negatives_refused", "failure_categories", "regressions", "improved", "verdict"], summary)
  );

  const specRows: unknown[][] = [];
  for (const d of domains) {
    for (const s of d.sources) {
      for (const ep of s.endpoints) {
        specRows.push([
          d.domain, s.source, ep.datatype, ep.status ?? "live", ep.endpoint, ep.docs.join(" "),
          ep.params.map((p) => `${p.name}${p.required ? "*" : ""}`).join(" "),
          Object.fromEntries(ep.params.filter((p) => p.enum).map((p) => [p.name, p.enum])),
          (ep.oneOf ?? []).map((g) => `${g.name}: ${g.alternatives.map((a) => Object.keys(a).join("+")).join(" | ")}`).join("; "),
          casesByEndpoint.get(`${s.source}/${ep.datatype}`)?.length ?? 0,
          ep.note ?? "",
        ]);
      }
    }
  }
  writeFileSync(
    `${dir}specs.csv`,
    csv(["group", "source", "datatype", "status", "endpoint", "docs", "params (*=required)", "enums", "either_or", "n_cases", "note"], specRows)
  );
}
