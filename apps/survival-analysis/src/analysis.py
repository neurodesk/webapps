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
    event_steps = []
    censoring = []
    unique, indices, counts = np.unique(times, return_inverse=True, return_counts=True)
    deaths = np.bincount(indices, weights=events)
    for time, count, n in zip(unique, counts, deaths):
        survival *= 1 - n / at_risk
        if n > 0:
            event_steps.append((time, survival))
        if count - n > 0:
            censoring.append([time, survival])
        rows.append([time, at_risk, int(n), int(count-n), survival])
        at_risk -= count
    if len(event_steps) > 1998:
        kept = {0, len(event_steps) - 1}
        last_surv = event_steps[0][1]
        for i in range(1, len(event_steps) - 1):
            if last_surv - event_steps[i][1] >= 1e-3:
                kept.add(i)
                last_surv = event_steps[i][1]
        if len(kept) < 1998:
            for idx in np.linspace(0, len(event_steps) - 1, 1998, dtype=int):
                if len(kept) >= 1998:
                    break
                kept.add(int(idx))
        event_steps = [event_steps[i] for i in sorted(kept)]
    points = [[0, 1.0]]
    cur = 1.0
    for time, after in event_steps:
        if points[-1][0] != time:
            points.append([time, cur])
        points.append([time, after])
        cur = after
    if len(unique) and points[-1][0] < unique[-1]:
        points.append([unique[-1], cur])
    median = next((r[0] for r in rows if r[4] <= 0.5 + 1e-9), "Not reached")
    stats = {"Observations": len(times), "Events": int(events.sum()), "Median": median}
    details = {}
    if p["cox"]:
        from statsmodels.duration.hazard_regression import PHReg
        x_raw = data[:, 2]
        require(events.sum() >= 2 and np.ptp(x_raw) > 0, "Cox regression needs events and a varying predictor.")
        x_scale = float(np.std(x_raw))
        require(x_scale > 0 and np.isfinite(x_scale), "Cox regression needs events and a varying predictor.")
        x_std = ((x_raw - float(np.mean(x_raw))) / x_scale)[:, None]
        model = PHReg(times, x_std, status=events, ties="breslow")
        fit = model.fit(disp=False)
        require(np.max(np.abs(model.score(fit.params))) < 1e-4, "Cox fit did not converge.")
        beta = float(fit.params[0]) / x_scale
        ci = fit.conf_int()[0] / x_scale
        ratio = float(np.exp(beta))
        stats["Hazard ratio"] = ratio
        details["table"] = subtable(["Predictor", "HR", "Lower 95%", "Upper 95%", "p"],
                                    [[p["covariate"], ratio, *np.exp(ci), fit.pvalues[0]]])
    return result(["time", "at_risk", "events", "censored", "survival"], rows, stats,
                  "Kaplan–Meier estimates assume non-informative censoring. Check proportional hazards before interpreting a hazard ratio.",
                  dict(type="curve", x=p["time"], y="Survival", points=points,
                       yRange=[0, 1], censoring=sample(censoring, 2000)), **details)
