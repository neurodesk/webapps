import re

_INT_FLOAT_LABEL = re.compile(r"^([+-]?)(\d+)\.0+$")


def _normalize_kappa_label(raw):
    text = raw.strip()
    match = _INT_FLOAT_LABEL.match(text)
    if not match:
        return text
    sign, digits = match.groups()
    if digits.startswith("0") and len(digits) > 1:
        return text
    if all(ch == "0" for ch in digits):
        return "0"
    return ("-" if sign == "-" else "") + digits


def analyze():
    method = p["method"]
    if method == "Cohen kappa":
        _, values = complete([p["first"], p["second"]])
        from collections import Counter
        normalized_values = [(_normalize_kappa_label(first), _normalize_kappa_label(second)) for first, second in values]
        trailing_zero_normalized = any(
            n1 != r1.strip() or n2 != r2.strip() for (r1, r2), (n1, n2) in zip(values, normalized_values)
        )
        values = normalized_values
        a, b = [Counter(col) for col in zip(*values)]
        if not (set(a) & set(b)):
            messages.append("The two raters share no matching category labels. Check label spelling or coding.")
        n = len(values)
        observed = sum(x == y for x, y in values)/n
        expected = sum(a[key]*b[key] for key in a)/(n*n)
        require(expected < 1, "Kappa is undefined for constant matching labels.")
        estimate = (observed-expected)/(1-expected)
        k = 2
        note = ("Unweighted agreement beyond chance for two raters. Trailing .0 on integer labels was normalized."
                if trailing_zero_normalized else
                "Unweighted agreement beyond chance for two raters. Labels match exactly.")
        cats = sorted(set(a) | set(b))
        if len(cats) <= 25:
            index = {cat: i for i, cat in enumerate(cats)}
            mat = [[0] * len(cats) for _ in cats]
            for first, second in values:
                mat[index[first]][index[second]] += 1
            plot = dict(type="confusion", labels=cats, matrix=mat, x=p["second"], y=p["first"])
        else:
            totals = a + b
            top = [cat for cat, _ in totals.most_common(15)]
            agreed = Counter(first for first, second in values if first == second)
            plot = {**chart([agreed[cat] for cat in top], "Category", "Agreed count", top, "bar"), "integer": True}
    else:
        names = [p["first"], p["second"]] if method == "ICC" else p["features"]
        require(len(names) >= 2, "Select at least two numeric items for Cronbach alpha.")
        pos, values = complete(names)
        x = numeric(values)
        n, k = x.shape
        if method == "Cronbach alpha":
            total = x.sum(axis=1).var(ddof=1)
            require(total > 0, "Total item scores must vary.")
            estimate = k/(k-1)*(1-x.var(axis=0, ddof=1).sum()/total)
            note = "Raw alpha on complete items. Reverse-code any negatively keyed items before use."
            row_sums = x.sum(axis=1)
            item_corrs = []
            for j in range(k):
                item = x[:, j]
                rest = row_sums - item
                if item.std() > 0 and rest.std() > 0:
                    corr = float(np.corrcoef(item, rest)[0, 1])
                    item_corrs.append(corr if np.isfinite(corr) else None)
                else:
                    item_corrs.append(None)
            plot = chart(item_corrs, "Item", "Corrected item-total correlation", names, "bar")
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
            lo = float(x.min())
            points = [[x[i, 0], x[i, 1], 0, int(pos[i]) + 1] for i in range(n)]
            plot = scatter(points, p["first"], p["second"], line=dict(x=lo, y=lo, slope=1))
    unit = "Rated items" if method == "Cohen kappa" else "Subjects"
    return result(["method", "estimate", unit.lower().replace(" ", "_"), "ratings"], [[method, estimate, n, k]],
                  {"Method": method, "Estimate": estimate, unit: n}, note, plot)
