// End-to-end M3 proof: drive the server as a real MCP client over stdio and run
// the full vertical slice — retrieve (live USGS) → clean → annual extrema →
// frequency → chart — then read the provenance log. This is the M3 exit criterion
// ("story completes in an MCP client") exercised programmatically.
//
// Requires the local `hydromcp` Postgres and network access to USGS NWIS.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const line = (s = "") => console.log(s);
const hr = (s: string) => line(`\n=== ${s} ===`);

function structured(res: any): any {
  return res.structuredContent ?? {};
}
function say(res: any): void {
  for (const c of res.content ?? []) if (c.type === "text") line(c.text);
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  stderr: "inherit",
});
const client = new Client({ name: "hydromcp-smoke", version: "0.1.0" });
await client.connect(transport);

try {
  hr("tools/list");
  const { tools } = await client.listTools();
  line(tools.map((t) => `- ${t.name}: ${t.title ?? ""}`).join("\n"));

  hr("ping");
  say(await client.callTool({ name: "ping", arguments: {} }));

  // Discovery, then validation: find the source, read its param template, then fetch.
  hr("find_datasource (discharge / US)");
  say(await client.callTool({ name: "find_datasource", arguments: { variable: "discharge", region: "US" } }));

  hr("describe_datasource (usgs, daily-values) — param template");
  say(await client.callTool({ name: "describe_datasource", arguments: { source: "usgs", datatype: "daily-values" } }));

  // SOAP source grounding: args come from the body(prop) function, not endpoint-info.
  hr("describe_datasource (waterOneFlow, GetValuesObject) — SOAP args from body()");
  say(await client.callTool({ name: "describe_datasource", arguments: { source: "waterOneFlow", datatype: "GetValuesObject" } }));

  hr("retrieve_data — catalog rejects a malformed request (bad parameterCd)");
  say(
    await client.callTool({
      name: "retrieve_data",
      arguments: { source: "usgs", datatype: "daily-values", params: { site: "05454500", startDT: "2005-01-01", endDT: "2023-12-31", parameterCd: "99999" } },
    })
  );

  hr("retrieve_data (live USGS daily discharge, 2005–2023)");
  const ret = await client.callTool({
    name: "retrieve_data",
    arguments: {
      source: "usgs",
      datatype: "daily-values",
      params: { site: "05454500", startDT: "2005-01-01", endDT: "2023-12-31", parameterCd: "00060" },
    },
  });
  say(ret);
  const seriesHandle = structured(ret).descriptor?.handle;
  if (!seriesHandle) throw new Error("retrieve did not return a handle");

  // Generic HydroLang-backed retrieval: a non-USGS source (NASA POWER) executed via
  // HydroLang's own data.retrieve (needProxy:false in Node), normalized to a timeseries.
  hr("retrieve_data (NASA POWER daily T2M via HydroLang-generic retriever)");
  say(
    await client.callTool({
      name: "retrieve_data",
      arguments: {
        source: "nasapower",
        datatype: "point-data",
        params: { parameters: "T2M", community: "re", longitude: "-91.53", latitude: "41.66", start: "20230601", end: "20230610", format: "JSON" },
      },
    })
  );

  // The analysis steps are gateway functions: each is found with
  // list_analysis_functions, read with describe_analysis_function, and called here.
  const invoke = (id: string, inputs: Record<string, unknown>) => client.callTool({ name: "invoke_analysis_function", arguments: { id, inputs } });

  // NOTE: on a flood-frequency path we fill gaps but do NOT clamp outliers: that would
  // move the very peaks we analyze. (stats.interoutliers is for spurious sensor spikes.)
  hr("stats.gapremoval (forward fill)");
  const cleaned = await invoke("hydrolang:analyze.stats.gapremoval", { args: { method: "forward" }, data: seriesHandle });
  say(cleaned);
  const cleanHandle = structured(cleaned).descriptor?.handle;

  hr("series.annualExtrema (annual max, water year)");
  const extrema = await invoke("hydromcp:series.annualExtrema", { params: { stat: "max", waterYear: true }, data: cleanHandle });
  say(extrema);
  const peaks = structured(extrema);
  const peaksHandle = peaks.descriptor?.handle;

  hr("frequency.analysis (Gumbel, the default)");
  const freq = await invoke("hydromcp:frequency.analysis", { params: { returnPeriods: [2, 5, 10, 25, 50, 100] }, data: peaksHandle ?? peaks.value });
  say(freq);
  const quantiles = structured(freq).value.quantiles as any[];

  hr("make_chart (frequency curve → Vega-Lite artifact)");
  const chart = await client.callTool({
    name: "make_chart",
    arguments: {
      title: "Flood frequency — USGS 05454500 (Iowa River)",
      data: quantiles,
      x: "returnPeriod",
      y: ["estimate", "empirical"],
      log: ["x"],
      labels: { x: "Return period (years)", y: "Discharge (cfs)" },
    },
  });
  say(chart);

  // Modeling story (identical-twin test): treat one bucketmodel run as the
  // synthetic "observed truth", then score a near-calibrated run and a
  // mis-specified run against it — showing goodness-of-fit discriminates.
  hr("hydro.bucketmodel — truth / calibrated / mis-specified (design storm)");
  const rainfall = [0, 2, 5, 30, 45, 20, 8, 3, 1, 0];
  const evaporation = rainfall.map(() => 1.5);
  const run = (infiltration: number, landuse: any) =>
    invoke("hydrolang:analyze.hydro.bucketmodel", { params: { baseflow: 1, infiltration }, args: landuse, data: { rainfall, evaporation } });

  const truth = await run(0.3, { grassland: 0.5, forest: 0.3, urban: 0.2 });
  say(truth);
  const truthHandle = structured(truth).descriptor?.handle;
  const calibrated = await run(0.28, { grassland: 0.5, forest: 0.3, urban: 0.2 });
  const calibratedHandle = structured(calibrated).descriptor?.handle;
  const misspec = await run(0.6, { urban: 0.8, grassland: 0.2 });
  const misspecHandle = structured(misspec).descriptor?.handle;

  hr("stats.efficiencies — calibrated vs truth");
  say(await invoke("hydrolang:analyze.stats.efficiencies", { data: [truthHandle, calibratedHandle] }));
  hr("stats.efficiencies — mis-specified vs truth");
  say(await invoke("hydrolang:analyze.stats.efficiencies", { data: [truthHandle, misspecHandle] }));

  // Finding a function: a Mann-Kendall trend test on the annual peaks, from the search to the call.
  hr("list_analysis_functions (filter 'trend')");
  say(await client.callTool({ name: "list_analysis_functions", arguments: { filter: "trend", limit: 5 } }));

  hr("describe_analysis_function hydrolang:analyze.stats.MK");
  say(await client.callTool({ name: "describe_analysis_function", arguments: { id: "hydrolang:analyze.stats.MK" } }));

  hr("invoke_analysis_function stats.MK on the annual peaks");
  // The peaks are a stored series (by handle) or come back inline, as frequency.analysis takes them above.
  const peakData = peaksHandle ?? (peaks.value as [string, number][]).map((p) => p[1]);
  say(
    await client.callTool({
      name: "invoke_analysis_function",
      arguments: { id: "hydrolang:analyze.stats.MK", inputs: { params: { alpha: 0.05 }, data: peakData } },
    })
  );

  // Tier-3 sandbox: chain the whole flood-frequency pipeline in ONE call, on the
  // cleaned series handle — clean → annual max → Gumbel fit → 100-yr quantile.
  hr("run_hydrolang_code (five-step flood-frequency pipeline in one call)");
  say(
    await client.callTool({
      name: "run_hydrolang_code",
      arguments: {
        expectUnits: "ft3/s",
        inputHandles: { flow: cleanHandle },
        source: `
          const stats = hydro.analyze.stats;
          const filled = stats.forwardFill({ data: inputs.flow.map(p => p[1]) }).data.map(v => v==null?NaN:v);
          const stamps = inputs.flow.map(p => p[0]);
          const byYear = new Map();
          filled.forEach((v,i) => { if(!Number.isFinite(v)) return; const y=new Date(stamps[i]).getUTCFullYear();
            if(!byYear.has(y)||v>byYear.get(y)) byYear.set(y,v); });
          const peaks = [...byYear.values()];
          const mean = stats.mean({data:peaks}), sd = stats.stddev({data:peaks});
          const beta = sd*Math.sqrt(6)/Math.PI, mu = mean - 0.5772156649*beta;
          const q = T => +(mu - beta*Math.log(-Math.log(1 - 1/T))).toFixed(0);
          return { years: peaks.length, q100: q(100), q50: q(50), q10: q(10) };
        `,
      },
    })
  );

  hr("get_lineage (provenance chain)");
  say(await client.callTool({ name: "get_lineage", arguments: {} }));

  hr("RESULT");
  line("✅ M3 spine + modeling + M4 gateway + M5 sandbox completed end-to-end through an MCP client.");
} finally {
  await client.close();
}
