from statsmodels.discrete.discrete_model import Logit


def analyze():
    features = p["features"]
    pos, values = complete([p["target"], *features], len(features)+3, 50000)
    y, label = binary([row[0] for row in values])
    x = np.column_stack([np.ones(len(y)), numeric([row[1:] for row in values])])
    require(np.linalg.matrix_rank(x) == x.shape[1], "Remove constant or linearly dependent predictors.")
    fit = Logit(y.astype(int), x).fit(disp=False, maxiter=100)
    require(fit.mle_retvals["converged"] and not any("separation" in w.lower() for w in messages),
            "Logistic fit failed. Check for separation or redundant features.")
    prob = fit.predict()
    coefficients = [[name, beta, odds, *ci, pv] for name, beta, odds, ci, pv in zip(
        ["Intercept", *features], fit.params, np.exp(fit.params), np.exp(fit.conf_int()), fit.pvalues)]
    rows = [[i+1, records[i][headers.index(p["target"])], pr] for i, pr in zip(pos, prob)]
    return result(["record", "observed", "probability"], rows,
                  {"Complete": len(y), "Positive": label, "Pseudo R²": fit.prsquared},
                  "Fitted probabilities are in-sample. Intervals are 95% Wald intervals for odds ratios.",
                  scatter([[pr, int(cls), 0, int(i) + 1] for i, pr, cls in zip(pos, prob, y)],
                          "Probability", "Observed positive", xRange=[0, 1], yRange=[0, 1]),
                  table=subtable(["Term", "Log odds", "Odds ratio", "Lower", "Upper", "p"], coefficients))
