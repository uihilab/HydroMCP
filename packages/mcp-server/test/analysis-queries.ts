// The analysis-search query set: searches an agent would make for an analysis
// function, each with the functions that belong in list_analysis_functions' top 5 (`must`),
// the ones that must not show there (`mustNot`), or `none` when nothing should come back.
//
// This is the tuning set: written by the same hand that writes the keywords and the matcher,
// so its score is a training score. analysis-queries-heldout.ts is the set nobody tuned on.
// Ids are written without "hydrolang:analyze."; the hydromcp ones in full.

export interface AnalysisQuery {
  query: string;
  must: string[];
  mustNot?: string[];
  /** Nothing listed does it: the result must be empty. */
  none?: boolean;
  /** What the query probes. */
  why?: string;
}

const ET = ["hydro.ETPenmanMontheith", "hydro.ETHargreaves", "hydro.ETThornthwaite", "hydro.ETBlaneyCriddle", "hydro.ETPriestelyTaylor"];

export const QUERIES: AnalysisQuery[] = [
  // --- Descriptive statistics ---
  { query: "mean", must: ["stats.mean"] },
  { query: "average of a series", must: ["stats.mean"] },
  { query: "median", must: ["stats.median"] },
  { query: "standard deviation", must: ["stats.stddev"] },
  { query: "variance", must: ["stats.variance"] },
  { query: "minimum value", must: ["stats.min"] },
  { query: "maximum", must: ["stats.max"] },
  { query: "sum of values", must: ["stats.sum"] },
  { query: "total rainfall over the period", must: ["stats.sum"] },
  { query: "summary statistics", must: ["stats.basicstats"] },
  { query: "descriptive statistics", must: ["stats.basicstats"] },
  { query: "skewness", must: ["stats.basicstats"] },
  { query: "kurtosis", must: ["stats.kurtosis"] },
  { query: "percentile", must: ["stats.quantile"] },
  { query: "flow duration curve", must: ["stats.quantile"], why: "the phrase was only in a field description" },
  { query: "z-score", must: ["stats.standardize"] },
  { query: "standardize a series", must: ["stats.standardize"] },
  { query: "count distinct values", must: ["stats.frequency"], mustNot: ["hydromcp:frequency.analysis"] },
  { query: "histogram", must: [], none: true, why: "relabelled 2026-10-06: stats.frequency counts distinct values and does not bin them" },

  // --- Gaps, cleaning, outliers ---
  { query: "fill missing values", must: ["stats.gapremoval"] },
  { query: "interpolate gaps", must: ["stats.gapremoval"] },
  { query: "count missing values", must: ["stats.datagaps"] },
  { query: "find gaps in a time series", must: ["stats.timegaps"] },
  { query: "irregular time steps", must: ["stats.timegaps"] },
  { query: "make a series regular", must: ["stats.gapfiller"] },
  { query: "outliers", must: ["stats.interoutliers"] },
  { query: "outlier detection", must: ["stats.interoutliers"] },
  { query: "remove negative flows", must: ["stats.outremove"] },
  { query: "physically impossible values", must: ["stats.outremove"] },

  // --- Scores and correlation ---
  { query: "Nash-Sutcliffe efficiency", must: ["stats.efficiencies"] },
  { query: "NSE", must: ["stats.efficiencies"] },
  { query: "model performance", must: ["stats.efficiencies"] },
  { query: "goodness of fit", must: ["stats.efficiencies"] },
  { query: "RMSE", must: ["stats.efficiencies"] },
  { query: "compare simulated and observed flow", must: ["stats.efficiencies"] },
  { query: "correlation", must: ["stats.correlation"] },
  { query: "pearson correlation coefficient", must: ["stats.correlation"] },

  // --- Trend and time series ---
  { query: "trend test", must: ["stats.MK"] },
  { query: "Mann-Kendall", must: ["stats.MK"] },
  { query: "mann kendal", must: ["stats.MK"], why: "misspelled" },
  { query: "Sen's slope", must: ["stats.MK"] },
  { query: "monotonic trend", must: ["stats.MK"] },
  { query: "moving average", must: ["stats.simpleMovingAverage"] },
  { query: "rolling mean", must: ["stats.simpleMovingAverage"] },
  { query: "exponential smoothing", must: ["stats.exponentialMovingAverage"] },
  { query: "seasonal decomposition", must: ["stats.seasonalDecompose"] },
  { query: "deseasonalize", must: ["stats.seasonalDecompose"] },
  { query: "autocorrelation", must: ["stats.autoCorrelation"] },
  { query: "correlogram", must: ["stats.autoCorrelation"] },
  { query: "partial autocorrelation", must: ["stats.partialAutoCorrelation"] },
  { query: "PACF", must: ["stats.partialAutoCorrelation"] },
  { query: "difference a series", must: ["stats.differencing"] },
  { query: "FFT", must: ["stats.fastFourier"] },
  { query: "spectral analysis", must: ["stats.fastFourier"] },
  { query: "periodogram", must: ["stats.fastFourier"] },
  { query: "detrend", must: ["stats.differencing", "stats.seasonalDecompose"], mustNot: ET, why: "'et' inside 'detrend' pulled in evapotranspiration" },

  // --- Tests ---
  { query: "t test", must: ["stats.tTest"] },
  { query: "paired t-test", must: ["stats.tTest"] },
  { query: "F test for equal variances", must: ["stats.fTest"] },
  { query: "ANOVA", must: ["stats.anova"] },
  { query: "Mann-Whitney U", must: ["stats.mannWhitney"] },
  { query: "rank sum test", must: ["stats.mannWhitney"] },
  { query: "Wilcoxon signed rank", must: ["stats.wilcoxonSignedRank"] },
  { query: "normality test", must: ["stats.andersonDarling"] },
  { query: "Anderson-Darling", must: ["stats.andersonDarling"] },
  { query: "Kolmogorov-Smirnov", must: ["stats.KS_computePValue"] },
  { query: "nonparametric test", must: ["stats.mannWhitney"], mustNot: ET, why: "'et' inside 'nonparametric'" },
  { query: "heteroscedasticity", must: ["stats.whitesTest", "stats.breuschPaganTest", "stats.goldfeldQuandtTest"], mustNot: ET, why: "'et' inside 'heteroscedasticity'" },
  { query: "Breusch-Pagan", must: ["stats.breuschPaganTest"] },
  { query: "White's test", must: ["stats.whitesTest"] },
  { query: "Goldfeld-Quandt", must: ["stats.goldfeldQuandtTest"] },

  // --- Regression ---
  { query: "linear regression", must: ["stats.regression"] },
  { query: "least squares fit", must: ["stats.regression"] },
  { query: "multiple linear regression", must: ["stats.regression"] },
  { query: "regress several targets on the same predictors", must: ["stats.multiregression"] },

  // --- Random simulation ---
  { query: "bootstrap confidence interval", must: ["stats.bootstrap"] },
  { query: "resampling", must: ["hydromcp:series.resample", "stats.bootstrap"] },
  { query: "Markov chain", must: ["stats.runMarkovChainMonteCarlo"] },
  { query: "Poisson process", must: ["stats.poissonProcess"] },
  { query: "random event arrival times", must: ["stats.poissonProcess"] },
  { query: "multinomial", must: ["stats.multinomialDistribution"] },
  { query: "random numbers from a distribution", must: ["hydromcp:distribution.sample"] },
  { query: "Monte Carlo sampling", must: ["hydromcp:distribution.sample"] },
  { query: "synthetic rainfall", must: ["hydro.stochasticRainfallGeneration"] },

  // --- Frequency and distributions ---
  { query: "flood frequency analysis", must: ["hydromcp:frequency.analysis"], mustNot: ["stats.frequency"] },
  { query: "100-year flood", must: ["hydromcp:frequency.analysis"] },
  { query: "return period", must: ["hydromcp:frequency.analysis"], mustNot: ET, why: "'et' inside 'return period'" },
  { query: "design flood", must: ["hydromcp:frequency.analysis"] },
  { query: "log-Pearson type III", must: ["hydromcp:frequency.analysis"] },
  { query: "Bulletin 17B", must: ["hydromcp:frequency.analysis"] },
  { query: "Gumbel", must: ["hydromcp:frequency.analysis"] },
  { query: "GEV", must: ["hydromcp:frequency.analysis"] },
  { query: "7Q10", must: ["hydromcp:frequency.analysis", "hydromcp:series.annualExtrema"] },
  { query: "low flow frequency", must: ["hydromcp:frequency.analysis"] },
  { query: "annual maximum series", must: ["hydromcp:series.annualExtrema"] },
  { query: "annual peaks from daily flows", must: ["hydromcp:series.annualExtrema"] },
  { query: "water year", must: ["hydromcp:series.annualExtrema"] },
  { query: "cumulative distribution function", must: ["hydromcp:distribution.evaluate"] },
  { query: "normal distribution quantile", must: ["hydromcp:distribution.evaluate"] },
  { query: "weibull", must: ["hydromcp:distribution.evaluate"], why: "distribution names were only in field text" },
  { query: "lognormal", must: ["hydromcp:distribution.evaluate"] },
  { query: "probability density", must: ["hydromcp:distribution.evaluate"] },
  { query: "exceedance probability", must: ["hydromcp:distribution.evaluate"] },

  // --- Rainfall ---
  { query: "areal rainfall", must: ["hydro.arithmetic", "hydro.thiessen"] },
  { query: "Thiessen polygons", must: ["hydro.thiessen"] },
  { query: "basin average precipitation", must: ["hydro.thiessen", "hydro.arithmetic"] },
  { query: "mean areal precipitation", must: ["hydro.arithmetic", "hydro.thiessen"] },
  { query: "SPI", must: ["hydro.spiCompute"], mustNot: ET, why: "'spi' inside 'evapotranspiration'" },
  { query: "drought index", must: ["hydro.spiCompute"] },
  { query: "standardized precipitation index", must: ["hydro.spiCompute"] },
  { query: "IDF curve", must: ["hydro.rainfallIntensityDurationFrequency"] },
  { query: "intensity duration frequency", must: ["hydro.rainfallIntensityDurationFrequency"] },
  { query: "hyetograph", must: ["hydro.hyetogen"], mustNot: ["hydro.arithmetic"], why: "'et' inside 'hyetograph' reached 'arithmetic'" },
  { query: "design storm", must: ["hydro.hyetogen"] },
  { query: "aggregate hourly rainfall to daily", must: ["hydromcp:series.resample", "hydro.rainaggr"] },
  { query: "disaggregate rainfall", must: ["hydro.rainaggr"] },
  { query: "rainfall erosivity", must: ["hydro.rainfallErosivityIndex"] },
  { query: "EI30", must: ["hydro.rainfallErosivityIndex"] },
  { query: "rainfall events", must: ["hydro.detectPrecipEvents"] },
  { query: "storm event separation", must: ["hydro.detectPrecipEvents"] },
  { query: "runoff ratio", must: ["hydro.analyzeEvent"] },
  { query: "lag between rainfall and peak flow", must: ["hydro.analyzeEvent"] },
  { query: "wet spells", must: ["hydro.rainfallThresholdAnalysis"] },
  { query: "dry spell length", must: [], none: true, why: "relabelled 2026-10-06: rainfallThresholdAnalysis counts runs above the threshold, not below" },
  { query: "canopy interception", must: ["hydro.rainfallInterceptionModel"] },
  { query: "Gash interception model", must: ["hydro.rainfallInterceptionModel"] },
  { query: "Rutter model", must: ["hydro.rainfallInterceptionModel"] },

  // --- Evapotranspiration ---
  { query: "evapotranspiration", must: ["hydro.ETPenmanMontheith"], mustNot: ["hydro.arithmetic"] },
  { query: "Penman-Monteith", must: ["hydro.ETPenmanMontheith"] },
  { query: "reference evapotranspiration FAO-56", must: ["hydro.ETPenmanMontheith"] },
  { query: "ET0", must: ["hydro.ETPenmanMontheith", "hydro.ETHargreaves"] },
  { query: "Hargreaves", must: ["hydro.ETHargreaves"] },
  { query: "Thornthwaite", must: ["hydro.ETThornthwaite"] },
  { query: "PET from temperature", must: ["hydro.ETThornthwaite", "hydro.ETHargreaves"] },
  { query: "Blaney-Criddle", must: ["hydro.ETBlaneyCriddle"] },
  { query: "Priestley-Taylor", must: ["hydro.ETPriestelyTaylor"] },

  // --- Infiltration ---
  { query: "infiltration", must: ["hydro.InfGreenAmpt", "hydro.InfHorton"] },
  { query: "Green-Ampt", must: ["hydro.InfGreenAmpt"] },
  { query: "Horton infiltration", must: ["hydro.InfHorton"] },
  { query: "Philip infiltration", must: ["hydro.InfPhilip"] },
  { query: "Kostiakov", must: ["hydro.InfKostiakov"] },
  { query: "Smith-Parlange", must: ["hydro.InfSmithParlange"] },

  // --- Runoff, unit hydrographs, routing ---
  { query: "unit hydrograph", must: ["hydro.unithydrocons"], mustNot: ["hydro.kinematicWaveRouting"] },
  { query: "SCS dimensionless unit hydrograph", must: ["hydro.dimunithydro", "hydro.unithydrocons"] },
  { query: "derive a unit hydrograph from an observed flood", must: ["hydro.unithydrocons"] },
  { query: "time of concentration", must: ["hydro.syntheticalc"] },
  { query: "Kirpich", must: ["hydro.syntheticalc"] },
  { query: "basin lag time", must: ["hydro.syntheticalc"] },
  { query: "flood hydrograph from rainfall", must: ["hydro.floodhydro"] },
  { query: "curve number runoff", must: ["hydro.floodhydro"] },
  { query: "rainfall-runoff model", must: ["hydro.bucketmodel"] },
  { query: "bucket model", must: ["hydro.bucketmodel"] },
  { query: "flood routing", must: ["hydro.muskingumCunge"] },
  { query: "Muskingum", must: ["hydro.muskingumCunge"] },
  { query: "kinematic wave", must: ["hydro.kinematicWaveRouting"] },
  { query: "lag and route", must: ["hydro.lagAndRoute"] },
  { query: "time-area method", must: ["hydro.timeAreaMethod"] },
  { query: "rating curve", must: ["hydro.stageDischarge"] },
  { query: "stage discharge relationship", must: ["hydro.stageDischarge"] },

  // --- Groundwater ---
  { query: "Darcy's law", must: ["hydro.darcysLaw"] },
  { query: "groundwater flow", must: ["hydro.darcysLaw"] },
  { query: "groundwater heads", must: ["hydro.staticGround1d", "hydro.dynamicGround1D"] },
  { query: "transient groundwater flow", must: ["hydro.dynamicGround1D"] },

  // --- Nothing listed does these ---
  { query: "quarterly earnings", must: [], none: true },
  { query: "pH calibration", must: [], none: true, why: "the water-quality sensor functions are delisted" },
  { query: "convert a PDF to text", must: [], none: true },
  { query: "download streamflow data", must: [], none: true, why: "retrieval is find_datasource's, not an analysis" },
  { query: "2D flood inundation model", must: [], none: true },
  { query: "send an email", must: [], none: true },
  { query: "image classification", must: [], none: true },
];
