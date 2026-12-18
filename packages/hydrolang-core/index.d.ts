// Type declarations for the vendored HydroLang core entry module (index.js).

/** Base URL of the vendored `hydrolang/` source tree (trailing slash). */
export const HYDROLANG_ROOT: URL;

/** The upstream commit this tree is pinned at. */
export const HYDROLANG_PIN: string;

/** Convenience URLs for the entry points HydroMCP loads. */
export const HYDROLANG_PATHS: {
  stats: URL;
  hydro: URL;
  geoprocessor: URL;
  data: URL;
  datasources: URL;
  /** Directory (trailing slash) of the Analyze component sources, for the JSDoc index. */
  analyzeComponents: URL;
};
