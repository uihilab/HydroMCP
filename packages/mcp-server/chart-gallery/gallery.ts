// Chart gallery: make_chart called once per case, each PNG written out to be looked at.
// A chart can be the wrong chart and still pass every assertion in `npm test`, so this is
// the check that a person or an agent makes by eye. Not part of `npm test`.
//
//   npm run chart-gallery                          # every case
//   GALLERY_ONLY=bars,awkward npm run chart-gallery   # some groups, or case ids
//
// Output goes to chart-gallery/out/ (not committed):
//   index.html   every case with what to look for, the call, and the image. Open it in a browser.
//   cases.json   the same as data, for an agent: read it, then read each `file`.
//   <id>.png     one image per case that drew.
//
// Each case says what to look for. A case may also say whether it should draw or be
// refused; the run exits 1 if one does the opposite. Whether a chart looks right is not
// checked by the run. The data is synthetic and the same on every run.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";

const OUT = fileURLToPath(new URL("./out/", import.meta.url));
const only = process.env.GALLERY_ONLY?.split(",").map((s) => s.trim()).filter(Boolean);

type Args = Record<string, unknown>;
interface Case {
  id: string;
  group: string;
  title: string;
  /** What a correct result shows, or the question the image answers. */
  look: string;
  /** Set when the case must draw or must be refused. */
  expect?: "chart" | "error";
  args: Args;
}

// --- Synthetic data ----------------------------------------------------------------------

let seed = 20261005;
const rnd = (): number => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const round = (v: number, d = 1): number => Number(v.toFixed(d));
const isoDay = (y: number, m: number, d: number): string => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const P_IOWA_CITY = [25, 29, 54, 92, 118, 127, 112, 108, 84, 68, 52, 34];
const P_CEDAR_RAPIDS = [22, 27, 50, 88, 110, 131, 119, 104, 79, 64, 49, 31];
const STATIONS = [
  { station: "Iowa River at Iowa City", normal: 58, y2024: 71 },
  { station: "Cedar River at Cedar Rapids", normal: 121, y2024: 149 },
  { station: "Des Moines River at Ottumwa", normal: 183, y2024: 240 },
  { station: "Skunk River at Augusta", normal: 76, y2024: 69 },
  { station: "Wapsipinicon River near De Witt", normal: 49, y2024: 58 },
  { station: "Maquoketa River near Maquoketa", normal: 31, y2024: 27 },
];

/** 90 days of rain from 1 April 2024, the discharge it produces, and a simulation of that. */
function hydrograph(): Record<"precip" | "obs" | "sim", [string, number][]> {
  const precip: [string, number][] = [];
  const obs: [string, number][] = [];
  const sim: [string, number][] = [];
  let q = 60;
  let qs = 60;
  for (let i = 0; i < 90; i++) {
    const day = isoDay(2024, 3, 1 + i);
    const p = rnd() < 0.28 ? round(rnd() * rnd() * 45) : 0;
    q = q * 0.9 + p * 6 + 4;
    qs = qs * 0.88 + p * 6.6 + 5;
    precip.push([day, p]);
    obs.push([day, round(q * (0.95 + rnd() * 0.1))]);
    sim.push([day, round(qs)]);
  }
  return { precip, obs, sim };
}

/** Daily discharge with a wet late spring, `days` long from the given start. */
function regime(startYear: number, startMonth: number, days: number): [string, number][] {
  const out: [string, number][] = [];
  let q = 80;
  for (let i = 0; i < days; i++) {
    const day = new Date(Date.UTC(startYear, startMonth, 1 + i));
    const season = 0.5 + 0.5 * Math.cos(((day.getUTCMonth() + 0.5 - 5.5) / 12) * 2 * Math.PI);
    const p = rnd() < 0.12 + 0.22 * season ? rnd() * rnd() * 50 * (0.4 + season) : 0;
    q = q * 0.93 + p * 5 + 2;
    out.push([day.toISOString().slice(0, 10), round(q)]);
  }
  return out;
}

const gumbel = (t: number): number => Math.round(520 + 210 * -Math.log(-Math.log(1 - 1 / t)));

// --- Cases -------------------------------------------------------------------------------

/** Builds the cases. Stored inputs are put in the store first; `store` returns the handle. */
async function buildCases(store: (payload: unknown, standard_name?: string, units?: string) => Promise<string>): Promise<Case[]> {
  const { precip, obs, sim } = hydrograph();
  const hObs = await store(obs, "discharge", "m3/s");
  const hSim = await store(sim, "discharge", "m3/s");
  const hPrecip = await store(precip, "precipitation", "mm");
  const hStage = await store(obs.map(([t, v]) => [t, round(Math.pow(v / 18, 1 / 2.1), 2)]), "stage", "m");
  const hCalendar = await store(regime(2021, 0, 1095), "discharge", "m3/s");
  const hWaterYears = await store(regime(2021, 9, 730), "discharge", "m3/s");

  const monthly = MONTHS.map((month, i) => ({ month, precip: P_IOWA_CITY[i] }));
  const twoStations = MONTHS.map((month, i) => ({ month, "Iowa City": P_IOWA_CITY[i], "Cedar Rapids": P_CEDAR_RAPIDS[i] }));
  const years = Array.from({ length: 15 }, (_, i) => ({ year: 2010 + i, peak: Math.round(300 + rnd() * 900) }));
  const pairs = obs.map((o, i) => ({ observed: o[1], simulated: sim[i][1] }));
  const gauges = Array.from({ length: 24 }, (_, i) => {
    const area = Math.round(200 + rnd() * 9000);
    const region = i % 2 === 0 ? "Upper basin" : "Lower basin";
    return { area, region, flow: round(area * (region === "Upper basin" ? 0.0075 : 0.011) * (0.8 + rnd() * 0.4)), years: Math.round(15 + rnd() * 85) };
  });
  const frequency = [1.1, 1.3, 1.6, 2, 2.6, 3.5, 5, 7, 10, 15, 25, 50].map((T) => ({ T, fitted: gumbel(T), empirical: Math.round(gumbel(T) * (0.93 + rnd() * 0.14)) }));
  const peaks = STATIONS.slice(0, 4).flatMap((s) => Array.from({ length: 25 }, () => ({ station: s.station, peak: Math.round(s.normal * (2 + rnd() * rnd() * 14)) })));

  // Stored inputs for the awkward cases.
  const hColumns = await store([obs.map((p) => p[0]), obs.map((p) => p[1])], "discharge", "m3/s");
  const hColumnTable = await store({ month: MONTHS, precip: P_IOWA_CITY });
  const withZeros: [string, number][] = obs.map(([t, v], i) => [t, i >= 30 && i < 40 ? 0 : v]);
  const hZeros = await store(withZeros, "discharge", "m3/s");
  const withGap: [string, number | null][] = obs.map(([t, v], i) => [t, i >= 30 && i < 45 ? null : v]);
  const hGap = await store(withGap, "discharge", "m3/s");
  const hDuplicates = await store([...obs.slice(0, 30), ...sim.slice(0, 30)], "discharge", "m3/s");
  const hValuesOnly = await store(obs.map((p) => p[1]), "discharge", "m3/s");
  const hLarge = await store(regime(1900, 0, 60_000), "discharge", "m3/s");
  const hLevel = await store(obs.map(([t, v]) => [t, round(230.1 + (v / 500) * 0.8, 2)]), "stage", "m");
  const hSimCfs = await store(sim.map(([t, v]) => [t, round(v * 35.3147)]), "discharge", "ft3/s");
  const hHourly = await store(Array.from({ length: 240 }, (_, i) => [new Date(Date.UTC(2024, 5, 1, 6 + i)).toISOString(), round(1.2 + 0.5 * Math.sin(((i + 6 - 9) / 24) * 2 * Math.PI) + rnd() * 0.15, 2)]), "stage", "m");
  const hWeekly = await store(obs.filter((_, i) => i % 7 === 0).map(([t, v]) => [t, round(v * 0.8)]), "discharge", "m3/s");
  const longFormat = [...obs.slice(0, 40).map(([date, flow]) => ({ date, station: "Iowa City", flow })), ...sim.slice(0, 40).map(([date, flow]) => ({ date, station: "Marengo", flow: round(flow * 0.6) }))];

  return [
    // Bars
    { id: "bar-horizontal", group: "bars", title: "Bar", expect: "chart",
      look: "Six horizontal bars, station names whole and down the left, in the order: Iowa, Cedar, Des Moines, Skunk, Wapsipinicon, Maquoketa.",
      args: { title: "Mean annual flow by station", data: STATIONS.map((s) => ({ station: s.station, flow: s.normal })), x: "station", mark: "bar", horizontal: true, labels: { x: "Station", y: "Mean annual flow (m3/s)" } } },
    { id: "column-months", group: "bars", title: "Column, text categories", expect: "chart",
      look: "Twelve columns, January to December left to right.",
      args: { title: "Monthly precipitation, Iowa City", data: monthly, x: "month", mark: "bar", labels: { x: "Month", y: "Precipitation (mm)" } } },
    { id: "column-years", group: "bars", title: "Column, years", expect: "chart",
      look: "Fifteen columns, 2010 to 2024, one per year with no gaps. Nothing in the call says years are categories.",
      args: { title: "Annual peak discharge", data: years, x: "year", mark: "bar", labels: { x: "Water year", y: "Peak discharge (m3/s)" } } },
    { id: "bar-grouped-horizontal", group: "bars", title: "Multiple bar", expect: "chart",
      look: "Two bars per station, side by side. Des Moines reads 183 and 240, not a stacked 423. Legend: 1991-2020 normal, then 2024.",
      args: { title: "Mean flow by station: 1991-2020 normal vs 2024", data: STATIONS.map((s) => ({ station: s.station, "1991-2020 normal": s.normal, "2024": s.y2024 })), x: "station", y: ["1991-2020 normal", "2024"], mark: "bar", horizontal: true, labels: { x: "Station", y: "Mean flow (m3/s)" } } },
    { id: "column-grouped", group: "bars", title: "Multiple column", expect: "chart",
      look: "Two columns per month, side by side. June reads about 127 and 131. Legend: Iowa City, then Cedar Rapids.",
      args: { title: "Monthly precipitation, two stations", data: twoStations, x: "month", y: ["Iowa City", "Cedar Rapids"], mark: "bar", labels: { x: "Month", y: "Precipitation (mm)" } } },
    { id: "column-stacked", group: "bars", title: "Stacked column", expect: "chart",
      look: "One column per month in two colours stacked. June totals about 41.",
      args: { title: "Monthly runoff by component", data: MONTHS.map((month, i) => ({ month, baseflow: round(P_IOWA_CITY[i] * 0.18), quickflow: round(P_IOWA_CITY[i] * 0.14) })), x: "month", y: ["baseflow", "quickflow"], mark: "bar", stacked: true, labels: { x: "Month", y: "Runoff (mm)" } } },

    // Lines
    { id: "line-timeseries", group: "lines", title: "Line, stored timeseries", expect: "chart",
      look: "One line, April to late June 2024. The y axis is titled discharge (m3/s) with no label passed.",
      args: { title: "Daily discharge, Iowa River", data: hObs } },
    { id: "line-records", group: "lines", title: "Line, records", expect: "chart",
      look: "A smooth rising curve with a marker at each of 12 points.",
      args: { title: "Rating curve", data: Array.from({ length: 12 }, (_, i) => ({ stage: round(0.5 + i * 0.4), discharge: round(18 * Math.pow(0.5 + i * 0.4, 2.1)) })), x: "stage", labels: { x: "Stage (m)", y: "Discharge (m3/s)" } } },
    { id: "lines-series", group: "lines", title: "Multiple line, stored series", expect: "chart",
      look: "Two lines that track each other. Legend: observed, then simulated. The y axis is titled discharge (m3/s).",
      args: { title: "Observed vs simulated discharge", data: { observed: hObs, simulated: hSim } } },
    { id: "lines-records-log", group: "lines", title: "Multiple line, log x", expect: "chart",
      look: "Three curves on a log return-period axis, spreading apart to the right. Legend: gumbel, lp3, gev.",
      args: { title: "Flood frequency: three fitted distributions", data: [1.5, 2, 5, 10, 25, 50, 100, 200].map((T) => { const y = -Math.log(-Math.log(1 - 1 / T)); return { T, gumbel: Math.round(520 + 210 * y), lp3: Math.round(505 + 190 * y + 9 * y * y), gev: Math.round(515 + 200 * y + 14 * y * y) }; }), x: "T", y: ["gumbel", "lp3", "gev"], log: ["x"], labels: { x: "Return period (years)", y: "Peak discharge (m3/s)" } } },
    { id: "line-stage", group: "lines", title: "Line, values far from zero", expect: "chart",
      look: "A stage record between 230.1 and 230.9 m that rises and falls across the plot. The y axis does not start at zero; from zero the line would be flat.",
      args: { title: "Stage, Coralville Reservoir", data: hLevel } },
    { id: "line-years", group: "lines", title: "Line, years on a number axis", expect: "chart",
      look: "The x axis reads 2010, 2012 and so on, not 2,010.",
      args: { title: "Annual peak discharge", data: years, x: "year", labels: { x: "Water year", y: "Peak discharge (m3/s)" } } },

    // Two value axes and mixed marks
    { id: "axes-one-quantity-two-units", group: "axes", title: "One quantity in two units", expect: "chart",
      look: "Observed against a left axis in m3/s and simulated against a right axis in ft3/s, each titled with its units. The values are drawn as stored; nothing is converted.",
      args: { title: "Observed (m3/s) and simulated (ft3/s)", data: { observed: hObs, simulated: hSimCfs } } },
    { id: "axes-two-units", group: "axes", title: "Multiple axis line", expect: "chart",
      look: "Discharge against a left axis in m3/s and stage against a right axis in m. Nothing in the call asks for the second axis.",
      args: { title: "Discharge and stage", data: { discharge: hObs, stage: hStage } } },
    { id: "axes-line-and-bars", group: "axes", title: "Line with bars on the right axis", expect: "chart",
      look: "A discharge line, with precipitation as bars against a right axis in mm. Bars are behind the line.",
      args: { title: "Discharge and precipitation", data: { discharge: hObs, precipitation: hPrecip }, mark: { precipitation: "bar" } } },
    { id: "axes-records", group: "axes", title: "Columns with a line on the right axis", expect: "chart",
      look: "Monthly columns against the left axis and a line against a right axis titled Mean flow (m3/s). Months in order.",
      args: { title: "Monthly precipitation and mean flow", data: MONTHS.map((month, i) => ({ month, precip: P_IOWA_CITY[i], flow: round(20 + P_IOWA_CITY[(i + 11) % 12] * 0.6) })), x: "month", y: ["precip", "flow"], mark: { precip: "bar" }, rightAxis: ["flow"], labels: { x: "Month", y: "Precipitation (mm)", y2: "Mean flow (m3/s)" } } },

    // Scatter
    { id: "scatter", group: "scatter", title: "Scatter", expect: "chart",
      look: "Ninety points close to a rising diagonal.",
      args: { title: "Simulated against observed discharge", data: pairs, x: "observed", mark: "point", labels: { x: "Observed (m3/s)", y: "Simulated (m3/s)" } } },
    { id: "scatter-stored-series", group: "scatter", title: "Scatter of one stored series against another", expect: "chart",
      look: "The same ninety points as the scatter above, from two handles joined on time. No point data is in the call.",
      args: { title: "Simulated against observed, from stored series", data: { observed: hObs, simulated: hSim }, x: "observed", mark: "point" } },
    { id: "scatter-color-size", group: "scatter", title: "Scatter with colour and size", expect: "chart",
      look: "Points in two colours by region and in different sizes, with a legend for the regions and one titled Years of record.",
      args: { title: "Mean flow against drainage area, by region", data: gauges, x: "area", y: ["flow"], mark: "point", color: "region", size: "years", labels: { x: "Drainage area (km2)", y: "Mean annual flow (m3/s)", size: "Years of record" } } },
    { id: "scatter-with-line", group: "scatter", title: "Scatter + line", expect: "chart",
      look: "Empirical values as points and the fit as a line through them. The line has no markers.",
      args: { title: "Flood frequency: empirical and fitted", data: frequency, x: "T", y: ["fitted", "empirical"], mark: { empirical: "point" }, log: ["x"], labels: { x: "Return period (years)", y: "Peak discharge (m3/s)" } } },
    { id: "scatter-one-to-one", group: "scatter", title: "Scatter with its 1:1 line", expect: "chart",
      look: "The scatter with a straight diagonal line through it.",
      args: { title: "Simulated against observed, with the 1:1 line", data: pairs.map((p) => ({ ...p, "1:1": p.observed })), x: "observed", y: ["simulated", "1:1"], mark: { simulated: "point" }, labels: { x: "Observed (m3/s)", y: "Simulated (m3/s)" } } },

    // Whole-chart kinds
    { id: "pie", group: "kinds", title: "Pie", expect: "chart",
      look: "Six slices clockwise from the top in the order of the legend. Cropland is 65%, and the labels add to about 100%.",
      args: { title: "Land cover, Iowa River basin above Iowa City", data: [{ cover: "Cropland", area: 5480 }, { cover: "Pasture and grassland", area: 1310 }, { cover: "Forest", area: 640 }, { cover: "Developed", area: 520 }, { cover: "Wetland", area: 290 }, { cover: "Open water", area: 180 }], x: "cover", mark: "pie", labels: { x: "Land cover" } } },
    { id: "boxplot-month", group: "kinds", title: "Boxplot by month, calendar years", expect: "chart",
      look: "Twelve boxes, January to December, highest in late spring and summer. Log y axis.",
      args: { title: "Daily discharge by month, 2021 to 2023", data: hCalendar, mark: "boxplot", groupBy: "month", log: ["y"] } },
    { id: "boxplot-month-water-year", group: "kinds", title: "Boxplot by month, water years", expect: "chart",
      look: "Twelve boxes running October to September, because the record starts on 1 October. The reply says so.",
      args: { title: "Daily discharge by month, water years 2022 and 2023", data: hWaterYears, mark: "boxplot", groupBy: "month" } },
    { id: "boxplot-year", group: "kinds", title: "Boxplot by year", expect: "chart",
      look: "Three boxes: 2021, 2022, 2023.",
      args: { title: "Daily discharge by year", data: hCalendar, mark: "boxplot", groupBy: "year" } },
    { id: "boxplot-hour", group: "kinds", title: "Boxplot by hour of the day", expect: "chart",
      look: "Twenty-four boxes that start at 06:00 and wrap round to 05:00, because the record starts at 06:00. The reply says so. Stage is highest in the afternoon.",
      args: { title: "Stage by hour, ten days", data: hHourly, mark: "boxplot", groupBy: "hour" } },
    { id: "boxplot-weekday", group: "kinds", title: "Boxplot by weekday", expect: "chart",
      look: "Seven boxes starting at Sat, the day the record starts.",
      args: { title: "Stage by weekday, ten days", data: hHourly, mark: "boxplot", groupBy: "weekday" } },
    { id: "boxplot-records", group: "kinds", title: "Boxplot, records, horizontal", expect: "chart",
      look: "Four horizontal boxes in the order Iowa, Cedar, Des Moines, Skunk, with a few outlying points to the right.",
      args: { title: "Annual peak discharge by station, 25 years each", data: peaks, x: "station", mark: "boxplot", horizontal: true, labels: { x: "Station", y: "Annual peak (m3/s)" } } },
    { id: "boxplot-series", group: "kinds", title: "Boxplot, one box per series", expect: "chart",
      look: "Two similar boxes: observed, then simulated.",
      args: { title: "Observed and simulated daily discharge", data: { observed: hObs, simulated: hSim }, mark: "boxplot" } },
    { id: "histogram", group: "kinds", title: "Histogram", expect: "chart",
      look: "Counts skewed toward low flows with a long tail to the right. x is titled discharge (m3/s), y is count.",
      args: { title: "Daily discharge, 2021 to 2023", data: hCalendar, mark: "histogram" } },
    { id: "histogram-two", group: "kinds", title: "Histogram, two series", expect: "chart",
      look: "Two see-through histograms on the same bins, both visible where they overlap.",
      args: { title: "Observed and simulated daily discharge", data: { observed: hObs, simulated: hSim }, mark: "histogram" } },
    { id: "histogram-records", group: "kinds", title: "Histogram, records", expect: "chart",
      look: "A histogram of 100 annual peaks, with no x and no y named.",
      args: { title: "Annual peaks, all stations", data: peaks, mark: "histogram", labels: { x: "Annual peak (m3/s)" } } },
    { id: "density", group: "kinds", title: "Density", expect: "chart",
      look: "Two smooth curves with one peak each, near 150 m3/s, and a tail to the right.",
      args: { title: "Observed and simulated daily discharge", data: { observed: hObs, simulated: hSim }, mark: "density" } },

    // Refusals: each must be an error that says what to do.
    { id: "refuse-misspelled-y", group: "refusals", title: "Misspelled y column", expect: "error", look: "Names the column and lists the columns there are.",
      args: { title: "t", data: monthly, x: "month", y: ["precipitation"], mark: "bar" } },
    { id: "refuse-misspelled-x", group: "refusals", title: "Misspelled x column", expect: "error", look: "Names the column and lists the columns there are.",
      args: { title: "t", data: monthly, x: "mon" } },
    { id: "refuse-several-numeric", group: "refusals", title: "A table with several numeric columns and no y", expect: "error", look: "Asks for y and lists the numeric columns. Drawing them all would put a probability on the discharge axis.",
      args: { title: "t", data: [{ returnPeriod: 2, exceedanceProb: 0.5, estimate: 600, empirical: 612 }, { returnPeriod: 10, exceedanceProb: 0.1, estimate: 993, empirical: 1050 }], x: "returnPeriod" } },
    { id: "refuse-no-x", group: "refusals", title: "Records with no x", expect: "error", look: "Asks for x and lists the columns.",
      args: { title: "t", data: monthly } },
    { id: "refuse-text-on-log", group: "refusals", title: "Text on a log x", expect: "error", look: "Says a log x can't place text.",
      args: { title: "t", data: monthly, x: "month", log: ["x"] } },
    { id: "refuse-three-units", group: "refusals", title: "Three units", expect: "error", look: "Names the three units and points to rightAxis.",
      args: { title: "t", data: { discharge: hObs, precipitation: hPrecip, stage: hStage } } },
    { id: "refuse-size-without-points", group: "refusals", title: "size without points", expect: "error", look: "Says to set mark to point.",
      args: { title: "t", data: gauges, x: "area", y: ["flow"], size: "years" } },
    { id: "refuse-pie-timeseries", group: "refusals", title: "Pie with no slice names", expect: "error", look: "Says what a pie needs.",
      args: { title: "t", data: hObs, mark: "pie" } },
    { id: "refuse-histogram-log", group: "refusals", title: "Histogram on a log scale", expect: "error", look: "Says to leave log out.",
      args: { title: "t", data: hObs, mark: "histogram", log: ["x"] } },
    { id: "refuse-groupby-line", group: "refusals", title: "groupBy on a line", expect: "error", look: "Says groupBy is for a boxplot.",
      args: { title: "t", data: hObs, groupBy: "month" } },
    { id: "refuse-boxplot-units", group: "refusals", title: "Boxplot of two units", expect: "error", look: "Names both units.",
      args: { title: "t", data: { discharge: hObs, precipitation: hPrecip }, mark: "boxplot" } },
    { id: "refuse-unknown-argument", group: "refusals", title: "A misspelled argument", expect: "error", look: "Names colour and suggests color.",
      args: { title: "t", data: gauges, x: "area", y: ["flow"], mark: "point", colour: "region" } },
    { id: "refuse-old-argument", group: "refusals", title: "An argument from the old definition", expect: "error", look: "Names yFields as not an argument.",
      args: { title: "t", data: monthly, x: "month", yFields: ["precip"] } },
    { id: "refuse-stray-mark", group: "refusals", title: "A mark for a series that isn't drawn", expect: "error", look: "Names the stray series and lists the ones drawn.",
      args: { title: "t", data: monthly, x: "month", mark: { rain: "bar" } } },
    { id: "refuse-nothing-to-draw", group: "refusals", title: "Nothing a log scale can show", expect: "error", look: "Says there is nothing to draw and counts the values by reason.",
      args: { title: "t", data: [{ T: 2, q: 0 }, { T: 10, q: 0 }, { T: 100, q: -1 }], x: "T", log: ["y"] } },
    { id: "refuse-joined-table", group: "refusals", title: "A table among joined inputs", expect: "error", look: "Says each joined input has to be a timeseries.",
      args: { title: "t", data: { discharge: hObs, table: hColumnTable } } },

    // Awkward inputs: what a caller may plausibly send. Where no outcome is set, the
    // right behaviour has not been decided; the image shows what happens today. Where the
    // chart is drawn with a warning, the warning is in the reply shown under the image.
    { id: "awkward-pairs-inline", group: "awkward", title: "Inline [time, value] pairs", expect: "chart",
      look: "Three annual values on a time axis, from pairs as a timeseries tool returns them inline. No x is named.",
      args: { title: "Annual peaks, as pairs", data: [["2021", 812.4], ["2022", 1104.9], ["2023", 930.2]], mark: "point" } },
    { id: "awkward-columns-inline", group: "awkward", title: "Inline data by columns", expect: "chart",
      look: "The same curve as a rating curve from records: discharge rising with stage.",
      args: { title: "Rating curve, sent as columns", data: { stage: [0.5, 0.9, 1.3, 1.7, 2.1, 2.5], discharge: [4.2, 14.4, 31.2, 54.9, 85.5, 123.4] }, x: "stage" } },
    { id: "awkward-columns-series", group: "awkward", title: "Stored timeseries by columns", expect: "chart",
      look: "The same hydrograph as line-timeseries: 90 days, not two stray points. The reply says it was read as rows.",
      args: { title: "Daily discharge, stored as [[times], [values]]", data: hColumns } },
    { id: "awkward-columns-table", group: "awkward", title: "Stored table by columns", expect: "chart",
      look: "Twelve monthly columns, January to December.",
      args: { title: "Monthly precipitation, stored as columns", data: hColumnTable, x: "month", mark: "bar" } },
    { id: "awkward-dotted-field", group: "awkward", title: "Column names with a dot", expect: "chart",
      look: "Twelve columns of precipitation, with the axes titled month.name and precip.mm. An empty frame means the dot was read as a path into the record.",
      args: { title: "Column named precip.mm", data: monthly.map((r) => ({ "month.name": r.month, "precip.mm": r.precip })), x: "month.name", mark: "bar" } },
    { id: "awkward-field-named-value", group: "awkward", title: "x column named value", expect: "chart",
      look: "Points falling from top left to bottom right, x from 1 to 10. A rising diagonal means x was overwritten by the y values.",
      args: { title: "x is a column called value", data: Array.from({ length: 10 }, (_, i) => ({ value: i + 1, fitted: 100 - 10 * i })), x: "value", mark: "point" } },
    { id: "awkward-long-format", group: "awkward", title: "Two stations in one column, no color", expect: "chart",
      look: "One line that zigzags between the two stations, which is what the call asks for. The reply must warn that the line doubles back and point to color.",
      args: { title: "Long-format records, line", data: longFormat, x: "date", y: ["flow"] } },
    { id: "awkward-long-format-color", group: "awkward", title: "The same, with color", expect: "chart",
      look: "Two lines, one per station, with a legend and no warning.",
      args: { title: "Long-format records, one line per station", data: longFormat, x: "date", y: ["flow"], color: "station" } },
    { id: "awkward-duplicate-times", group: "awkward", title: "Stored series with repeated timestamps", expect: "chart",
      look: "Each day has two values, so the line zigzags. The reply must warn that the line doubles back.",
      args: { title: "Timeseries with every timestamp twice", data: hDuplicates } },
    { id: "awkward-zeros-on-log", group: "awkward", title: "Zero flows on a log y", expect: "chart",
      look: "The hydrograph on a log axis with a gap where days 31 to 40 are zero. The reply must warn that 10 values are zero or negative on a log scale.",
      args: { title: "Zero flows, log y", data: hZeros, log: ["y"] } },
    { id: "awkward-gap", group: "awkward", title: "Missing values in a line", expect: "chart",
      look: "Fifteen days are missing in May. The line breaks there and does not run straight across. The reply says 15 values are missing, with no warning.",
      args: { title: "A gap in the record", data: hGap } },
    { id: "awkward-different-steps", group: "awkward", title: "A daily and a weekly series together", expect: "chart",
      look: "A daily line and a weekly line, both unbroken. The weekly one must not be chopped into separate points by the days it has no value for.",
      args: { title: "Daily and weekly discharge", data: { daily: hObs, weekly: hWeekly } } },
    { id: "awkward-us-dates", group: "awkward", title: "Dates not in ISO form",
      look: "A time axis in date order would be right. Thirty separate categories is the hazard.",
      args: { title: "Dates written 04/01/2024", data: obs.slice(0, 30).map(([t, flow]) => ({ date: `${t.slice(5, 7)}/${t.slice(8, 10)}/${t.slice(0, 4)}`, flow })), x: "date" } },
    { id: "awkward-epoch-times", group: "awkward", title: "Times as epoch milliseconds", expect: "chart",
      look: "A date axis running through April 2024, because the column is named time. An axis of thirteen-digit numbers is the hazard.",
      args: { title: "Times as numbers", data: obs.slice(0, 30).map(([t, flow]) => ({ time: Date.parse(t), flow })), x: "time" } },
    { id: "awkward-numeric-strings", group: "awkward", title: "Numbers sent as strings", expect: "chart",
      look: "Twelve columns at the right heights, as in column-months.",
      args: { title: "Values as strings", data: monthly.map((r) => ({ month: r.month, precip: String(r.precip) })), x: "month", mark: "bar" } },
    { id: "awkward-many-categories", group: "awkward", title: "150 categories",
      look: "Can any label be read?",
      args: { title: "150 stations", data: Array.from({ length: 150 }, (_, i) => ({ station: `Station ${String(i + 1).padStart(3, "0")}`, flow: Math.round(20 + rnd() * 200) })), x: "station", mark: "bar" } },
    { id: "awkward-many-series", group: "awkward", title: "14 series", expect: "chart",
      look: "The legend wraps into rows above the plot and the image is no wider than the others. Colours repeat after ten series, which is still open.",
      args: { title: "Fourteen ensemble members", data: obs.slice(0, 40).map(([date, v]) => Object.fromEntries([["date", date], ...Array.from({ length: 14 }, (_, k) => [`member ${k + 1}`, round(v * (0.7 + k * 0.05))])])), x: "date", y: Array.from({ length: 14 }, (_, k) => `member ${k + 1}`) } },
    { id: "awkward-long-title", group: "awkward", title: "A long title", expect: "chart",
      look: "The whole title, wrapped onto three lines, on an image no wider than the others.",
      args: { title: "Observed and simulated daily mean discharge of the Iowa River at Iowa City, Iowa (USGS 05454500), April to June 2024, bucket model with calibrated infiltration", data: { observed: hObs, simulated: hSim } } },
    { id: "awkward-values-only", group: "awkward", title: "Stored values with no times", expect: "chart",
      look: "The hydrograph's shape against an x axis titled index, running 1 to 90.",
      args: { title: "A bare array of values", data: hValuesOnly } },
    { id: "awkward-zoneless-times", group: "awkward", title: "Hourly times with no zone", expect: "chart",
      look: "Eight points three hours apart. The first sits on the tick for midnight on 1 June and the last at 21:00, on any server.",
      args: { title: "Times with no zone, as written", data: Array.from({ length: 8 }, (_, i) => ({ time: `2024-06-01T${String(i * 3).padStart(2, "0")}:00`, stage: round(1.2 + Math.sin(i / 2) * 0.4, 2) })), x: "time", mark: "point" } },
    { id: "awkward-single-point", group: "awkward", title: "One record",
      look: "Is the one point visible?",
      args: { title: "A single value", data: [{ T: 100, fitted: 1486 }], x: "T" } },
    { id: "awkward-large", group: "awkward", title: "60,000 points", expect: "chart",
      look: "Draws as a dense band with its peaks. The reply says the line was drawn from a few thousand of the 60,000 points.",
      args: { title: "164 years of daily flow", data: hLarge } },
  ];
}

// --- Run ---------------------------------------------------------------------------------

/** The call as shown: long arrays cut to their first two items, handles named by what they hold. */
function shown(v: unknown, labels: Map<string, string>): unknown {
  if (typeof v === "string") return labels.get(v) ?? v;
  if (Array.isArray(v)) return v.length > 3 ? [...v.slice(0, 2).map((x) => shown(x, labels)), `… ${v.length} in all`] : v.map((x) => shown(x, labels));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shown(x, labels)]));
  return v;
}

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

interface Result extends Omit<Case, "args"> {
  call: unknown;
  outcome: "chart" | "error";
  ok: boolean | null;
  file?: string;
  reply: string;
  /** The reply's structured content, without the spec. */
  structured: Record<string, unknown>;
  ms: number;
}

function page(results: Result[], ran: string): string {
  const groups = [...new Set(results.map((r) => r.group))];
  const verdict = (r: Result): string =>
    r.ok === null ? `<span class="tag">${r.outcome === "chart" ? "drew" : "refused"}, no outcome set</span>`
      : r.ok ? `<span class="tag ok">${r.outcome === "chart" ? "drew" : "refused"}, as it should</span>`
        : `<span class="tag bad">${r.outcome === "chart" ? "drew, but should be refused" : "refused, but should draw"}</span>`;
  const section = (r: Result): string => `
<section id="${r.id}">
  <h3>${esc(r.title)} <code>${r.id}</code> ${verdict(r)} <span class="ms">${r.ms} ms</span></h3>
  <p><b>Look for:</b> ${esc(r.look)}</p>
  ${r.file ? `<img src="${r.file}" alt="${esc(r.title)}">` : ""}
  <p class="reply">${esc(r.reply)}</p>
  <details><summary>Call</summary><pre>${esc(JSON.stringify(r.call, null, 2))}</pre></details>
</section>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>make_chart gallery</title>
<style>
  body { font: 15px/1.5 system-ui, "Segoe UI", Arial, sans-serif; max-width: 860px; margin: 0 auto; padding: 24px 16px 64px; color: #17212b; background: #f4f6f8; }
  h1 { font-size: 26px; margin: 0 0 4px; } h2 { font-size: 20px; margin: 40px 0 0; padding-top: 16px; border-top: 2px solid #17212b; text-transform: capitalize; }
  h3 { font-size: 16px; margin: 0 0 6px; } section { margin: 24px 0 0; padding-bottom: 20px; border-bottom: 1px solid #d3dbe5; }
  p { margin: 6px 0; } img { display: block; max-width: 100%; width: 720px; background: #fff; border: 1px solid #d3dbe5; margin: 8px 0; }
  code, pre { font: 13px/1.45 Consolas, "Courier New", monospace; } code { background: #e6ebf1; padding: 1px 5px; border-radius: 3px; font-weight: normal; }
  pre { background: #e6ebf1; padding: 10px 12px; overflow-x: auto; } .reply { color: #55657a; font-size: 14px; overflow-wrap: anywhere; }
  .tag { font-size: 12px; font-weight: 600; padding: 2px 8px; border-radius: 3px; background: #e6ebf1; color: #55657a; white-space: nowrap; }
  .tag.ok { background: #dcf1e5; color: #17693f; } .tag.bad { background: #fbe0dc; color: #a12c25; } .ms { font-size: 12px; font-weight: normal; color: #55657a; }
  nav a { margin-right: 12px; }
</style></head><body>
<h1>make_chart gallery</h1>
<p>${results.length} cases, run ${ran}. ${results.filter((r) => r.ok === false).length} did the opposite of what the case sets. Whether a chart looks right is for you to judge against "Look for".</p>
<nav>${groups.map((g) => `<a href="#g-${g}">${g}</a>`).join("")}</nav>
${groups.map((g) => `<h2 id="g-${g}">${g}</h2>${results.filter((r) => r.group === g).map(section).join("")}`).join("\n")}
</body></html>`;
}

const blobRoot = await mkdtemp(join(tmpdir(), "mcp-chart-gallery-"));
const ctx = new ServerContext({ blobRoot });
await ctx.init();
const server = await createServer(ctx);
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "chart-gallery", version: "0.0.0" });
await Promise.all([client.connect(clientT), server.connect(serverT)]);
const session = await ctx.store.createSession();
ctx.setCurrent(session);

const labels = new Map<string, string>();
const store = async (payload: unknown, standard_name?: string, units?: string): Promise<string> => {
  const timeseries = standard_name !== undefined;
  // The store wants a timeseries described. The period is read from [time, value] pairs where
  // the payload is pairs; the awkward layouts get the hydrograph's period.
  const pairs = Array.isArray(payload) && Array.isArray(payload[0]) && payload[0].length === 2 ? (payload as [string, unknown][]) : undefined;
  const temporal = { start: pairs?.[0][0] ?? "2024-04-01", end: pairs?.[pairs.length - 1][0] ?? "2024-06-29", step: "P1D" };
  const put = await ctx.store.put(session, payload, timeseries ? { kind: "timeseries", units, standard_name, temporal, forceHandle: true } : ({ kind: "artifact", forceHandle: true } as any));
  const handle = put.kind === "handle" ? put.descriptor.handle : "";
  const size = Array.isArray(payload) ? `${payload.length} items` : "a table";
  labels.set(handle, timeseries ? `<stored ${standard_name}, ${units}, ${size}>` : `<stored ${size}>`);
  return handle;
};

let failed = 0;
try {
  const cases = (await buildCases(store)).filter((c) => !only || only.includes(c.group) || only.includes(c.id));
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  const results: Result[] = [];
  for (const { args, ...c } of cases) {
    const t0 = Date.now();
    const r: any = await client.callTool({ name: "make_chart", arguments: { ...args, session } });
    const ms = Date.now() - t0;
    const image = r.content?.find((x: any) => x.type === "image");
    const outcome = r.isError ? "error" : "chart";
    const ok = c.expect ? c.expect === outcome : null;
    if (ok === false) failed++;
    if (image) await writeFile(join(OUT, `${c.id}.png`), Buffer.from(image.data, "base64"));
    const reply = String(r.content?.find((x: any) => x.type === "text")?.text ?? "").replace(/ws:\/\/\S+?(?=[.,;]?(?:\s|$))/g, "<handle>");
    const { spec: _spec, handle: _handle, ...structured } = (r.structuredContent ?? {}) as Record<string, unknown>;
    results.push({ ...c, call: shown(args, labels), outcome, ok, file: image ? `${c.id}.png` : undefined, reply, structured, ms });
    console.log(`${ok === false ? "WRONG" : outcome === "chart" ? "drew " : "error"}  ${c.id}  (${ms} ms)`);
  }
  await writeFile(join(OUT, "cases.json"), JSON.stringify(results, null, 2));
  await writeFile(join(OUT, "index.html"), page(results, new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC"));
  console.log(`\n${results.length} cases, ${failed} did the opposite of what the case sets. Open ${join(OUT, "index.html")}`);
} finally {
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
