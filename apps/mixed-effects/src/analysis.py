from statsmodels.regression.mixed_linear_model import MixedLM


def analyze():
    pos, values = complete([p["group"], p["x"], p["y"]], 6, 10000)
    groups = np.array([row[0] for row in values])
    counts = np.unique(groups, return_counts=True)[1]
    require(2 <= len(counts) <= 1000 and np.sum(counts > 1) >= 2, "Include repeated observations in at least two groups.")
    if len(counts) < 5:
        messages.append("Few groups. Treat the estimated group variance with caution.")
    x, y = numeric([row[1:] for row in values]).T
    require(np.ptp(x) > 0, "The predictor must vary.")
    design = np.column_stack([np.ones(len(x)), x])
    fit = MixedLM(y, design, groups).fit(reml=True, method=["lbfgs", "powell"], disp=False)
    require(fit.converged, "The model did not converge. Check the grouping and predictor.")
    offsets = fit.random_effects
    rows = [[i+1, g, offsets[g][0], value, estimate, value-estimate]
            for i, g, value, estimate in zip(pos, groups, y, fit.fittedvalues)]
    k = len(fit.fe_params)
    ci = fit.conf_int()[:k]
    table = subtable(
        ["Fixed term", "Estimate", "SE", "z", "p", "Lower 95%", "Upper 95%"],
        [[name, beta, se, z, pv, lo, hi] for name, beta, se, z, pv, (lo, hi) in zip(
            ["Intercept", p["x"]], fit.fe_params, fit.bse_fe, fit.tvalues[:k], fit.pvalues[:k], ci)],
    )
    return result(["record", "group", "random_intercept", "observed", "fitted", "residual"], rows,
                  {"Groups": len(counts), "Slope": fit.fe_params[1], "Group variance": fit.cov_re[0, 0], "Residual variance": fit.scale},
                  "Conditional fits include the estimated random intercept for each group. REML estimates variance components.",
                  scatter(np.column_stack([fit.fittedvalues, fit.resid]), "Conditional fitted value", "Residual", limits=[0]),
                  table=table)
