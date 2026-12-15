def analyze():
    method = p["method"]
    if method == "Cohen kappa":
        _, values = complete([p["first"], p["second"]])
        from collections import Counter
        a, b = [Counter(col) for col in zip(*values)]
        n = len(values)
        observed = sum(x == y for x, y in values)/n
        expected = sum(a[key]*b[key] for key in a)/(n*n)
        require(expected < 1, "Kappa is undefined for constant matching labels.")
        estimate = (observed-expected)/(1-expected)
        k = 2
        note = "Unweighted agreement beyond chance for two raters. Labels match exactly."
    else:
        names = [p["first"], p["second"]] if method == "ICC" else p["features"]
        require(len(names) >= 2, "Select at least two numeric items for Cronbach alpha.")
        _, values = complete(names)
        x = numeric(values)
        n, k = x.shape
        if method == "Cronbach alpha":
            total = x.sum(axis=1).var(ddof=1)
            require(total > 0, "Total item scores must vary.")
            estimate = k/(k-1)*(1-x.var(axis=0, ddof=1).sum()/total)
            note = "Raw alpha on complete items. Reverse-code any negatively keyed items before use."
        else:
            subjects = x.mean(axis=1, keepdims=True)
            raters = x.mean(axis=0)
            ms_subject = k*subjects.var(ddof=1)
            ms_rater = n*raters.var(ddof=1)
            error = np.sum((x-subjects-raters+x.mean())**2)/((n-1)*(k-1))
            denom = ms_subject+(k-1)*error+k*(ms_rater-error)/n
            require(denom > 0, "The ratings have no variation.")
            estimate = (ms_subject-error)/denom
            note = "ICC(2,1) for absolute agreement between the two selected raters."
    unit = "Rated items" if method == "Cohen kappa" else "Subjects"
    return result(["method", "estimate", unit.lower().replace(" ", "_"), "ratings"], [[method, estimate, n, k]],
                  {"Method": method, "Estimate": estimate, unit: n}, note)
