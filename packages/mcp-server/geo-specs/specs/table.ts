// Table ops: filter, join (the other nine table ops have no spec
// yet). Inputs are small tables written here, stored and passed by handle. The right rows follow
// from the tables.

import { type GeoOpSpec, type Output } from "../lib/spec.ts";

const FLOWS = [{ site: "A", q: 10 }, { site: "B", q: 30 }, { site: "C", q: null }, { site: "D" }];
const sites = (o: Output) => (o.rows ?? []).map((r) => r.site).sort();
const are = (want: string[]) => (o: Output) => (JSON.stringify(sites(o)) === JSON.stringify(want) ? null : `rows for sites ${JSON.stringify(sites(o))}, expected ${JSON.stringify(want)}`);

/** Five sites with a tie and an empty cell, for sorting and taking the first rows. */
const RANKED = [{ site: "A", q: 3 }, { site: "B", q: 1 }, { site: "C", q: null }, { site: "D", q: 2 }, { site: "E", q: 1 }];

const LEFT = [{ site: "A" }, { site: "C" }];
const RIGHT = [{ site: "A", v: 1 }, { site: "D", v: 2 }];

// The layouts a table is stored in besides rows of records: a daily discharge
// series as retrieve_data stores one, the same held by columns, a vendor body with its records
// under a key, and a CSV download.
const DAYS = ["2020-01-01", "2020-01-02", "2020-01-03", "2020-01-04"];
const DISCHARGE = { series: DAYS.map((t, i) => [t, [10, 30, null, 50][i]] as [string, number | null]), name: "discharge", units: "m3/s" };
const RAIN = { series: DAYS.slice(1).map((t, i) => [t, [5, 0, 12][i]] as [string, number | null]), name: "precipitation", units: "mm" };
const BY_COLUMNS = { table: { site: ["A", "B", "C"], q: [10, 30, 5] } };
const VENDOR_BODY = { table: { metadata: { count: 3 }, results: [{ site: "A", q: 10 }, { site: "B", q: 30 }, { site: "C", q: 5 }] } };
const CSV = { csv: "site_no,date,flow rate\n05454500,2020-01-01,10\n05454500,2020-01-02,\n05453520,2020-01-03,7.5\n" };

// Columns as vendors name them: a space, and a USGS parameter code.
const ODD = [
  { site: "A", "flow rate": 10, "00060": 5, month: 1 },
  { site: "A", "flow rate": 30, "00060": 6, month: 2 },
  { site: "B", "flow rate": 5, "00060": 7, month: 1 },
];
const column = (o: Output, name: string) => (o.rows ?? []).map((r) => r[name]);
/** A table op's result on the discharge series that is still that series. */
const STILL_A_SERIES = (o: Output) => (o.kind !== "timeseries" ? `stored as ${o.kind}, not a timeseries` : same([o.series?.standard_name, o.series?.units, o.series?.step], ["discharge", "m3/s", "P1D"], "what the series says of itself"));
const A_TABLE = (o: Output) => (o.kind === "table" ? null : `stored as ${o.kind}; it is no longer the series, and should be a table`);

// Numbers held as text and times written in several ways, as vendors send them: '999' sorted
// after '1000' and `area > '950'` kept only '999'; `t <= '2024-06-30'` left out that day's hours.
const AS_TEXT = [{ site: "A", area: "999", t: "2024-06-30T05:00Z" }, { site: "B", area: "1000", t: "2024-07-01T00:00Z" }, { site: "C", area: "20.5", t: "2024-06-29" }];
const same = (got: unknown, want: unknown, what: string) => (JSON.stringify(got) === JSON.stringify(want) ? null : `${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);

// Stations, as a weather network's table gives them.
const STATIONS = [
  { id: "GHCND:USC00134101", name: "IOWA CITY", latitude: 41.6092, longitude: -91.5052, elevation: 198 },
  { id: "GHCND:USW00014990", name: "CEDAR RAPIDS", latitude: 41.8833, longitude: -91.7167, elevation: 263 },
  { id: "GHCND:USC00138688", name: "TIPTON", latitude: 41.95, longitude: -91.2, elevation: 245 },
];
// NOAA CDO's two bodies: observations without coordinates, and the stations with them.
const NOAA_DATA = { table: { metadata: { resultset: { count: 2 } }, results: [
  { date: "2024-06-15T00:00:00", datatype: "PRCP", station: "GHCND:USC00134101", value: 124 },
  { date: "2024-06-15T00:00:00", datatype: "PRCP", station: "GHCND:USW00014990", value: 30 },
] } };
const NOAA_STATIONS = { table: { metadata: { resultset: { count: 3 } }, results: STATIONS } };

export const TABLE: GeoOpSpec[] = [
  {
    id: "table.filter",
    source: "containers/geo-transform/src/ops/table.mjs filter + ops/compare.mjs",
    consumes: "a table: rows of records",
    produces: "the rows whose column meets the comparison",
    params: [
      { name: "column", type: "string", required: true, example: "q", wrongValue: 5, misspelling: "col" },
      { name: "op", type: "string", required: true, allowed: ["==", "!=", ">", ">=", "<", "<="], example: ">=", wrongValue: "=>", misspelling: "operator" },
      { name: "value", type: "number", required: true, example: 10, misspelling: "val", note: "a number or text" },
    ],
    baseline: { input: { table: FLOWS }, params: { column: "q", op: ">=", value: 10 }, check: are(["A", "B"]) },
    cases: [
      { id: "number-given-as-text", desc: "q == '10' against a numeric column compares as numbers", params: { column: "q", op: "==", value: "10" }, expect: "ok", check: are(["A"]) },
      { id: "empty-cell-is-not-small", desc: "q < 20: the rows with nothing in q are not 'less than 20'", params: { column: "q", op: "<", value: 20 }, expect: "ok", check: are(["A"]) },
      { id: "empty-cell-is-not-equal", desc: "q != 10 keeps the rows with nothing in q", params: { column: "q", op: "!=", value: 10 }, expect: "ok", check: are(["B", "C", "D"]) },
      { id: "no-such-column", desc: "a column the table doesn't have is refused, naming the ones it has", params: { column: "flow", op: ">", value: 1 }, expect: "reject", mentions: /no column 'flow'.*site, q/s },
      {
        id: "nothing-matches",
        desc: "q > 99 keeps nothing, and the reply says so with what the column holds",
        params: { column: "q", op: ">", value: 99 },
        expect: "ok",
        check: (o) => (o.rows?.length ? "a row was kept" : /No row has q > 99.*10, 30/.test(o.text) ? null : `the reply doesn't say nothing matched: ${o.text.slice(0, 160)}`),
      },
      {
        id: "a-stored-timeseries",
        desc: "a discharge series is a table of time and discharge: the days at 30 m3/s and above, and a reply that names the columns",
        input: DISCHARGE,
        params: { column: "discharge", op: ">=", value: 30 },
        expect: "ok",
        check: (o) => same(o.rows, [{ time: "2020-01-02", discharge: 30 }, { time: "2020-01-04", discharge: 50 }], "rows")
          ?? (/is a timeseries and was read as a table with the columns time, discharge/.test(o.text) && /columns are time, discharge/.test(o.text) ? null : `the reply doesn't name the columns: ${o.text.slice(0, 240)}`),
      },
      {
        id: "a-filtered-timeseries-is-still-one",
        desc: "the days at 30 m3/s and above are still a discharge series: stored as a timeseries in m3/s on the daily step, from its first kept day to its last",
        input: DISCHARGE,
        params: { column: "discharge", op: ">=", value: 30 },
        expect: "ok",
        check: (o) => STILL_A_SERIES(o) ?? same([o.series?.start, o.series?.end], ["2020-01-02", "2020-01-04"], "its span") ?? (/still a series, so stored as a timeseries/.test(o.text) ? null : `the reply doesn't say it is a timeseries: ${o.text.slice(0, 240)}`),
      },
      {
        id: "a-filtered-timeseries-filtered-again",
        desc: "the result of one table op on a series goes into the next like any table: >= 30, then < 50",
        input: { op: "table.filter", input: DISCHARGE, params: { column: "discharge", op: ">=", value: 30 } },
        params: { column: "discharge", op: "<", value: 50 },
        expect: "ok",
        check: (o) => STILL_A_SERIES(o) ?? same(o.rows, [{ time: "2020-01-02", discharge: 30 }], "rows"),
      },
      { id: "a-table-stored-by-columns", desc: "{site: [...], q: [...]} is read as rows", input: BY_COLUMNS, params: { column: "q", op: ">", value: 8 }, expect: "ok", check: are(["A", "B"]) },
      { id: "a-vendor-body", desc: "a body with its records under 'results' is read as those records", input: VENDOR_BODY, params: { column: "q", op: ">", value: 8 }, expect: "ok", check: are(["A", "B"]) },
      {
        id: "a-csv-download",
        desc: "CSV as a vendor sent it: numbers compare as numbers, an empty cell matches nothing, a site number keeps its leading zero",
        input: CSV,
        params: { column: "flow rate", op: ">", value: 8 },
        expect: "ok",
        check: (o) => same(o.rows, [{ site_no: "05454500", date: "2020-01-01", "flow rate": 10 }], "rows"),
      },
      { id: "not-a-table", desc: "a stored body with no records in it is refused, saying what a table is", input: { table: { status: "ok", message: "no data" } }, expect: "reject", mentions: /holds no table/ },
      { id: "numbers-held-as-text", desc: "area > '950' on areas held as text compares numbers: '999' and '1000'", input: { table: AS_TEXT }, params: { column: "area", op: ">", value: "950" }, expect: "ok", check: are(["A", "B"]) },
      { id: "a-date-against-times", desc: "t <= '2024-06-30' keeps the times on that day, and the date before it", input: { table: AS_TEXT }, params: { column: "t", op: "<=", value: "2024-06-30" }, expect: "ok", check: are(["A", "C"]) },
      {
        id: "a-qualifier-among-numbers",
        desc: "flow >= 100 where USGS wrote 'Ice' for a missing day: only 150 is kept (Ice compared as text and was kept), and the reply counts the text",
        input: { table: [{ site: "A", flow: "Ice" }, { site: "B", flow: 50 }, { site: "C", flow: 150 }] },
        params: { column: "flow", op: ">=", value: 100 },
        expect: "ok",
        check: (o) => are(["C"])(o) ?? (/1 cell\(s\) of 'flow' hold text that isn't a number \("Ice"\)/.test(o.text) ? null : `the reply doesn't count it: ${o.text.slice(0, 200)}`),
      },
    ],
  },
  {
    id: "table.derive",
    source: "containers/geo-transform/src/ops/table.mjs derive",
    consumes: "a table: rows of records, or a stored timeseries",
    produces: "the same rows with a new column computed from two operands",
    params: [
      { name: "newCol", type: "string", required: true, example: "x", wrongValue: 5, misspelling: "name" },
      { name: "left", type: "string", required: true, example: "q", misspelling: "a", note: "a column name or a number" },
      { name: "op", type: "string", required: true, allowed: ["+", "-", "*", "/"], example: "*", wrongValue: "x", misspelling: "operator" },
      { name: "right", type: "number", required: true, example: 2, misspelling: "b", note: "a column name or a number" },
    ],
    baseline: { input: { table: FLOWS }, params: { newCol: "x", left: "q", op: "*", right: 2 }, check: (o) => same(column(o, "x"), [20, 60, null, null], "x (an empty q gives an empty x, not 0)") },
    cases: [
      { id: "column-names-with-a-space-or-digits", desc: "'flow rate' + '00060'", input: { table: ODD }, params: { newCol: "x", left: "flow rate", op: "+", right: "00060" }, expect: "ok", check: (o) => same(column(o, "x"), [15, 36, 12], "x") },
      { id: "division-by-zero", desc: "a cell divided by 0 is empty", params: { newCol: "x", left: "q", op: "/", right: 0 }, expect: "ok", check: (o) => same(column(o, "x"), [null, null, null, null], "x") },
      { id: "no-such-column", desc: "an operand that is neither a column nor a number", params: { newCol: "x", left: "flow", op: "*", right: 2 }, expect: "reject", mentions: /no column 'flow'.*site, q/s },
      {
        id: "a-stored-timeseries",
        desc: "discharge in m3/s times 35.3147: the series in cfs, as a table",
        input: DISCHARGE,
        params: { newCol: "cfs", left: "discharge", op: "*", right: 35.3147 },
        expect: "ok",
        check: (o) => {
          const got = column(o, "cfs"), want = [10, 30, null, 50].map((v) => (v === null ? null : v * 35.3147));
          const off = want.findIndex((w, i) => (w === null ? got[i] !== null : !(Math.abs(got[i] - w) < 1e-9)));
          return off >= 0 ? `cfs on ${DAYS[off]}: ${got[off]}, expected ${want[off]}` : same(column(o, "time"), DAYS, "time") ?? A_TABLE(o);
        },
      },
    ],
  },
  {
    id: "table.groupby-aggregate",
    source: "containers/geo-transform/src/ops/table.mjs groupbyAggregate (arquero rollup)",
    consumes: "a table: rows of records, or a stored timeseries",
    produces: "one row per group with one column per aggregate",
    params: [
      { name: "groupBy", type: "array", required: true, example: ["site"], wrongValue: "site", misspelling: "by" },
      { name: "aggregates", type: "object", required: true, example: { n: { fn: "count" } }, wrongValue: "mean", misspelling: "aggs", note: "{ outCol: { fn, col } }; fn in sum, mean, min, max, median, count, stdev" },
    ],
    baseline: {
      input: { table: ODD },
      params: { groupBy: ["site"], aggregates: { "mean flow": { fn: "mean", col: "flow rate" }, n: { fn: "count" } } },
      check: (o) => same(o.rows, [{ site: "A", "mean flow": 20, n: 2 }, { site: "B", "mean flow": 5, n: 1 }], "rows"),
    },
    cases: [
      {
        id: "empty-cells-left-out",
        desc: "the mean of 10, nothing and 30 is 20",
        input: { table: [{ g: 1, q: 10 }, { g: 1, q: null }, { g: 1, q: 30 }] },
        params: { groupBy: ["g"], aggregates: { mean: { fn: "mean", col: "q" } } },
        expect: "ok",
        check: (o) => same(o.rows, [{ g: 1, mean: 20 }], "rows"),
      },
      {
        id: "sample-standard-deviation",
        desc: "stdev of 1, 2, 3, 4 is sqrt(5/3), the sample form",
        input: { table: [1, 2, 3, 4].map((v) => ({ g: 1, v })) },
        params: { groupBy: ["g"], aggregates: { sd: { fn: "stdev", col: "v" } } },
        expect: "ok",
        check: (o) => (Math.abs(o.rows![0].sd - Math.sqrt(5 / 3)) < 1e-9 ? null : `stdev ${o.rows![0].sd}, expected ${Math.sqrt(5 / 3)}`),
      },
      { id: "unknown-aggregate", desc: "fn 'avg' is not one of the aggregates", params: { groupBy: ["site"], aggregates: { m: { fn: "avg", col: "flow rate" } } }, expect: "reject", mentions: /avg.*mean/s },
      { id: "aggregate-not-an-object", desc: "{ mean: 'flow rate' } is refused with the shape wanted", params: { groupBy: ["site"], aggregates: { mean: "flow rate" } }, expect: "reject", mentions: /\{ fn, col \}/ },
      { id: "aggregate-named-like-a-group", desc: "an output column named site would replace the group column: refused", params: { groupBy: ["site"], aggregates: { site: { fn: "count" } } }, expect: "reject", mentions: /aggregate 'site' has the name of a groupBy column/ },
      { id: "no-such-column", desc: "an aggregate over a column the table doesn't have", params: { groupBy: ["site"], aggregates: { m: { fn: "mean", col: "flow" } } }, expect: "reject", mentions: /no column 'flow'/ },
      {
        id: "count-of-a-column-skips-empty-cells",
        desc: "count over q counts the cells that hold something (2 of 4), count with no column every row",
        input: { table: [{ g: 1, q: 10 }, { g: 1, q: null }, { g: 1, q: "" }, { g: 1, q: 30 }] },
        params: { groupBy: ["g"], aggregates: { filled: { fn: "count", col: "q" }, rows: { fn: "count" } } },
        expect: "ok",
        check: (o) => same(o.rows, [{ g: 1, filled: 2, rows: 4 }], "rows"),
      },
      {
        id: "numbers-held-as-text",
        desc: "the sum of '999', '1000' and '20.5' is 2019.5",
        input: { table: AS_TEXT.map((r) => ({ ...r, g: 1 })) },
        params: { groupBy: ["g"], aggregates: { total: { fn: "sum", col: "area" } } },
        expect: "ok",
        check: (o) => same(o.rows, [{ g: 1, total: 2019.5 }], "rows"),
      },
    ],
  },
  {
    id: "table.pivot",
    source: "containers/geo-transform/src/ops/table.mjs pivot (arquero)",
    consumes: "a table: rows of records, or a stored timeseries",
    produces: "one row per group, with a column for each value of `on`",
    params: [
      { name: "on", type: "string", required: true, example: "month", wrongValue: 5, misspelling: "column" },
      { name: "value", type: "string", required: true, example: "flow rate", wrongValue: 5, misspelling: "values" },
      { name: "fn", type: "string", default: "sum", allowed: ["sum", "mean", "min", "max", "median", "count", "stdev"], example: "mean", wrongValue: "avg", misspelling: "agg" },
      { name: "groupBy", type: "array", example: ["site"], wrongValue: "site", misspelling: "by" },
    ],
    baseline: {
      input: { table: ODD },
      params: { on: "month", value: "flow rate", groupBy: ["site"] },
      check: (o) => same((o.rows ?? []).find((r) => r.site === "A"), { site: "A", 1: 10, 2: 30 }, "site A's row") ?? same((o.rows ?? []).find((r) => r.site === "B")?.[1], 5, "site B, month 1"),
    },
    cases: [
      { id: "no-such-column", desc: "a value column the table doesn't have", params: { on: "month", value: "flow" }, expect: "reject", mentions: /no column 'flow'/ },
      {
        id: "several-rows-in-a-cell",
        desc: "without groupBy, site A's two months land in one cell and are summed (the default fn); the reply says so",
        params: { on: "site", value: "flow rate" },
        expect: "ok",
        check: (o) => same(o.rows, [{ A: 40, B: 5 }], "rows") ?? (/1 cell\(s\) combine several rows, by sum \(the default\)/.test(o.text) ? null : `the reply doesn't say cells were combined: ${o.text.slice(0, 200)}`),
      },
      {
        id: "numbers-held-as-text",
        desc: "values held as text ('999') are numbers, not empty cells",
        input: { table: AS_TEXT },
        params: { on: "site", value: "area" },
        expect: "ok",
        check: (o) => same(o.rows, [{ A: 999, B: 1000, C: 20.5 }], "rows"),
      },
    ],
  },
  {
    id: "table.select",
    source: "containers/geo-transform/src/ops/table.mjs select",
    consumes: "a table: rows of records, or a stored timeseries",
    produces: "every row, with only the columns named, in that order",
    params: [{ name: "columns", type: "array", required: true, example: ["q", "site"], wrongValue: "site", misspelling: "cols" }],
    baseline: { input: { table: RANKED }, params: { columns: ["q", "site"] }, check: (o) => same(o.rows![0], { q: 3, site: "A" }, "first row") },
    cases: [{ id: "no-such-column", desc: "a column the table doesn't have", params: { columns: ["flow"] }, expect: "reject", mentions: /no column 'flow'.*site, q/s }],
  },
  {
    id: "table.rename",
    source: "containers/geo-transform/src/ops/table.mjs rename",
    consumes: "a table: rows of records, or a stored timeseries",
    produces: "the same rows under new column names",
    params: [{ name: "map", type: "object", required: true, example: { q: "flow" }, wrongValue: "q", misspelling: "names" }],
    baseline: { input: { table: RANKED }, params: { map: { q: "flow" } }, check: (o) => same(o.rows![0], { site: "A", flow: 3 }, "first row") },
    cases: [
      { id: "name-already-taken", desc: "renaming q to site would replace the site column", params: { map: { q: "site" } }, expect: "reject", mentions: /two columns the name 'site'/ },
      { id: "no-such-column", desc: "a column the table doesn't have", params: { map: { flow: "q2" } }, expect: "reject", mentions: /no column 'flow'/ },
    ],
  },
  {
    id: "table.sort",
    source: "containers/geo-transform/src/ops/table.mjs sort",
    consumes: "a table: rows of records, or a stored timeseries",
    produces: "the same rows in order, rows with nothing in the column last",
    params: [
      { name: "by", type: "array", required: true, example: ["q"], wrongValue: "q", misspelling: "column" },
      { name: "desc", type: "boolean", default: false, example: true, wrongValue: "yes", misspelling: "descending" },
    ],
    baseline: { input: { table: RANKED }, params: { by: ["q"] }, check: (o) => same(column(o, "site").join(""), "BEDAC", "ascending (ties in their own order, the empty cell last)") },
    cases: [
      { id: "descending", desc: "largest first; the empty cell is still last", params: { by: ["q"], desc: true }, expect: "ok", check: (o) => same(column(o, "site").join(""), "ADBEC", "order") },
      { id: "second-column-breaks-ties", desc: "by q then site, descending", params: { by: ["q", "site"], desc: true }, expect: "ok", check: (o) => same(column(o, "site").join(""), "ADEBC", "order") },
      { id: "a-stored-timeseries", desc: "a discharge series ranked from its largest day", input: DISCHARGE, params: { by: ["discharge"], desc: true }, expect: "ok", check: (o) => same(column(o, "discharge"), [50, 30, 10, null], "discharge") ?? A_TABLE(o) },
      { id: "a-stored-timeseries-in-time-order", desc: "a series sorted by its times is the series", input: DISCHARGE, params: { by: ["time"] }, expect: "ok", check: (o) => STILL_A_SERIES(o) ?? same(column(o, "discharge"), [10, 30, null, 50], "discharge") },
      { id: "numbers-held-as-text", desc: "areas held as text sort by size: '20.5', '999', '1000'", input: { table: AS_TEXT }, params: { by: ["area"] }, expect: "ok", check: (o) => same(column(o, "site").join(""), "CAB", "order") },
      { id: "a-qualifier-among-numbers", desc: "ranked largest first, 'Ice' goes last, not first (where table.head took it as the largest flow)", input: { table: [{ site: "A", flow: "Ice" }, { site: "B", flow: 50 }, { site: "C", flow: 150 }] }, params: { by: ["flow"], desc: true }, expect: "ok", check: (o) => same(column(o, "site").join(""), "CBA", "order") },
    ],
  },
  {
    id: "table.dedupe",
    source: "containers/geo-transform/src/ops/table.mjs dedupe (arquero)",
    consumes: "a table: rows of records, or a stored timeseries",
    produces: "the rows that differ, the first of each kept",
    params: [{ name: "keys", type: "array", example: ["site"], wrongValue: "site", misspelling: "by" }],
    baseline: { input: { table: [{ site: "A", n: 1 }, { site: "A", n: 1 }, { site: "A", n: 2 }, { site: "B", n: 3 }] }, params: {}, check: (o) => same(column(o, "n"), [1, 2, 3], "n") },
    cases: [{ id: "by-key-columns", desc: "one row per site, the first of each", params: { keys: ["site"] }, expect: "ok", check: (o) => same(column(o, "n"), [1, 3], "n") }],
  },
  {
    id: "table.head",
    source: "containers/geo-transform/src/ops/table.mjs head",
    consumes: "a table: rows of records, or a stored timeseries",
    produces: "the first n rows",
    params: [{ name: "n", type: "integer", default: 10, units: "rows", example: 2, wrongValue: 2.5, misspelling: "rows" }],
    baseline: { input: { table: RANKED }, params: {}, check: (o) => same(column(o, "site").join(""), "ABCDE", "all five rows, being fewer than 10") },
    cases: [
      { id: "two-rows", desc: "n=2", params: { n: 2 }, expect: "ok", check: (o) => same(column(o, "site").join(""), "AB", "rows") },
      { id: "the-start-of-a-stored-timeseries", desc: "the first two days of a discharge series are a discharge series", input: DISCHARGE, params: { n: 2 }, expect: "ok", check: (o) => STILL_A_SERIES(o) ?? same(o.rows, [{ time: "2020-01-01", discharge: 10 }, { time: "2020-01-02", discharge: 30 }], "rows") ?? same(o.series?.end, "2020-01-02", "its end") },
      { id: "not-a-count", desc: "n=-2 is refused, not read as 'all but the last two'", params: { n: -2 }, expect: "reject", mentions: /n/ },
    ],
  },
  {
    id: "table.unpivot",
    source: "containers/geo-transform/src/ops/table.mjs unpivot (arquero fold)",
    consumes: "a table: rows of records, or a stored timeseries",
    produces: "one row per input row and folded column, with key and value columns",
    params: [{ name: "columns", type: "array", required: true, example: ["a", "b"], wrongValue: "a", misspelling: "cols" }],
    baseline: {
      input: { table: [{ date: "2020-01-01", a: 1, b: 2 }] },
      params: { columns: ["a", "b"] },
      check: (o) => same(o.rows, [{ date: "2020-01-01", key: "a", value: 1 }, { date: "2020-01-01", key: "b", value: 2 }], "rows"),
    },
    cases: [
      { id: "no-such-column", desc: "a column the table doesn't have", params: { columns: ["c"] }, expect: "reject", mentions: /no column 'c'/ },
      { id: "a-value-column-kept", desc: "a table with a value column it doesn't fold (a series read as a table) is refused: value would be replaced", input: { table: [{ date: "2020-01-01", a: 1, b: 2, value: 9 }] }, params: { columns: ["a", "b"] }, expect: "reject", mentions: /already has 'value', which would be replaced: table.rename it first/ },
    ],
  },
  {
    id: "table.join",
    source: "containers/geo-transform/src/ops/table.mjs join (arquero)",
    consumes: "a table: rows of records",
    produces: "the rows of both tables matched on the key",
    params: [
      { name: "on", type: "string", required: true, example: "site", misspelling: "key", note: "a key column, or [leftKeys, rightKeys]" },
      { name: "how", type: "string", default: "inner", allowed: ["inner", "left", "right", "full"], example: "left", wrongValue: "outer", misspelling: "type" },
    ],
    baseline: {
      input: { table: LEFT },
      inputB: { table: RIGHT },
      params: { on: "site" },
      check: (o) => are(["A"])(o) ?? (o.rows![0].v === 1 ? null : `the matched row has v = ${o.rows![0].v}, expected 1`),
    },
    cases: [
      { id: "left", desc: "every row of the first table", params: { on: "site", how: "left" }, expect: "ok", check: are(["A", "C"]) },
      { id: "right", desc: "every row of the second table", params: { on: "site", how: "right" }, expect: "ok", check: are(["A", "D"]) },
      { id: "full", desc: "every row of both", params: { on: "site", how: "full" }, expect: "ok", check: are(["A", "C", "D"]) },
      { id: "differently-named-keys", desc: "[leftKeys, rightKeys]", inputB: { table: [{ station: "A", v: 1 }] }, params: { on: [["site"], ["station"]] }, expect: "ok", check: are(["A"]) },
      { id: "no-such-key", desc: "a key the tables don't have is refused, naming the columns", params: { on: "station" }, expect: "reject", mentions: /no column.*'station'.*site/s },
      { id: "second-input-is-a-vector", desc: "handleB is a vector layer", inputB: { kind: "vector" }, expect: "reject", mentions: /handleB is a vector handle.*table\.join needs a table there/s },
      {
        id: "two-stored-timeseries",
        desc: "discharge joined with precipitation on time: the three days both have, a column for each",
        input: DISCHARGE,
        inputB: RAIN,
        params: { on: "time" },
        expect: "ok",
        check: (o) => same(o.rows, [{ time: "2020-01-02", discharge: 30, precipitation: 5 }, { time: "2020-01-03", discharge: null, precipitation: 0 }, { time: "2020-01-04", discharge: 50, precipitation: 12 }], "rows")
          ?? (/columns: time, discharge, precipitation/.test(o.text) ? null : `the reply doesn't name the joined columns: ${o.text.slice(0, 300)}`),
      },
      {
        id: "several-keys-both-tables-have",
        desc: "on: [\"site\", \"date\"], as pandas takes it, joins on both (it ran as left site against right date)",
        input: { table: [{ site: "1", date: "d1", q: 1 }, { site: "1", date: "d2", q: 2 }] },
        inputB: { table: [{ site: "1", date: "d1", p: 9 }] },
        params: { on: ["site", "date"] },
        expect: "ok",
        check: (o) => same(o.rows, [{ site: "1", date: "d1", q: 1, p: 9 }], "rows"),
      },
      {
        id: "keys-written-differently",
        desc: "a site number stored as 5454500 meets '05454500' (a USGS number as text), and the reply says the keys were matched by value",
        input: { table: [{ site: 5454500, name: "Iowa City" }] },
        inputB: { table: [{ site: "05454500", q: 10 }] },
        params: { on: "site" },
        expect: "ok",
        check: (o) => same(o.rows, [{ site: 5454500, name: "Iowa City", q: 10 }], "rows") ?? (/matched by value/.test(o.text) ? null : `the reply doesn't say: ${o.text.slice(0, 200)}`),
      },
      {
        id: "a-date-meets-its-midnight",
        desc: "a daily series' 2020-01-02 meets 2020-01-02T00:00Z in an hourly table, and not 01:00",
        input: DISCHARGE,
        inputB: { table: [{ time: "2020-01-02T00:00Z", stage: 1.2 }, { time: "2020-01-02T01:00Z", stage: 1.3 }] },
        params: { on: "time" },
        expect: "ok",
        check: (o) => same(o.rows, [{ time: "2020-01-02", discharge: 30, stage: 1.2 }], "rows"),
      },
      {
        id: "nothing-matches",
        desc: "keys with nothing in common give no rows and a reply showing what each side holds",
        inputB: { table: [{ site: "IA-1", v: 1 }] },
        params: { on: "site" },
        expect: "ok",
        check: (o) => (o.rows?.length ? "a row was matched" : /No key matched.*"A", "C".*"IA-1"/s.test(o.text) ? null : `the reply doesn't show the keys: ${o.text.slice(0, 240)}`),
      },
    ],
  },
  {
    id: "table.to-vector",
    source: "containers/geo-transform/src/ops/layers.mjs toVector",
    consumes: "a table: rows of records, in any layout a table is stored in",
    produces: "a vector layer: a point per row, a geometry per row, lines or polygons from vertex rows, or a rectangle per row",
    params: [
      { name: "x", type: "string", example: "longitude", misspelling: "lon_column", noOptionalCase: true, note: "with y; found by name when both are left out" },
      { name: "y", type: "string", example: "latitude", noOptionalCase: true },
      { name: "z", type: "string", example: "elevation", note: "a third coordinate" },
      { name: "geometry", type: "string", example: "wkt", noOptionalCase: true, note: "a column of WKT, WKB, GeoJSON or Esri JSON" },
      { name: "shape", type: "string", default: "point", allowed: ["point", "line", "polygon"], example: "line", wrongValue: "polyline", misspelling: "geomType" },
      { name: "groupBy", type: "string", example: "id", noOptionalCase: true, note: "with shape line or polygon" },
      { name: "orderBy", type: "string", example: "elevation", noOptionalCase: true, note: "with shape line or polygon" },
      { name: "bbox", type: "array", example: ["minx", "miny", "maxx", "maxy"], noOptionalCase: true },
      { name: "output-crs", type: "string", default: "EPSG:4326", example: "EPSG:4269", wrongValue: "not-a-crs", note: "GDAL's name (gdal vector make-point) for the CRS the coordinates are in; crs, the former one, still works" },
    ],
    baseline: {
      input: { table: STATIONS },
      params: {},
      check: (o) =>
        same((o.geojson?.features ?? []).map((f: any) => f.geometry.coordinates), [[-91.5052, 41.6092], [-91.7167, 41.8833], [-91.2, 41.95]], "points")
          ?? same(o.geojson.features[0].properties.name, "IOWA CITY", "first point's name")
          ?? (/3 feature\(s\) from 3 row\(s\): a point per row, in EPSG:4326\. x and y are columns 'longitude' and 'latitude'/.test(o.text) ? null : `reply: ${o.text.slice(0, 300)}`),
    },
    cases: [
      {
        id: "noaa-observations-joined-to-their-stations",
        desc: "NOAA's daily summaries and its stations, two vendor bodies, joined on the station id and made points: the T11 chain's first two steps",
        input: { op: "table.join", params: { on: [["station"], ["id"]] }, input: NOAA_DATA, inputB: NOAA_STATIONS },
        params: {},
        expect: "ok",
        check: (o) => same((o.geojson?.features ?? []).map((f: any) => [f.properties.station, f.properties.value, ...f.geometry.coordinates]), [["GHCND:USC00134101", 124, -91.5052, 41.6092], ["GHCND:USW00014990", 30, -91.7167, 41.8833]], "joined points"),
      },
      {
        id: "utm-columns-with-crs",
        desc: "eastings and northings with crs EPSG:26915: the layer names its CRS",
        input: { table: [{ site: "A", e: 620000, n: 4615000 }, { site: "B", e: 620300, n: 4614700 }] },
        params: { x: "e", y: "n", "output-crs": "EPSG:26915" },
        expect: "ok",
        check: (o) => same(o.geojson?.crs?.properties?.name, "urn:ogc:def:crs:EPSG::26915", "crs member"),
      },
      {
        id: "utm-columns-without-crs",
        desc: "eastings and northings without crs are refused, saying to give it, not made points thousands of degrees away",
        input: { table: [{ site: "A", e: 620000, n: 4615000 }] },
        params: { x: "e", y: "n" },
        expect: "reject",
        mentions: /not longitude and latitude.*Give output-crs/s,
      },
      {
        id: "wkt-column",
        desc: "a column of WKT lines: any geometry type, the column left out of the properties",
        input: { table: [{ reach: 1, wkt: "LINESTRING(-91.5 41.6, -91.4 41.7)" }] },
        params: { geometry: "wkt" },
        expect: "ok",
        check: (o) => same(o.geojson?.features?.[0]?.geometry, { type: "LineString", coordinates: [[-91.5, 41.6], [-91.4, 41.7]] }, "line") ?? same(o.geojson.features[0].properties, { reach: 1 }, "properties"),
      },
      {
        id: "vertex-rows-to-lines",
        desc: "a survey's vertex rows, out of order: a line per id in orderBy's order",
        input: { table: [{ id: "A", d: 2, lon: -91.50, lat: 41.6 }, { id: "A", d: 0, lon: -91.52, lat: 41.6 }, { id: "A", d: 1, lon: -91.51, lat: 41.6 }] },
        params: { shape: "line", groupBy: "id", orderBy: "d" },
        expect: "ok",
        check: (o) => same(o.geojson?.features?.[0]?.geometry?.coordinates, [[-91.52, 41.6], [-91.51, 41.6], [-91.5, 41.6]], "vertices"),
      },
      {
        id: "extent-columns",
        desc: "an extent per row: a rectangle",
        input: { table: [{ huc: "07080209", minx: -92, miny: 41, maxx: -91, maxy: 42 }] },
        params: { bbox: ["minx", "miny", "maxx", "maxy"] },
        expect: "ok",
        check: (o) => same(o.geojson?.features?.[0]?.geometry?.coordinates?.[0], [[-92, 41], [-91, 41], [-91, 42], [-92, 42], [-92, 41]], "ring"),
      },
      {
        id: "no-coordinate-columns",
        desc: "a table with no coordinates is refused, naming its columns",
        input: { table: FLOWS },
        params: {},
        expect: "reject",
        mentions: /no coordinate columns found.*Columns: site, q/s,
      },
    ],
  },
];
