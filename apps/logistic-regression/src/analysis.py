from scipy import stats as scipy_stats
from statsmodels.discrete.discrete_model import Logit


def analyze():
    features = p["features"]
    pos, values = complete([p["target"], *features], len(features)+3, 50000)
    y, label = binary([row[0] for row in values])
    raw_x = numeric([row[1:] for row in values])
    x_mean = raw_x.mean(axis=0)
    x_scale = raw_x.std(axis=0)
    eps = np.finfo(float).eps
    raw_max = np.abs(raw_x).max(axis=0)
    require(np.all(x_scale > 4.0 * eps * raw_max), "Remove constant or linearly dependent predictors.")
    x = np.column_stack([np.ones(len(y)), (raw_x - x_mean) / x_scale])
    _, sv, vt = np.linalg.svd(x, full_matrices=False)
    tol = sv[0] * max(x.shape) * eps
    if raw_x.shape[1] >= 2:
        rel = raw_max / x_scale
        tol = max(tol, np.sqrt(len(y)) * 4.0 * eps * float(np.dot(np.abs(vt[-1, 1:]), rel)))
    require(sv[-1] > tol, "Remove constant or linearly dependent predictors.")
    fit = Logit(y.astype(int), x).fit(disp=False, maxiter=100)
    require(fit.mle_retvals["converged"] and not any("separation" in w.lower() for w in messages),
            "Logistic fit failed. Check for separation or redundant features.")
    prob = fit.predict()
    transform = np.eye(len(features) + 1)
    transform[0, 1:] = -x_mean / x_scale
    transform[1:, 1:] = np.diag(1.0 / x_scale)
    params = transform @ fit.params
    cov = transform @ fit.cov_params() @ transform.T
    bse = np.sqrt(np.maximum(np.diag(cov), 0.0))
    z_crit = float(scipy_stats.norm.ppf(0.975))
    z_vals = params / bse
    p_vals = 2.0 * scipy_stats.norm.sf(np.abs(z_vals))
    conf_int = np.column_stack([params - z_crit * bse, params + z_crit * bse])
    coefficients = [[name, beta, odds, *ci, pv] for name, beta, odds, ci, pv in zip(
        ["Intercept", *features], params, np.exp(params), np.exp(conf_int), p_vals)]
    rows = [[i+1, records[i][headers.index(p["target"])], pr] for i, pr in zip(pos, prob)]
    return result(["record", "observed", "probability"], rows,
                  {"Complete": len(y), "Positive": label, "Pseudo R²": fit.prsquared},
                  "Fitted probabilities are in-sample. Intervals are 95% Wald intervals for odds ratios.",
                  scatter([[pr, int(cls), 0, int(i) + 1] for i, pr, cls in zip(pos, prob, y)],
                          "Probability", "Observed positive", xRange=[0, 1], yRange=[0, 1]),
                  table=subtable(["Term", "Log odds", "Odds ratio", "Lower", "Upper", "p"], coefficients))
