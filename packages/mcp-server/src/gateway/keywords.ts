// Keywords and groups of the listed analysis functions, for list_analysis_functions.
//
// A function's keywords are the words a hydrologist would search it by: the method's names,
// abbreviations, and the task or result it serves. They are matched as whole phrases (search.ts),
// so "et" no longer matches inside "return period". A single word matches on its own, so one is
// a keyword only when it names the method or its result ("kolmogorov", "hyetograph"), never an
// everyday word ("discharge", "partial"). A keyword is not offered unless the function does it
// by its own description (no "dry spells" for a function that counts runs above a threshold).
// They are not listed for callers; a result names the ones it matched. Written from each
// method's own vocabulary; a held-out query set is never used to add them.
//
// The group places a function in the unfiltered list, which shows every function by group.
//
// A function added as a file in hydromcp/functions/ carries its own group and keywords, which
// are added at the end of KEYWORDS (below).

import { ADDED_FUNCTIONS } from "../hydromcp/added.ts";

export interface Keyed {
  group: string;
  keywords: string[];
}

const G = {
  clean: "Gaps, outliers and cleaning",
  describe: "Descriptive statistics",
  series: "Trends and time series",
  tests: "Statistical tests",
  regression: "Regression",
  networks: "Neural networks",
  scores: "Model performance",
  frequency: "Distributions and frequency analysis",
  random: "Random simulation",
  rain: "Rainfall",
  events: "Rainfall events and runoff response",
  et: "Evapotranspiration",
  infiltration: "Infiltration",
  runoff: "Runoff, unit hydrographs and routing",
  models: "Land surface and streamflow models",
  groundwater: "Groundwater",
};

/** The order groups are listed in. */
export const GROUP_ORDER: string[] = Object.values(G);

const S = (name: string): string => `hydrolang:analyze.stats.${name}`;
const H = (name: string): string => `hydrolang:analyze.hydro.${name}`;

export const KEYWORDS: Record<string, Keyed> = {
  // ---- gaps, outliers, cleaning ----
  [S("datagaps")]: { group: G.clean, keywords: ["count missing values", "missing values", "number of gaps", "data completeness", "percent missing"] },
  [S("gapremoval")]: { group: G.clean, keywords: ["fill missing values", "fill gaps", "gap filling", "infill", "interpolate gaps", "linear interpolation", "forward fill", "missing data"] },
  [S("timegaps")]: { group: G.clean, keywords: ["find gaps", "gaps in time", "missing time steps", "irregular time steps", "time gaps", "missing timestamps", "gaps in timestamps", "timestamp gaps"] },
  [S("gapfiller")]: { group: G.clean, keywords: ["regular time step", "make regular", "regularize", "insert missing time steps", "resample to regular", "regular series", "fill missing time steps", "gaps in time steps"] },
  [S("interoutliers")]: { group: G.clean, keywords: ["outlier", "outliers", "outlier detection", "interquartile fences", "iqr fences", "anomalous values", "spikes"] },
  [S("outremove")]: { group: G.clean, keywords: ["physical bounds", "impossible values", "negative flows", "negative values", "range check", "valid range", "quality control", "bounds"] },

  // ---- descriptive statistics ----
  [S("sum")]: { group: G.describe, keywords: ["sum", "total", "accumulated total", "sum of values"] },
  [S("mean")]: { group: G.describe, keywords: ["mean", "average", "arithmetic mean"] },
  [S("median")]: { group: G.describe, keywords: ["median", "middle value", "central value"] },
  [S("stddev")]: { group: G.describe, keywords: ["standard deviation", "std", "sd", "stdev"] },
  [S("variance")]: { group: G.describe, keywords: ["variance", "var", "sample variance"] },
  [S("min")]: { group: G.describe, keywords: ["min", "minimum", "smallest value", "lowest value"] },
  [S("max")]: { group: G.describe, keywords: ["max", "maximum", "largest value", "highest value", "peak value"] },
  [S("frequency")]: { group: G.describe, keywords: ["count distinct values", "value counts", "tally", "distinct values", "frequency table", "occurrences of each value"] },
  [S("standardize")]: { group: G.describe, keywords: ["z score", "zscore", "standardize", "standardise", "standardized anomaly", "anomalies", "normalize"] },
  [S("quantile")]: { group: G.describe, keywords: ["quantile", "percentile", "percentiles", "quartile", "interquartile range", "flow duration curve", "exceedance percentile", "q95", "q10", "q50", "q1", "q5", "q25", "q75", "q90", "q99", "fdc"] },
  [S("kurtosis")]: { group: G.describe, keywords: ["kurtosis", "excess kurtosis", "peakedness"] },
  [S("basicstats")]: { group: G.describe, keywords: ["summary statistics", "descriptive statistics", "statistical summary", "summarize", "summary", "skewness", "skew", "coefficient of variation", "basic statistics"] },
  [S("correlation")]: { group: G.describe, keywords: ["correlation", "pearson", "correlation coefficient", "pearson r", "correlate"] },

  // ---- trends and time series ----
  [S("MK")]: { group: G.series, keywords: ["mann kendall", "trend", "trend test", "monotonic trend", "sen slope", "theil sen", "trend significance", "increasing", "decreasing", "mk", "kendall", "sen"] },
  [S("simpleMovingAverage")]: { group: G.series, keywords: ["moving average", "rolling mean", "running mean", "rolling average", "smoothing", "smooth", "7 day mean", "7 day average", "7q10", "moving window"] },
  [S("exponentialMovingAverage")]: { group: G.series, keywords: ["exponential moving average", "exponential smoothing", "ewma", "exponentially weighted"] },
  [S("seasonalDecompose")]: { group: G.series, keywords: ["seasonal decomposition", "decompose", "deseasonalize", "seasonality", "seasonal component", "trend and seasonal", "detrend", "classical decomposition"] },
  [S("differencing")]: { group: G.series, keywords: ["difference", "differencing", "first difference", "seasonal difference", "detrend", "stationary"] },
  [S("autoCorrelation")]: { group: G.series, keywords: ["autocorrelation", "acf", "correlogram", "serial correlation", "lag 1 correlation", "persistence"] },
  [S("partialAutoCorrelation")]: { group: G.series, keywords: ["partial autocorrelation", "pacf", "durbin levinson", "durbin", "levinson"] },
  ["hydromcp:series.resample"]: {
    group: G.series,
    keywords: ["resample", "aggregate", "hourly to daily", "daily to monthly", "daily totals", "daily mean", "monthly totals", "monthly mean", "annual totals", "yearly totals", "daily sum", "downsample", "coarser time step", "change time step", "temporal aggregation", "sum per day", "mean per day", "daily maximum", "daily minimum"],
  },
  ["hydromcp:series.join"]: {
    group: G.series,
    keywords: ["join series", "concatenate", "append", "combine series", "merge series", "stitch", "join years", "one record", "combine records", "end to end", "splice"],
  },
  [S("fastFourier")]: { group: G.series, keywords: ["fft", "fourier", "fourier transform", "spectral analysis", "spectrum", "periodogram", "power spectrum", "frequency domain", "dominant period"] },

  // ---- tests ----
  [S("tTest")]: { group: G.tests, keywords: ["t test", "ttest", "student t", "paired t test", "two sample t test", "one sample t test", "difference in means", "compare means", "student"] },
  [S("fTest")]: { group: G.tests, keywords: ["f test", "equal variances", "variance ratio", "compare variances", "homogeneity of variance"] },
  [S("anova")]: { group: G.tests, keywords: ["anova", "analysis of variance", "one way anova", "compare several means", "group means"] },
  [S("mannWhitney")]: { group: G.tests, keywords: ["mann whitney", "rank sum", "wilcoxon rank sum", "u test", "nonparametric test", "non parametric test", "compare two samples", "whitney", "wilcoxon"] },
  [S("wilcoxonSignedRank")]: { group: G.tests, keywords: ["wilcoxon signed rank", "signed rank", "paired nonparametric", "paired samples", "wilcoxon"] },
  [S("andersonDarling")]: { group: G.tests, keywords: ["anderson darling", "normality test", "test for normality", "normally distributed", "normality", "gaussian test", "anderson"] },
  [S("KS_computePValue")]: { group: G.tests, keywords: ["kolmogorov smirnov", "ks test", "two sample ks", "compare distributions", "same distribution", "kolmogorov", "smirnov"] },
  [S("whitesTest")]: { group: G.tests, keywords: ["white test", "heteroscedasticity", "heteroskedasticity", "residual variance test", "heteroscedastic", "heteroskedastic"] },
  [S("breuschPaganTest")]: { group: G.tests, keywords: ["breusch pagan", "koenker", "heteroscedasticity", "heteroskedasticity", "heteroscedastic", "heteroskedastic", "breusch", "pagan"] },
  [S("goldfeldQuandtTest")]: { group: G.tests, keywords: ["goldfeld quandt", "heteroscedasticity", "heteroskedasticity", "increasing variance", "heteroscedastic", "heteroskedastic", "goldfeld", "quandt"] },

  // ---- regression ----
  [S("regression")]: { group: G.regression, keywords: ["regression", "linear regression", "least squares", "ols", "linear fit", "multiple regression", "fit a line", "slope and intercept", "log log regression", "r squared"] },
  [S("multiregression")]: { group: G.regression, keywords: ["several targets", "multiple targets", "multivariate regression", "regressions on the same predictors"] },

  // ---- neural networks ----
  ["hydromcp:nn.train"]: {
    group: G.networks,
    keywords: ["neural network", "lstm", "long short term memory", "train a model", "train a neural network", "train a network", "machine learning", "deep learning", "recurrent neural network", "rnn", "pytorch", "data driven model", "machine learning model", "train a rainfall runoff model", "rainfall runoff lstm", "streamflow prediction", "predict streamflow"],
  },
  ["hydromcp:nn.predict"]: {
    group: G.networks,
    keywords: ["neural network", "lstm", "trained model", "run a trained model", "predict with a model", "model inference", "inference", "machine learning", "deep learning", "pytorch"],
  },

  // ---- model performance ----
  [S("efficiencies")]: { group: G.scores, keywords: ["nash sutcliffe", "nse", "model performance", "goodness of fit", "rmse", "mae", "mape", "bias", "willmott", "index of agreement", "simulated vs observed", "observed vs simulated", "model evaluation", "model fit", "efficiency", "mean squared error", "root mean squared error", "mean absolute error", "error statistics", "modeled vs observed", "nash", "sutcliffe"] },

  // ---- distributions and frequency ----
  ["hydromcp:frequency.analysis"]: {
    group: G.frequency,
    keywords: [
      "flood frequency", "frequency analysis", "return period", "recurrence interval", "100 year flood", "design flood", "flood quantile", "annual exceedance probability", "log pearson", "lp3", "bulletin 17b", "gumbel", "ev1", "gev", "generalized extreme value", "extreme value", "low flow frequency", "7q10", "low flow", "annual maxima", "annual peaks", "peak flow frequency", "confidence limits", "fit a distribution", "method of moments", "l moments", "aep", "year flood", "design discharge", "fit distribution", "distribution fitting", "fit distribution to annual maxima", "q7 10",
    ],
  },
  ["hydromcp:series.annualExtrema"]: {
    group: G.frequency,
    keywords: ["annual maximum", "annual maxima", "annual minimum", "annual minima", "annual maximum series", "annual peaks", "yearly maximum", "water year", "block maxima", "7q10", "yearly peaks", "annual peak flows", "maximum each year", "minimum each year", "annual minimum flow", "minimum flow each year", "maximum flow each year"],
  },
  ["hydromcp:distribution.evaluate"]: {
    group: G.frequency,
    keywords: [
      "probability density", "pdf", "cdf", "cumulative distribution", "cumulative probability", "quantile function", "inverse cdf", "exceedance probability",
      "probability distribution", "normal distribution", "lognormal", "gamma distribution", "weibull", "exponential distribution", "beta distribution",
      "gumbel distribution", "gev distribution", "pearson iii", "poisson distribution", "binomial distribution", "geometric distribution", "bernoulli", "uniform distribution",
    ],
  },
  ["hydromcp:distribution.sample"]: {
    group: G.frequency,
    keywords: ["random numbers", "random sample", "random draws", "generate random", "monte carlo", "sample from a distribution", "simulate values", "stochastic sample"],
  },

  // ---- random simulation ----
  [S("bootstrap")]: { group: G.random, keywords: ["bootstrap", "resampling", "resample with replacement", "bootstrap confidence interval", "standard error"] },
  [S("poissonProcess")]: { group: G.random, keywords: ["poisson process", "event arrivals", "arrival times", "random events", "storm arrivals", "event times"] },
  [S("runMarkovChainMonteCarlo")]: { group: G.random, keywords: ["markov chain", "transition matrix", "wet dry days", "state sequence", "markov"] },
  [S("multinomialDistribution")]: { group: G.random, keywords: ["multinomial", "categorical draws", "counts per category"] },
  [H("stochasticRainfallGeneration")]: { group: G.random, keywords: ["synthetic rainfall", "stochastic rainfall", "rainfall generator", "weather generator", "generate rainfall"] },

  // ---- rainfall ----
  [H("arithmetic")]: { group: G.rain, keywords: ["areal rainfall", "areal precipitation", "mean areal precipitation", "basin average rainfall", "basin average precipitation", "average of gauges", "arithmetic mean method", "catchment rainfall", "rain gauges", "catchment average rainfall", "gauge average"] },
  [H("thiessen")]: { group: G.rain, keywords: ["thiessen", "thiessen polygons", "voronoi", "area weighted rainfall", "areal rainfall", "areal precipitation", "mean areal precipitation", "basin average rainfall", "basin average precipitation", "catchment rainfall", "rain gauges", "catchment average rainfall", "gauge weighting"] },
  [H("spiCompute")]: { group: G.rain, keywords: ["spi", "standardized precipitation index", "standardised precipitation index", "drought index", "drought", "meteorological drought"] },
  [H("rainfallIntensityDurationFrequency")]: { group: G.rain, keywords: ["idf", "idf curve", "intensity duration frequency", "design rainfall intensity", "rainfall intensity", "design storm intensity"] },
  [H("hyetogen")]: { group: G.rain, keywords: ["hyetograph", "design storm", "rainfall intensity per time step", "storm pattern", "synthetic storm"] },
  [H("rainaggr")]: { group: G.rain, keywords: ["aggregate rainfall", "aggregate", "disaggregate", "disaggregation", "hourly to daily", "daily to hourly", "daily totals", "resample rainfall", "accumulate rainfall", "sum into longer steps"] },
  [H("rainfallErosivityIndex")]: { group: G.rain, keywords: ["erosivity", "rainfall erosivity", "ei30", "r factor", "usle", "rusle", "kinetic energy of rainfall", "storm energy"] },
  [H("rainfallThresholdAnalysis")]: { group: G.rain, keywords: ["wet spells", "spell length", "spells above a threshold", "consecutive wet days", "threshold exceedance runs"] },
  [H("rainfallInterceptionModel")]: { group: G.rain, keywords: ["interception", "canopy interception", "gash", "rutter", "merriam", "aston", "liu interception", "throughfall", "stemflow", "interception loss"] },

  // ---- rainfall events and response ----
  [H("detectPrecipEvents")]: { group: G.events, keywords: ["rainfall events", "storm events", "event separation", "separate storms", "precipitation events", "storm detection", "inter event time", "rainstorms", "individual storms", "identify storms"] },
  [H("analyzeEvent")]: { group: G.events, keywords: ["runoff ratio", "runoff coefficient", "event response", "lag time", "time to peak", "recession", "streamflow response", "rainfall runoff response", "storm runoff", "event runoff"] },
  [H("analyzeCollectionofEvents")]: { group: G.events, keywords: ["event response window", "runoff ratio", "streamflow response", "recession length"] },

  // ---- evapotranspiration ----
  [H("ETPenmanMontheith")]: { group: G.et, keywords: ["penman monteith", "penman", "fao 56", "fao56", "reference evapotranspiration", "et0", "eto", "evapotranspiration", "reference et", "crop reference", "et", "pet", "monteith"] },
  [H("ETHargreaves")]: { group: G.et, keywords: ["hargreaves", "hargreaves samani", "et0", "eto", "reference evapotranspiration", "evapotranspiration", "et", "temperature based et", "pet", "potential evaporation", "evaporation from temperature", "evapotranspiration from temperature"] },
  [H("ETThornthwaite")]: { group: G.et, keywords: ["thornthwaite", "potential evapotranspiration", "pet", "monthly pet", "evapotranspiration", "et", "temperature based et", "potential evaporation", "evaporation from temperature", "evapotranspiration from temperature"] },
  [H("ETBlaneyCriddle")]: { group: G.et, keywords: ["blaney criddle", "evapotranspiration", "et", "monthly et", "consumptive use", "blaney", "criddle"] },
  [H("ETPriestelyTaylor")]: { group: G.et, keywords: ["priestley taylor", "priestly taylor", "evapotranspiration", "et", "potential evapotranspiration", "pet", "radiation based et", "evaporation", "priestley", "potential evaporation"] },

  // ---- infiltration ----
  [H("InfGreenAmpt")]: { group: G.infiltration, keywords: ["green ampt", "infiltration", "infiltration rate", "wetting front", "ponding", "ampt"] },
  [H("InfHorton")]: { group: G.infiltration, keywords: ["horton", "horton infiltration", "infiltration", "infiltration capacity", "infiltration rate", "infiltration decay"] },
  [H("InfPhilip")]: { group: G.infiltration, keywords: ["philip", "philip infiltration", "sorptivity", "infiltration", "infiltration rate"] },
  [H("InfSmithParlange")]: { group: G.infiltration, keywords: ["smith parlange", "infiltration", "infiltration rate", "parlange"] },
  [H("InfKostiakov")]: { group: G.infiltration, keywords: ["kostiakov", "infiltration", "empirical infiltration", "infiltration rate"] },

  // ---- runoff, unit hydrographs, routing ----
  [H("syntheticalc")]: { group: G.runoff, keywords: ["time of concentration", "tc", "lag time", "basin lag", "kirpich", "kerby", "nrcs lag", "scs lag", "time to peak", "travel time"] },
  [H("dimunithydro")]: { group: G.runoff, keywords: ["dimensionless unit hydrograph", "scs unit hydrograph", "nrcs unit hydrograph", "gamma unit hydrograph", "peak rate factor", "unit hydrograph shape"] },
  [H("unithydrocons")]: { group: G.runoff, keywords: ["unit hydrograph", "synthetic unit hydrograph", "derive unit hydrograph", "scs unit hydrograph", "nrcs unit hydrograph", "observed unit hydrograph", "uh"] },
  [H("floodhydro")]: { group: G.runoff, keywords: ["flood hydrograph", "convolution", "convolve", "excess rainfall", "effective rainfall", "curve number", "scs curve number", "cn method", "direct runoff hydrograph", "storm hydrograph"] },
  [H("timeAreaMethod")]: { group: G.runoff, keywords: ["time area", "time area method", "time area histogram", "isochrones"] },
  ["hydromcp:model.noahmp"]: {
    group: G.models,
    keywords: ["simulate soil moisture", "simulate evapotranspiration", "soil moisture and evapotranspiration", "snowpack simulation", "snow simulation", "land surface", "noah mp", "noahmp", "noah", "land surface model", "land model", "hrldas", "snowpack model", "snow model", "energy balance model", "soil moisture model", "physically based model", "column model", "evapotranspiration model", "runoff from forcing", "meteorological forcing"],
  },
  [H("bucketmodel")]: { group: G.models, keywords: ["rainfall runoff model", "bucket model", "conceptual model", "water balance model", "soil moisture bucket", "runoff model", "hydrologic model"] },
  ["hydromcp:model.noaaLstm"]: {
    group: G.models,
    keywords: ["pretrained", "pretrained model", "pre trained", "noaa lstm", "nextgen lstm", "pretrained lstm", "trained lstm", "lstm", "streamflow model", "streamflow from precipitation and temperature", "rainfall runoff model", "ungauged basin", "camels", "neuralhydrology", "nextgen"],
  },
  [H("muskingumCunge")]: { group: G.runoff, keywords: ["muskingum", "muskingum cunge", "flood routing", "channel routing", "routing", "reach routing", "storage routing", "cunge"] },
  [H("lagAndRoute")]: { group: G.runoff, keywords: ["lag and route", "lag route", "routing", "flood routing", "translation and attenuation"] },
  [H("kinematicWaveRouting")]: { group: G.runoff, keywords: ["kinematic wave", "wave celerity", "channel routing", "routing", "translation"] },
  [H("stageDischarge")]: { group: G.runoff, keywords: ["rating curve", "stage discharge", "stage to discharge", "rating", "gauging", "power law rating"] },

  // ---- groundwater ----
  [H("darcysLaw")]: { group: G.groundwater, keywords: ["darcy", "darcy law", "groundwater flow", "hydraulic gradient", "hydraulic conductivity", "aquifer flow", "seepage"] },
  [H("staticGround1d")]: { group: G.groundwater, keywords: ["groundwater head", "steady groundwater", "hydraulic head", "aquifer head", "recharge", "steady state aquifer"] },
  [H("dynamicGround1D")]: { group: G.groundwater, keywords: ["transient groundwater", "groundwater head", "hydraulic head", "aquifer diffusion", "unsteady groundwater", "head over time", "aquifer head", "transient head", "transient aquifer"] },
};

// The functions added as files in hydromcp/functions/, with the group and keywords in each file.
for (const fn of ADDED_FUNCTIONS) {
  const id = `hydromcp:${fn.name}`;
  if (KEYWORDS[id]) throw new Error(`${id} has keywords both here and in its own file in hydromcp/functions/.`);
  if (fn.group || fn.keywords) KEYWORDS[id] = { group: fn.group ?? "", keywords: fn.keywords ?? [] };
}
