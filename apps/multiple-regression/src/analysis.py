from scipy import stats as scipy_stats
from statsmodels.regression.linear_model import OLS
from statsmodels.stats.outliers_influence import OLSInfluence


def analyze():
    features = p["features"]
    pos, values = complete([p["target"], *features], len(features)+3)
    matrix = numeric(values)
    y = matrix[:, 0]
    raw_x = matrix[:, 1:]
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
    require(np.ptp(y) > 0, "The response must vary.")
    model = OLS(y, x).fit()
    influence = OLSInfluence(model)
    transform = np.eye(len(features) + 1)
    transform[0, 1:] = -x_mean / x_scale
    transform[1:, 1:] = np.diag(1.0 / x_scale)
    params = transform @ model.params
    cov = transform @ model.cov_params() @ transform.T
    bse = np.sqrt(np.maximum(np.diag(cov), 0.0))
    t_crit = float(scipy_stats.t.ppf(0.975, model.df_resid))
    t_vals = params / bse
    p_vals = 2.0 * scipy_stats.t.sf(np.abs(t_vals), model.df_resid)
    conf_int = np.column_stack([params - t_crit * bse, params + t_crit * bse])
    coefficients = [[name, beta, se, *ci, prob] for name, beta, se, ci, prob in zip(
        ["Intercept", *features], params, bse, conf_int, p_vals)]
    rows = np.column_stack([pos+1, y, model.fittedvalues, model.resid,
                            influence.hat_matrix_diag, influence.cooks_distance[0]])
    return result(["record", "observed", "fitted", "residual", "leverage", "cooks_distance"], rows,
                  {"Complete": len(y), "R²": model.rsquared, "Adjusted R²": model.rsquared_adj},
                  "Residuals versus fitted values. Coefficient intervals are 95% t intervals under the linear model.",
                  scatter(rows[:, 2:4], "Fitted", "Residual", limits=[0]),
                  table=subtable(["Term", "Estimate", "SE", "Lower", "Upper", "p"], coefficients))
