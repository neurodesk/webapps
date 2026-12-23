from scipy.stats import t, nct


def analyze():
    effect, alpha, target = p["effect"], p["alpha"], p["power"]

    def power(n):
        df = 2*n-2
        critical = t.isf(alpha/2, df)
        nc = effect * np.sqrt(n/2)
        return nct.sf(critical, df, nc) + nct.cdf(-critical, df, nc)

    low, high = 1, 2
    while power(high) < target:
        low, high = high, high*2
    while high - low > 1:
        mid = (high + low)//2
        if power(mid) < target:
            low = mid
        else:
            high = mid
    upper = max(4, int(high * 1.5))
    if p["size"] <= upper:
        sizes = np.unique([*np.linspace(2, upper, 60, dtype=int), high, p["size"]])
    else:
        sizes = np.unique([
            *np.linspace(2, upper, 40, dtype=int),
            *np.geomspace(upper, p["size"], 30).round().astype(int),
            *np.linspace(upper, p["size"], 30, dtype=int),
            high, p["size"],
        ])
    rows = np.column_stack([sizes, 2*sizes, power(sizes)])
    return result(["per_arm", "total", "power"], rows,
                  {"Required per arm": high, "Total": 2*high, "Planned power": power(p["size"]), "Reference rows": len(records)},
                  "Independent equal arms, two-sided test, common variance. The standardized effect is specified in settings.",
                  dict(type="curve", points=rows[:, [0, 2]], x="Sample size per arm", y="Power", limits=[target], yRange=[0, 1]))
