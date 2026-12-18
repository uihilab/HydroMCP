// @hydromcp/hydrolang-core — vendored HydroLang source, pinned at
// uihilab/HydroLang master `d8852888` (see NOTICE.md).
//
// HydroLang's components are browser-first: they read `window`/`document` at import
// time and (for geo/nn) expect Web Workers + CDN globals. So this package does NOT
// eagerly import them — a consumer must install an in-process DOM (jsdom) BEFORE
// dynamically importing a component (see packages/mcp-server/src/runtime.ts).
//
// Instead of re-exporting the classes, this module exposes the base URL of the
// vendored source tree. Consumers construct sub-paths off it and either dynamic-
// `import()` a component (once the DOM is up) or `readFile()` its source (the gateway
// JSDoc index parser). Resolving as filesystem URLs keeps both modes working and is
// agnostic to whether the package is reached directly or through a workspace symlink.

/** Base URL of the vendored `hydrolang/` source tree (trailing slash — use with `new URL(subpath, HYDROLANG_ROOT)`). */
export const HYDROLANG_ROOT = new URL("./hydrolang/", import.meta.url);

/** The upstream commit this tree is pinned at. */
export const HYDROLANG_PIN = "d8852888aea6cdcd98a578e53551bd69c60de8bf";

/** Convenience URLs for the entry points HydroMCP loads. */
export const HYDROLANG_PATHS = {
  stats: new URL("modules/analyze/components/stats.js", HYDROLANG_ROOT),
  hydro: new URL("modules/analyze/components/hydro.js", HYDROLANG_ROOT),
  geoprocessor: new URL("modules/analyze/components/geoprocessor.js", HYDROLANG_ROOT),
  data: new URL("modules/data/data.js", HYDROLANG_ROOT),
  datasources: new URL("modules/data/datasources.js", HYDROLANG_ROOT),
  /** Directory (trailing slash) of the Analyze component sources, for the JSDoc index. */
  analyzeComponents: new URL("modules/analyze/components/", HYDROLANG_ROOT),
};
