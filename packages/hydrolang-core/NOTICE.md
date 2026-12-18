# @hydromcp/hydrolang-core — vendored HydroLang

This package is a **vendored copy** of [uihilab/HydroLang](https://github.com/uihilab/HydroLang),
pinned at master commit **`d8852888aea6cdcd98a578e53551bd69c60de8bf`** (2026-01-14). The
project builds on this pinned master source rather than the npm bundle, because the npm bundle is
a browser IIFE that lacks the geoprocessor and only attaches `window.Hydrolang`.

HydroLang is MIT-licensed; the license is preserved verbatim in [`LICENSE`](./LICENSE). The MIT
license permits vendoring and modification with attribution.

## Why vendored (not a submodule or an npm dep)

- The server loads HydroLang's ES-module **source** directly under jsdom (no build step), and the
  project treats it as *owned, patchable source*: its geoprocessing and neural-network parts are
  ported to native code in Node. A submodule would couple every clone to an upstream remote for
  code we fork anyway.
- Only ~1 MB of the upstream tree is on the load path. This copy is trimmed accordingly.

## What was trimmed from upstream

Removed because nothing on HydroMCP's load path imports them (they are large binary/data assets
or unused subsystems):

- `modules/data/dm_datasources/` — flood-damage sample GeoJSON (tens of MB; floodDM is deferred to v2).
- `**/*.wasm` — the browser GDAL-WASM blob (geo runs native-ported in Node).
- `images/` — documentation images.

Everything reachable by `import` from the loaded entry points (`analyze/components/{stats,hydro,
geoprocessor}.js`, `data/data.js`, `data/datasources.js`) is retained intact.

## Updating the pin

Re-vendor from a fresh checkout of the chosen upstream commit, apply the same trim, and update
`HYDROLANG_PIN` in [`index.js`](./index.js) and the SHA above.
