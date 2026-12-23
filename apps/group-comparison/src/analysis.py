from scipy import stats


def analyze():
    method = p["method"]
    if method in ("Welch", "Mann–Whitney"):
        labels, (a, b) = two_groups()
        test = stats.ttest_ind(a, b, equal_var=False) if method == "Welch" else stats.mannwhitneyu(a, b)
    else:
        labels = [p["x"], p["y"]]
        _, pairs = complete(labels)
        a, b = numeric(pairs).T
        require(np.ptp(a-b) > 0 or method == "Wilcoxon" and np.any(a != b),
                "Paired differences have no variation.")
        test = stats.ttest_rel(a, b) if method == "Paired t" else stats.wilcoxon(a, b)
    means = [a.mean(), b.mean()]
    if method in ("Welch", "Paired t"):
        sds = [a.std(ddof=1), b.std(ddof=1)]
        errors = [[m - s, m + s] for m, s in zip(means, sds)]
        plot = {**chart(means, "Sample", "Mean ± SD", labels, "bar"), "errors": errors}
    else:
        medians = [np.median(a), np.median(b)]
        errors = [[np.percentile(v, 25), np.percentile(v, 75)] for v in (a, b)]
        plot = {**chart(medians, "Sample", "Median (IQR)", labels, "bar"), "errors": errors}
    return result(["test", "first", "second", "n1", "n2", "mean_difference", "statistic", "p_value"],
                  [[method, *labels, len(a), len(b), means[0]-means[1], test.statistic, test.pvalue]],
                  {"Test": method, "Statistic": test.statistic, "Two-sided p": test.pvalue},
                  "The mean difference is first minus second. Rank tests compare ranks, independent of this descriptive difference.",
                  plot)
