// A template for an analysis function of this server's own. Copy it to a file of your own in
// this folder, named for the function (anomaly.ts), and change everything in it. Every .ts
// file here is loaded when the server starts and must export one function; a file whose name
// starts with "_", like this one, is left out. Nothing else needs changing: the function is
// listed by list_analysis_functions under its group, found by its keywords, described by
// describe_analysis_function, called through invoke_analysis_function as
// hydromcp:<name>, and its searches and cases are run by npm test
// (test/added-functions.test.ts).

import { deriveMeta } from "@hydromcp/workspace-store";
import { outcome } from "../../gateway/outcome.ts";
import { readSeries } from "../../hydrolang-fixes/numerics.ts";
import type { OwnFunction } from "../types.ts";

export const SERIES_ANOMALY: OwnFunction = {
  // The id after "hydromcp:": a short word for the kind of function, a dot, its name.
  name: "series.anomaly",
  // "Statistics & Frequency" or "Fluxes, Process Methods & Modeling".
  topic: "Statistics & Frequency",
  // One sentence, in the words a user would search for.
  summary: "Anomaly of a series: each value minus the mean of the series, such as monthly rainfall above or below its average.",
  // params (settings), args (function arguments) and data (the series) are the only names.
  inputs: [
    {
      name: "data",
      role: "data", // the input can be a handle: the stored data is passed to run in its place
      type: "Array",
      required: true,
      description: "A series with times, either a stored timeseries named by handle or [time, value] pairs, in any units.",
    },
  ],
  // "| stored series": the result may come back as a handle, as any series over the inline limit does.
  output: { kind: "[time, value][] | stored series", description: "[time, anomaly] pairs, in the units of the series; a missing value stays missing." },
  limits: "Missing values are left out of the mean. A series with no value is refused.",
  example: { data: [["2024-01-01", 2], ["2024-02-01", 4], ["2024-03-01", 6]] },

  // The heading it is listed under: one of the groups in gateway/keywords.ts.
  group: "Trends and time series",
  // At least three phrases a user would search for it by. A single word is a keyword only when
  // it names the method or its result, never an everyday word (gateway/keywords.ts).
  keywords: ["anomaly", "anomalies", "departure from the mean", "departure from average", "deviation from the mean"],
  // Searches a user would make: each must list this function among the first five results.
  searches: ["rainfall anomaly", "departure from the mean of a series"],
  // Calls with results worked out by hand or by another program.
  cases: [
    {
      inputs: { data: [["2024-01-01", 2], ["2024-02-01", 4], ["2024-03-01", 6]] },
      returns: [["2024-01-01", -2], ["2024-02-01", 0], ["2024-03-01", 2]],
    },
    {
      inputs: { data: [["2024-01-01", 1.5], ["2024-02-01", null], ["2024-03-01", 2.5]] },
      returns: [["2024-01-01", -0.5], ["2024-02-01", null], ["2024-03-01", 0.5]],
    },
  ],

  // `context.handles.data` is the description of a stored input (its units, time step and what
  // it measures), when `data` was given as a handle.
  run({ data } = {}, context) {
    const { times, values } = readSeries(data);
    if (!times || !values) throw new Error("series.anomaly: data must be a series with times.");
    const present = values.filter((v) => v !== null && Number.isFinite(Number(v))).map(Number);
    if (!present.length) throw new Error("series.anomaly: data has no value.");
    const mean = present.reduce((a, b) => a + b, 0) / present.length;
    const value = times.map((t, i) => [t, values[i] === null || !Number.isFinite(Number(values[i])) ? null : Number(values[i]) - mean]);
    const parent = context.handles.data;
    return outcome(value, {
      note: `Anomaly from the mean, ${mean}, of ${present.length} value(s).`,
      // A stored result keeps the units, time step and quantity of the series it came from, so
      // the next function can use it. Only when the result is in the units of its input.
      ...(parent ? { meta: deriveMeta(parent, { kind: "timeseries", method: "anomaly from the mean (hydromcp:series.anomaly)", forceHandle: true }) } : {}),
    });
  },
};
