from scipy.stats import chi2_contingency, fisher_exact


def analyze():
    _, pairs = complete([p["group"], p["across"]])
    levels = [sorted(set(col)) for col in zip(*pairs)]
    require(all(2 <= len(names) <= 50 for names in levels), "Choose two categories with 2–50 levels each.")
    index = [{name: i for i, name in enumerate(names)} for names in levels]
    counts = np.zeros([len(x) for x in levels], dtype=int)
    for a, b in pairs:
        counts[index[0][a], index[1][b]] += 1
    test = chi2_contingency(counts, correction=False)
    stats = {"Observations": len(pairs), "χ²": test.statistic, "df": test.dof, "p": test.pvalue}
    note = "Expected counts under independence. Small expected counts weaken the chi-square approximation."
    if p["method"] == "Fisher exact":
        require(counts.shape == (2, 2), "Fisher exact requires a two-by-two table.")
        ratio, prob = fisher_exact(counts)
        stats = {"Observations": len(pairs), "Odds ratio": ratio if np.isfinite(ratio) else "∞", "p": prob}
        note = "Two-sided Fisher exact test with fixed margins. Categories are ordered lexicographically."
    rows = [[levels[0][i], levels[1][j], counts[i, j], test.expected_freq[i, j], stats["p"]]
            for i, j in np.ndindex(counts.shape)]
    return result(["row_category", "column_category", "observed", "expected", "p_value"], rows, stats, note,
                  {**chart([r[2] for r in rows], "Category pairs", "Count", [f"{r[0]} / {r[1]}" for r in rows], "bar"),
                   "integer": True})
