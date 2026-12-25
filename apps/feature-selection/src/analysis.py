from sklearn.feature_selection import mutual_info_classif, mutual_info_regression


def analyze():
    features = p["features"]
    _, rows = complete([p["target"], *features], 8, 20000)
    x = numeric([row[1:] for row in rows])
    constant = [name for name, span in zip(features, np.ptp(x, axis=0)) if span == 0]
    if constant:
        listed = ", ".join(constant[:5])
        if len(constant) > 5:
            listed += f", and {len(constant) - 5} more"
        noun = "feature" if len(constant) == 1 else "features"
        require(False, f"Remove constant {noun}: {listed}.")
    y = [r[0] for r in rows]
    if p["task"] == "Classification":
        counts = np.unique(y, return_counts=True)[1]
        require(len(counts) > 1 and counts.min() > 1, "Use at least two observations per class.")
        method = mutual_info_classif
    else:
        y = numeric(y)
        require(np.ptp(y) > 0, "Choose a varying response.")
        method = mutual_info_regression
    score = method(x, y, random_state=p["seed"], n_jobs=1)
    corr = np.atleast_2d(np.corrcoef(x, rowvar=False))
    selected, rows = [], []
    for i in np.argsort(-score, kind="stable"):
        best = max(selected, key=lambda j: abs(corr[i, j]), default=None)
        exclude = best is not None and abs(corr[i, best]) >= p["cutoff"]
        rows.append([features[i], score[i], "No" if exclude else "Yes", features[best] if exclude else None])
        if not exclude:
            selected.append(i)
    return result(["feature", "mutual_information", "selected", "redundant_with"], rows,
                  {"Selected": len(selected), "Features": len(features), "Observations": len(x)},
                  "Ranking uses mutual information in nats. Redundancy uses absolute Pearson correlation. Fit within each training fold.",
                  chart([r[1] for r in rows], "Feature", "Mutual information", [r[0] for r in rows], "bar"))
