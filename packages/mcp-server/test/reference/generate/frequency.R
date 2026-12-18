# Expected flood quantiles for frequency_analysis, from R: base R and lmom (Hosking's
# L-moments package) rather than our code. Each distribution is fitted the way the tool
# documents it (src/lib/frequency.ts), so a difference is a bug, not a method choice:
#   gumbel       EV1, method of moments (sample sd, n-1)
#   lognormal    moments of ln(x) (n-1)
#   logpearson3  Pearson III on log10(x), station skew (Bulletin 17B moment forms)
#   gev          L-moments (Hosking 1990)
suppressMessages({ library(jsonlite); library(lmom) })

T <- c(2, 5, 10, 25, 50, 100, 200, 500)
F <- 1 - 1 / T

# Bulletin 17B skew: G = n * sum((x - m)^3) / ((n - 1)(n - 2) s^3), s with n - 1.
skew17 <- function(x) {
  n <- length(x); m <- mean(x); s <- sd(x)
  n * sum((x - m)^3) / ((n - 1) * (n - 2) * s^3)
}

fits <- function(q) {
  euler <- 0.5772156649
  alpha <- sd(q) * sqrt(6) / pi
  gum <- list(params = list(location = mean(q) - euler * alpha, scale = alpha),
              q = quagum(F, c(mean(q) - euler * alpha, alpha)))
  lq <- log(q)
  lno <- list(params = list(meanlog = mean(lq), sdlog = sd(lq)),
              q = qlnorm(F, mean(lq), sd(lq)))
  l10 <- log10(q)
  p3 <- c(mean(l10), sd(l10), skew17(l10))
  lp3 <- list(params = list(mean_log10 = p3[1], sd_log10 = p3[2], skew_log10 = p3[3]),
              q = 10^quape3(F, p3))
  gpar <- pelgev(samlmu(q))
  gev <- list(params = list(location = gpar[["xi"]], scale = gpar[["alpha"]], shape = gpar[["k"]]),
              q = quagev(F, gpar))
  out <- list(gumbel = gum, lognormal = lno, logpearson3 = lp3, gev = gev)
  lapply(out, function(f) list(params = f$params, quantiles = setNames(as.list(f$q), paste0("T", T))))
}

one <- function(input, out) {
  d <- fromJSON(file.path("data", input))
  q <- d$peaks[, 2]
  res <- list(
    input = paste0("data/", input),
    reference = list(kind = "B", source = paste0("R ", R.version$major, ".", R.version$minor,
      ", lmom ", as.character(packageVersion("lmom")), " (quagum, quape3, pelgev/quagev), stats::qlnorm"),
      script = "generate/frequency.R", run = format(Sys.Date())),
    n = length(q), returnPeriods = T, tolerance = "1e-6 relative",
    distributions = fits(q))
  write_json(res, file.path("expected", out), auto_unbox = TRUE, digits = NA, pretty = TRUE)
  cat("wrote expected/", out, "\n", sep = "")
}

one("iowa-river-05454500-peaks-1903-1958.json", "frequency-iowa-river-r.json")
one("fishkill-creek-17b-example1.json", "frequency-fishkill-creek-r.json")
