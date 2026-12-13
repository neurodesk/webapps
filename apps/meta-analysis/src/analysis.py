from scipy.stats import chi2, norm


def analyze():
    _, values = complete([p["label"], p["effect"], p["error"]], 2, 200)
    labels = [row[0] for row in values]
    effects, se = numeric([row[1:] for row in values]).T
    require(np.all(se > 0), "Standard errors must be positive.")
    w = se ** -2
    q = np.sum(w * (effects - np.average(effects, weights=w))**2)
    df = len(w)-1
    c = w.sum() - np.sum(w*w)/w.sum()
    tau = max(0, (q-df)/c)
    if p["method"] == "Random effects":
        w = 1/(se**2+tau)
    pooled = np.average(effects, weights=w)
    z = norm.ppf(0.975)
    interval = z / np.sqrt(w.sum())
    rows = [[name, effect, effect-z*s, effect+z*s, weight/w.sum()]
            for name, effect, s, weight in zip(labels, effects, se, w)]
    rows.append(["Pooled", pooled, pooled-interval, pooled+interval, 1])
    return result(["study", "estimate", "lower_95", "upper_95", "weight"], rows,
                  {"Pooled": pooled, "Q": q, "I² (%)": max(0, 100*(q-df)/q) if q else 0, "DL τ²": tau},
                  p["method"] + " with 95% intervals. The final row is the pooled estimate. Up to 30 studies shown.",
                  dict(type="forest", rows=rows[:-1][:30]+[rows[-1]], x="Effect estimate", y="Study"),
                  heterogeneityP=chi2.sf(q, df))
