// HydroLang runtime: host the master ES-module `stats` component in Node under a
// single in-process jsdom DOM. The core is self-contained
// (zero external imports), so importing the component alone is sufficient — no
// bundle, no network, no worker/CDN scaffolding.
//
// HydroLang is vendored (pinned at master `d8852888`) as @hydromcp/hydrolang-core;
// this module hosts its `stats`/`hydro`/`data` components in Node under one jsdom DOM.

import { JSDOM } from "jsdom";
import { HYDROLANG_PATHS } from "@hydromcp/hydrolang-core";

/** The subset of HydroLang's `analyze.stats` static methods we call. */
export interface HydroStats {
  preprocessData(data: unknown): number[];
  mean(o: { data: number[] }): number;
  stddev(o: { data: number[] }): number;
  median(o: { data: number[] }): number;
  min(o: { data: number[] }): number;
  max(o: { data: number[] }): number;
  variance(o: { data: number[] }): number;
  skewness(o: { data: number[] }): number;
  kurtosis(o: { data: number[] }): number;
  quantile(o: { params: { q: number }; data: number[] }): number;
  basicstats(o: { params?: object; args?: object; data: number[] }): unknown[];
  MK(o: { params?: object; args?: object; data: number[] }): {
    S: number; z: number; p: number; trend: string; significant: boolean;
  };
  forwardFill(o: { data: number[] }): { data: (number | null)[]; replaceIndices: number[] };
  interoutliers(o: { params?: { q1?: number; q2?: number }; data: number[] }): number[];
  // Escape hatch for the long tail (gateway/sandbox reach these later).
  [method: string]: (...args: any[]) => any;
}

/** The subset of HydroLang's `analyze.hydro` methods we call (conceptual models). */
export interface HydroHydro {
  bucketmodel(o: {
    params: { baseflow: number; infiltration: number };
    args: { agriculture?: number; barerock?: number; grassland?: number; forest?: number; urban?: number };
    data: { rainfall: number[]; evaporation: number[] };
  }): number[];
  [method: string]: (...args: any[]) => any;
}

const HYDROLANG_STATS = HYDROLANG_PATHS.stats;
const HYDROLANG_HYDRO = HYDROLANG_PATHS.hydro;
const HYDROLANG_DATA = HYDROLANG_PATHS.data;
const HYDROLANG_DATASOURCES = HYDROLANG_PATHS.datasources;

/** HydroLang's data module (retrieve/transform) + the datasources namespace. */
export interface HydroData {
  data: { retrieve(o: { params: any; args?: any; data?: any }): Promise<unknown>; [k: string]: any };
  datasources: Record<string, any>;
}

let domReady = false;
let statsPromise: Promise<HydroStats> | null = null;
let hydroPromise: Promise<HydroHydro> | null = null;
let dataPromise: Promise<HydroData> | null = null;

/** Install one in-process DOM so HydroLang's classes can read window/document at init. */
function ensureDom(): void {
  if (domReady) return;
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
  (globalThis as any).window ??= dom.window;
  (globalThis as any).document ??= dom.window.document;
  domReady = true;
}

/** Lazily boot the DOM + load HydroLang's stats component once, then cache it. */
export function hydroStats(): Promise<HydroStats> {
  if (!statsPromise) {
    statsPromise = (async () => {
      ensureDom();
      return (await import(HYDROLANG_STATS.href)).default as HydroStats;
    })();
  }
  return statsPromise;
}

/** Lazily load HydroLang's hydro (models) component once, then cache it. */
export function hydroHydro(): Promise<HydroHydro> {
  if (!hydroPromise) {
    hydroPromise = (async () => {
      ensureDom();
      return (await import(HYDROLANG_HYDRO.href)).default as HydroHydro;
    })();
  }
  return hydroPromise;
}

/** Lazily load HydroLang's data module + datasources namespace once, then cache it. */
export function hydroData(): Promise<HydroData> {
  if (!dataPromise) {
    dataPromise = (async () => {
      ensureDom();
      const data = (await import(HYDROLANG_DATA.href)).default as HydroData["data"];
      const datasources = (await import(HYDROLANG_DATASOURCES.href)).default as Record<string, any>;
      return { data, datasources };
    })();
  }
  return dataPromise;
}
