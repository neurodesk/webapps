from statsmodels.tsa.holtwinters import Holt
from statsmodels.tsa.arima.model import ARIMA


def analyze():
    x = series()
    horizon = p["horizon"]
    require(10 <= len(x) <= 10000 and np.ptp(x) > 0, "Choose 10–10,000 varying, regularly sampled values.")
    if p["method"] == "ARIMA":
        order = (p["p"], p["d"], p["q"])
        require(len(x) > 2*sum(order)+4, "Choose a simpler order or a longer series.")
        fit = ARIMA(x, order=order).fit()
        require(fit.mle_retvals["converged"], "ARIMA did not converge. Try a simpler order.")
        prediction = fit.get_forecast(horizon)
        forecasts = prediction.predicted_mean
        limits = prediction.conf_int()
    else:
        fit = Holt(x, initialization_method="estimated").fit()
        require(fit.mle_retvals.success, "Holt smoothing did not converge.")
        forecasts = fit.forecast(horizon)
        limits = [[None, None]]*horizon
    rows = [[len(x)+i+1, value, *ci] for i, (value, ci) in enumerate(zip(forecasts, limits))]
    history = np.column_stack([np.arange(1, len(x)+1), x])
    future = [[len(x), x[-1]], *[row[:2] for row in rows]]
    plot = dict(type="curve", points=sample(history), future=future, x="Observation", y="Observed and forecast")
    if p["method"] == "ARIMA":
        plot["band"] = [[len(x), float(x[-1]), float(x[-1])], *[[row[0], row[2], row[3]] for row in rows]]
    return result(["record", "forecast", "lower_95", "upper_95"], rows,
                  {"Samples": len(x), "Steps": horizon, "Next": forecasts[0]},
                  "Orange extends beyond the sample. Only ARIMA reports model-based 95% prediction intervals.", plot)
