from statsmodels.tsa.holtwinters import Holt
from statsmodels.tsa.arima.model import ARIMA


def _fit_holt(x):
    x_mean = float(np.mean(x))
    x_scale = float(np.std(x))
    z = (x - x_mean) / x_scale
    l0 = float(z[0])
    b0 = float(z[1] - z[0])
    slope_idx = np.arange(min(len(z), 10), dtype=float)
    lin_b0, lin_l0 = np.polyfit(slope_idx, z[:len(slope_idx)], 1)

    starts = [
        np.array([0.2, 0.05, l0, b0]),
        np.array([0.5, 0.1, l0, b0]),
        np.array([0.85, 0.05, l0, b0]),
        np.array([0.2, 0.05, float(lin_l0), float(lin_b0)]),
        np.array([0.6, 0.2, float(lin_l0), float(lin_b0)]),
        np.array([0.1, 0.01, float(np.mean(z[:min(len(z), 5)])), 0.0]),
    ]

    best = None
    best_sse = np.inf

    def consider(candidate):
        nonlocal best, best_sse
        if candidate is None:
            return
        ok = bool(getattr(candidate.mle_retvals, "success", False))
        sse = float(candidate.sse)
        if ok and np.isfinite(sse) and sse < best_sse:
            best = candidate
            best_sse = sse

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        for init_method in ("estimated", "heuristic"):
            try:
                consider(Holt(z, initialization_method=init_method).fit(optimized=True, use_brute=True))
            except Exception:
                pass
        for start in starts:
            for method in ("L-BFGS-B", "Powell"):
                try:
                    model = Holt(z, initialization_method="estimated")
                    consider(model.fit(optimized=True, use_brute=False, start_params=start, method=method))
                except Exception:
                    pass

    require(best is not None, "Holt smoothing did not converge.")
    return best, x_mean, x_scale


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
        fit, x_mean, x_scale = _fit_holt(x)
        forecasts = x_mean + x_scale * np.asarray(fit.forecast(horizon), dtype=float)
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
