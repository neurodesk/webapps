from decimal import Decimal, InvalidOperation


def _parse_decimal(cell):
    try:
        dec = Decimal(cell.strip())
    except InvalidOperation:
        dec = Decimal(repr(float(cell)))
    if not dec.is_finite():
        dec = Decimal(repr(float(cell)))
    if dec.is_zero():
        return Decimal(0)
    if -dec.as_tuple().exponent > 400 or dec.adjusted() > 400:
        dec = Decimal(repr(float(cell)))
    return dec


def _scaled_ints(raw_cells):
    parts = []
    for cell in raw_cells:
        tup = _parse_decimal(cell).as_tuple()
        digits = tup.digits
        exp = tup.exponent
        end = len(digits)
        while end > 0 and digits[end - 1] == 0:
            end -= 1
            exp += 1
        if end == 0:
            parts.append((0, (), 0))
        else:
            parts.append((tup.sign, digits[:end], exp))
    exps = [exp for _, digits, exp in parts if digits]
    min_exp = min(exps) if exps else 0
    ints = []
    for sign, digits, exp in parts:
        if not digits:
            ints.append(0)
            continue
        mag = 0
        for digit in digits:
            mag = mag * 10 + digit
        shift_exp = exp - min_exp
        if shift_exp > 0:
            mag *= 10 ** shift_exp
        ints.append(-mag if sign else mag)
    base = min(ints)
    return [v - base for v in ints], min_exp


def _to_float(num, denom, mult):
    try:
        return (num * mult) / denom
    except OverflowError as error:
        raise ValueError("Undefined result. Check variation, group sizes and numeric ranges.") from error


def analyze():
    rng = np.random.default_rng(p["seed"])
    count = p["repeats"]
    method = p["method"]
    require(count * len(records) <= 30000000, "Reduce the number of replicates or rows.")
    if method == "Permutation":
        labels, (a, b) = two_groups()
        _, raw_pairs = complete([p["group"], p["column"]], 4)
        raw_a = [r[1] for r in raw_pairs if r[0] == labels[0]]
        raw_b = [r[1] for r in raw_pairs if r[0] == labels[1]]
        na, nb = len(raw_a), len(raw_b)
        n = na + nb
        q, min_exp = _scaled_ints(raw_a + raw_b)
        denom = na * nb * (10 ** (-min_exp) if min_exp < 0 else 1)
        mult = 10 ** min_exp if min_exp > 0 else 1
        total = sum(q)
        obs_num = n * sum(q[:na]) - na * total
        observed = _to_float(obs_num, denom, mult)
        obs_abs = abs(obs_num)
        max_q = max(q) if q else 0
        estimates = []
        extreme = 0
        if n * max_q < (1 << 61):
            q_arr = np.array(q, dtype=np.int64)
            total_i = int(total)
            for _ in range(count):
                shuffled = rng.permutation(q_arr)
                num = n * int(shuffled[:na].sum()) - na * total_i
                if abs(num) >= obs_abs:
                    extreme += 1
                estimates.append(_to_float(num, denom, mult))
        else:
            q_arr = np.empty(n, dtype=object)
            q_arr[:] = q
            for _ in range(count):
                shuffled = rng.permutation(q_arr)
                num = n * sum(shuffled[:na]) - na * total
                if abs(num) >= obs_abs:
                    extreme += 1
                estimates.append(_to_float(num, denom, mult))
        prob = (1 + extreme) / (count + 1)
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
