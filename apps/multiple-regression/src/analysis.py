from statsmodels.regression.linear_model import OLS
from statsmodels.stats.outliers_influence import OLSInfluence


def analyze():
    features = p["features"]
    pos, values = complete([p["target"], *features], len(features)+3)
    matrix = numeric(values)
    y = matrix[:, 0]
    x = np.column_stack([np.ones(len(y)), matrix[:, 1:]])
    require(np.linalg.matrix_rank(x) == x.shape[1], "Remove constant or linearly dependent predictors.")
    require(np.ptp(y) > 0, "The response must vary.")
    model = OLS(y, x).fit()
    influence = OLSInfluence(model)
    coefficients = [[name, beta, se, *ci, prob] for name, beta, se, ci, prob in zip(
        ["Intercept", *features], model.params, model.bse, model.conf_int(), model.pvalues)]
    rows = np.column_stack([pos+1, y, model.fittedvalues, model.resid,
                            influence.hat_matrix_diag, influence.cooks_distance[0]])
    return result(["record", "observed", "fitted", "residual", "leverage", "cooks_distance"], rows,
                  {"Complete": len(y), "R²": model.rsquared, "Adjusted R²": model.rsquared_adj},
                  "Residuals versus fitted values. Coefficient intervals are 95% t intervals under the linear model.",
                  scatter(rows[:, 2:4], "Fitted", "Residual", limits=[0]),
                  table=subtable(["Term", "Estimate", "SE", "Lower", "Upper", "p"], coefficients))
