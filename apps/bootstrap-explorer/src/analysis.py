def analyze():
    rng = np.random.default_rng(p["seed"])
    count = p["repeats"]
    method = p["method"]
    require(count * len(records) <= 30000000, "Reduce the number of replicates or rows.")
    if method == "Permutation":
        labels, (a, b) = two_groups()
        values = np.r_[a, b]
        shift = float(np.mean(values))
        centered = values - shift
        observed = float((a - shift).mean() - (b - shift).mean())
        estimates = []
        for _ in range(count):
            shuffled = rng.permutation(centered)
            estimates.append(shuffled[:len(a)].mean() - shuffled[len(a):].mean())
        tol = max(1e-12 * abs(observed), 16.0 * np.finfo(float).eps * float(np.max(np.abs(centered))))
        prob = (1 + np.sum(np.abs(estimates) >= abs(observed) - tol)) / (count + 1)
        stats = {"Mean difference": observed, "Two-sided p": prob, "Permutations": count}
        note = f"{labels[0]} minus {labels[1]}. Labels are exchangeable under the null. The p-value includes the observed arrangement."
    else:
        _, data = complete([p["column"]])
        values = numeric(data).ravel()
        statistic = np.mean if method == "Mean" else np.median
        estimates = [statistic(rng.choice(values, size=len(values))) for _ in range(count)]
        lo, hi = np.quantile(estimates, [0.025, 0.975])
        stats = {method: statistic(values), "Lower": lo, "Upper": hi, "Replicates": count}
        note = "95% percentile interval from independent row resampling with replacement."
    hist, edges = np.histogram(estimates, bins=30)
    return result(["replicate", "estimate"], np.column_stack([np.arange(1, count+1), estimates]), stats, note,
                  dict(type="histogram", counts=hist, edges=edges, x="Estimate", y="Replicates"))
