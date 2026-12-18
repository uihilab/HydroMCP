// How fast the runs that may become jobs go on this machine ("Telling a long call
// ahead"), so a job can be given an estimate when it starts. A run's size is known before it
// starts (an LSTM's windows times epochs, Noah-MP's steps, a DEM's cells); its time is measured
// when it ends, and the seconds per unit of its last five runs are kept, by op, in the blob
// folder, so a rebuild of the image keeps them. The estimate is the median of those five, times
// the size: a machine's rate moves with its load, and no setting of the code's is one.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import gdal from "gdal-async";
import { resolveRef } from "./blobs.mjs";

const KEPT = 5;
const file = () => join(process.env.HYDRO_BLOB_ROOT ?? "/data/blobs", "_jobs", "rates.json");
let rates = null;

async function load() {
  rates ??= JSON.parse(await readFile(file(), "utf8").catch(() => "{}"));
  return rates;
}

async function save() {
  await mkdir(join(file(), ".."), { recursive: true });
  await writeFile(file() + ".tmp", JSON.stringify(rates, null, 1));
  await rename(file() + ".tmp", file());
}

/** A run's size, in the unit its time is counted by; null for an op not measured. */
export async function sizeOf({ op, params = {}, inputRefs = {} }) {
  if (op === "model.nnTrain") {
    const rows = params.series?.target?.length;
    const epochs = params.settings?.epochs;
    return rows > 0 && epochs > 0 ? { size: rows * epochs, unit: "window-epochs" } : null;
  }
  if (op === "model.noahmp") {
    const seconds = (Date.parse(params.run?.end) - Date.parse(params.run?.start)) / 1000;
    const steps = (seconds / params.options?.timeStep) * (1 + (params.run?.spinupLoops ?? 0));
    return Number.isFinite(steps) && steps > 0 ? { size: steps, unit: "steps" } : null;
  }
  // The hydrology ops on a DEM: its cells, from its header.
  if (/^raster\.(fillSinks|flowDirection|flowAccumulation|streamExtract|watershed)$/.test(op) && inputRefs.data) {
    const ds = await gdal.openAsync(resolveRef(inputRefs.data));
    try {
      return { size: ds.rasterSize.x * ds.rasterSize.y, unit: "cells" };
    } finally {
      ds.close();
    }
  }
  return null;
}

/** The time a run of this size should take, from the runs measured before; null with none. */
export async function estimate(op, sized) {
  if (!sized) return null;
  const kept = (await load())[op];
  if (!kept || kept.unit !== sized.unit || !kept.rates.length) return null;
  const sorted = [...kept.rates].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return { seconds: Math.round(median * sized.size), runs: kept.rates.length };
}

/** A run's time, kept for the next estimate. */
export async function record(op, sized, seconds) {
  if (!sized || !(seconds > 0)) return;
  const all = await load();
  const kept = all[op]?.unit === sized.unit ? all[op] : { unit: sized.unit, rates: [] };
  kept.rates = [...kept.rates, seconds / sized.size].slice(-KEPT);
  all[op] = kept;
  await save().catch(() => {});
}
