# Expected goodness-of-fit scores for goodness_of_fit, from hydroGOF (Zambrano-Bigiarini)
# and the metrics' defining formulas, not our code or HydroLang's.
#   NSE   Nash & Sutcliffe (1970)            hydroGOF::NSE
#   R2    squared Pearson correlation        hydroGOF::rPearson^2
#   RMSE, MAE                                hydroGOF::rmse, hydroGOF::mae
#   bias  mean(sim - obs)                    hydroGOF::me
#   MAPE  100 * mean(|obs - sim| / |obs|)    formula (hydroGOF has none)
# KGE (Gupta et al. 2009) and PBIAS are recorded too: the tool doesn't report them yet
#, and the description phase will need the reference values.
suppressMessages({ library(jsonlite); library(hydroGOF) })

d <- fromJSON(file.path("data", "iowa-river-05454500-daily-wy2020-gof.json"))
obs <- as.numeric(d$observed[, 2])
sim <- as.numeric(d$simulated[, 2])
stopifnot(length(obs) == length(sim))

scores <- list(
  NSE = NSE(sim, obs),
  R2 = rPearson(sim, obs)^2,
  RMSE = rmse(sim, obs),
  MAE = mae(sim, obs),
  MAPE = 100 * mean(abs(obs - sim) / abs(obs)),
  bias = me(sim, obs)
)
not_reported <- list(KGE_2009 = KGE(sim, obs, method = "2009"), PBIAS = pbias(sim, obs, dec = 10))

res <- list(
  input = "data/iowa-river-05454500-daily-wy2020-gof.json",
  reference = list(kind = "B", source = paste0("R ", R.version$major, ".", R.version$minor,
    ", hydroGOF ", as.character(packageVersion("hydroGOF"))), script = "generate/goodness-of-fit.R",
    run = format(Sys.Date())),
  n = length(obs), tolerance = "1e-6 relative", scores = scores, not_reported = not_reported)
write_json(res, file.path("expected", "goodness-of-fit-iowa-river-r.json"), auto_unbox = TRUE, digits = NA, pretty = TRUE)
cat("wrote expected/goodness-of-fit-iowa-river-r.json\n")
