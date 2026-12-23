def analyze():
    names = [p["time"], p["event"]]
    if p["cox"]:
        names.append(p["covariate"])
    _, values = complete(names, 3, 20000)
    data = numeric(values)
    times, events = data[:, :2].T
    require(np.all(times >= 0) and np.isin(events, [0, 1]).all(), "Use nonnegative times and event indicators 0 or 1.")
    at_risk = len(times)
    survival = 1.0
    rows = []
    points = [[0, 1]]
    censoring = []
    unique, indices, counts = np.unique(times, return_inverse=True, return_counts=True)
    deaths = np.bincount(indices, weights=events)
    for time, count, n in zip(unique, counts, deaths):
        points.append([time, survival])
        survival *= 1 - n / at_risk
        points.append([time, survival])
        if count - n > 0:
            censoring.append([time, survival])
        rows.append([time, at_risk, int(n), int(count-n), survival])
        at_risk -= count
    median = next((r[0] for r in rows if r[4] <= 0.5), "Not reached")
    stats = {"Observations": len(times), "Events": int(events.sum()), "Median": median}
    details = {}
    if p["cox"]:
        from statsmodels.duration.hazard_regression import PHReg
        require(events.sum() >= 2 and np.ptp(data[:, 2]) > 0, "Cox regression needs events and a varying predictor.")
        model = PHReg(times, data[:, 2:3], status=events, ties="breslow")
        fit = model.fit(disp=False)
        require(np.max(np.abs(model.score(fit.params))) < 1e-4, "Cox fit did not converge.")
        ratio = np.exp(fit.params[0])
        stats["Hazard ratio"] = ratio
        details["table"] = subtable(["Predictor", "HR", "Lower 95%", "Upper 95%", "p"],
                                    [[p["covariate"], ratio, *np.exp(fit.conf_int()[0]), fit.pvalues[0]]])
    return result(["time", "at_risk", "events", "censored", "survival"], rows, stats,
                  "Kaplan–Meier estimates assume non-informative censoring. Check proportional hazards before interpreting a hazard ratio.",
                  dict(type="curve", x=p["time"], y="Survival", points=sample(points, 4000),
                       yRange=[0, 1], censoring=sample(censoring, 2000)), **details)
