from statsmodels.tsa.seasonal import STL
from statsmodels.tsa.stattools import acf


def analyze():
    x = series()
    period = p["period"]
    require(2*period <= len(x) <= 20000, "Use at least two cycles and at most 20,000 samples.")
    require(np.ptp(x) > 0, "Use a series with some variation.")
    fit = STL(x, period=period, robust=True).fit()
    correlations = acf(x, nlags=min(len(x)-1, 3*period), fft=True)
    values = {"Trend": fit.trend, "Seasonal": fit.seasonal, "Residual": fit.resid, "Autocorrelation": correlations}
    selected = p["display"]
    auto = selected == "Autocorrelation"
    plot = chart(values[selected], "Lag" if auto else "Observation", selected,
                 np.arange(len(correlations)) if auto else None, "bar" if auto else "line")
    rows = np.column_stack([np.arange(1, len(x)+1), x, fit.trend, fit.seasonal, fit.resid])
    return result(["record", "observed", "trend", "seasonal", "residual"], rows,
                  {"Samples": len(x), "Period": period, "Lag 1": correlations[1]},
                  "STL assumes equal time steps in input order. Autocorrelations describe the original series.", plot,
                  table=subtable(["Lag", "Autocorrelation"], list(enumerate(correlations))))
