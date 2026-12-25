from itertools import chain
import math


def _mean_diff(a, b):
    na, nb = len(a), len(b)
    if na == nb:
        return math.fsum(chain(a.tolist(), (-b).tolist())) / na
    return math.fsum(a.tolist()) / na - math.fsum(b.tolist()) / nb


def analyze():
    rng = np.random.default_rng(p["seed"])
    count = p["repeats"]
    method = p["method"]
    require(count * len(records) <= 30000000, "Reduce the number of replicates or rows.")
    if method == "Permutation":
        labels, (a, b) = two_groups()
        na = len(a)
        values = np.r_[a, b]
        lo, hi = float(values.min()), float(values.max())
        work = (values - lo) if ((lo > 0.0 and hi <= 2.0 * lo) or (hi < 0.0 and lo >= 2.0 * hi)) else values
        observed = _mean_diff(work[:na], work[na:])
        estimates = []
        for _ in range(count):
            shuffled = rng.permutation(work)
            estimates.append(_mean_diff(shuffled[:na], shuffled[na:]))
        fractional = np.abs(values[values != np.rint(values)]) if len(np.unique(values)) > 2 else ()
        tol = max(1e-12 * abs(observed), float(np.spacing(float(fractional.max()))) if len(fractional) else 0.0)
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
