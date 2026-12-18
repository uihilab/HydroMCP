// Payload post-processing shared by every retriever path: recognize an error an upstream
// returned with a 2xx, normalize known timeseries shapes, else keep the payload raw. (This
// module used to also run HydroLang's generic data.retrieve; every source now runs on an
// endpoint definition — sources/ — so only these helpers remain.)

import { normalizeSeries } from "./normalize.ts";
import { cfNameFor } from "../lib/standard-names.ts";
import { coverageOf, inferStep } from "../lib/temporal.ts";
import type { RetrievedSeries } from "./usgs.ts";

const squash = (s: string, max = 200) => s.replace(/\s+/g, " ").trim().slice(0, max);

/**
 * The error an upstream answered with, when it answered with one but called it a success
 * (HTTP 200). A retriever gets the body either way, and the retrieve tool used to store
 * it as a `table` artifact, so the agent got a handle to an error page and no error.
 * Each shape here was seen in the source test run (its results CSV, kept outside the repo):
 *  - an HTML page, where data was expected: SILO's firewall "Request Rejected", ISRIC's
 *    "MapServer Message", drought's directory listing;
 *  - an OGC exception document: WFS/WMS ServiceExceptionReport (wbd), OWS ExceptionReport;
 *  - EPA HMS's envelope: metadata.ERROR set and data empty.
 * Deliberately narrow: a looser "mentions an error" rule would reject real payloads.
 */
export function upstreamErrorIn(raw: unknown): string | null {
  if (typeof raw === "string") {
    const s = raw.replace(/^﻿/, "").trimStart();
    const head = s.slice(0, 600);
    if (/^(<!doctype html|<html)/i.test(head)) {
      const title = squash(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(s)?.[1] ?? "", 100);
      const body = squash((/<body[^>]*>([\s\S]*?)(<\/body>|$)/i.exec(s)?.[1] ?? s).replace(/<[^>]+>/g, " "));
      return `returned an HTML page instead of data${title ? ` ("${title}")` : ""}: ${body}`;
    }
    if (/<(\w+:)?(ServiceExceptionReport|ExceptionReport)\b/.test(head)) {
      const texts = [...s.matchAll(/<(?:\w+:)?(?:ServiceException|ExceptionText)\b[^>]*>([\s\S]*?)<\/(?:\w+:)?(?:ServiceException|ExceptionText)>/g)]
        .map((m) => squash(m[1]))
        .filter(Boolean);
      return `returned a service exception instead of data: ${texts.join("; ") || squash(s)}`;
    }
    return null;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const o = raw as { metadata?: { ERROR?: unknown }; data?: unknown };
    const empty = o.data === undefined || o.data === null || (typeof o.data === "object" && Object.keys(o.data).length === 0);
    if (o.metadata?.ERROR && empty) return `returned an error instead of data: ${squash(String(o.metadata.ERROR))}`;
  }
  return null;
}

/**
 * Turn a decoded upstream payload into the retriever result: fail on an error carried in
 * a 2xx body, normalize a recognized timeseries shape, else hand the payload back raw.
 * Shared by the HydroLang path and the endpoint-definition engine (sources/engine.ts).
 */
export function toRetrievedSeries(
  source: string,
  datatype: string,
  raw: unknown,
  params: Record<string, unknown>
): RetrievedSeries & { raw?: unknown; normalized: boolean } {
  // A 200 whose body is an error page or exception document is a failed request.
  const upstreamError = upstreamErrorIn(raw);
  if (upstreamError) throw new Error(`${source}:${datatype} ${upstreamError}`);

  // `params` are the caller's own (not remapped to vendor names) — normalizeSeries only
  // reads `.parameters` off them, to pick the right variable when several were requested.
  const norm = normalizeSeries(raw, params);
  if (!norm) {
    return { points: [], raw, normalized: false };
  }
  // A recognized shape with zero points is a real "no data" result (e.g. POWER clamps a
  // future end date to today and returns its normal shape with an empty value object) —
  // fail loud, don't let it fall through to being misclassified as a raw/vector handle
  // with no indication it's actually empty.
  if (norm.points.length === 0) {
    throw new Error(
      `${source}:${datatype} returned no data points for this request${norm.note ? ` (${norm.note})` : ""} — check the date range and location (a future/out-of-coverage date range is often silently clamped/empty upstream, not rejected).`
    );
  }
  const start = norm.points[0]?.[0];
  const end = norm.points[norm.points.length - 1]?.[0];
  // The step used to be left empty here because HydroLang's datasource config
  // doesn't declare a sampling interval. An empty step makes the series
  // unalignable and its completeness uncomputable, so it is read off the
  // timestamps instead (null for POWER climatology, whose axis is month-of-year).
  const step = inferStep(norm.points) ?? "";
  const temporal = start && end ? { start: String(start), end: String(end), step } : undefined;
  const present = norm.points.filter((p) => p[1] !== null && Number.isFinite(p[1] as number)).length;
  return {
    points: norm.points,
    units: norm.units,
    siteName: norm.siteName,
    variableName: norm.variableName,
    note: norm.note,
    temporal,
    standard_name: norm.standard_name,
    cf_standard_name: cfNameFor(norm.standard_name),
    geometry: norm.geometry,
    coverage: coverageOf(temporal, present),
    // normalize.ts maps each source's fill value to a JSON null.
    nodata: { sentinel: null, count: norm.points.length - present },
    raw,
    normalized: true,
  };
}
