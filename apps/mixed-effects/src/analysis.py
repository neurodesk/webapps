from scipy import optimize, stats as scipy_stats


def _fit_random_intercept_reml(x, y, groups):
    _, inv, counts = np.unique(groups, return_inverse=True, return_counts=True)
    n = len(y)
    n_g = counts.astype(float)
    x_mean = float(np.mean(x))
    x_scale = float(np.std(x))
    z = (x - x_mean) / x_scale

    z_bar = np.bincount(inv, weights=z) / n_g
    y_bar = np.bincount(inv, weights=y) / n_g
    dz = z - z_bar[inv]
    dy = y - y_bar[inv]
    w_zz = float(np.dot(dz, dz))
    w_zy = float(np.dot(dz, dy))
    w_yy = float(np.dot(dy, dy))
    df_resid = n - 2

    def evaluate(theta):
        a = n_g / (1.0 + n_g * theta)
        m00 = float(np.sum(a))
        m01 = float(np.dot(a, z_bar))
        m11 = w_zz + float(np.dot(a, z_bar * z_bar))
        det = m00 * m11 - m01 * m01
        if det <= 0.0 or not np.isfinite(det):
            return None
        b0 = float(np.dot(a, y_bar))
        b1 = w_zy + float(np.dot(a, z_bar * y_bar))
        g0 = (m11 * b0 - m01 * b1) / det
        g1 = (m00 * b1 - m01 * b0) / det
        q_within = max(0.0, w_yy - 2.0 * g1 * w_zy + g1 * g1 * w_zz)
        r_bar = y_bar - g0 - g1 * z_bar
        q_between = float(np.dot(a, r_bar * r_bar))
        q = q_within + q_between
        if q <= 0.0 or not np.isfinite(q):
            return None
        scale = q / df_resid
        neg2ll = float(np.sum(np.log1p(n_g * theta))) + np.log(det) + df_resid * np.log(scale)
        if not np.isfinite(neg2ll):
            return None
        return neg2ll, g0, g1, scale, m00, m01, m11, det, r_bar

    def objective_log(log_theta):
        out = evaluate(float(np.exp(log_theta)))
        return out[0] if out is not None else np.inf

    max_theta = 1e10
    grid_thetas = np.concatenate(([0.0], np.geomspace(1e-10, max_theta, 201)))
    grid_vals = []
    for theta in grid_thetas:
        out = evaluate(float(theta))
        grid_vals.append(out[0] if out is not None else np.inf)
    grid_vals = np.asarray(grid_vals, dtype=float)
    require(np.any(np.isfinite(grid_vals)), "The model did not converge. Check the grouping and predictor.")

    best_idx = int(np.argmin(grid_vals))
    best_theta = float(grid_thetas[best_idx])
    best_val = float(grid_vals[best_idx])

    candidate_indices = {best_idx}
    for idx in range(1, len(grid_thetas) - 1):
        if np.isfinite(grid_vals[idx]) and grid_vals[idx] <= grid_vals[idx - 1] and grid_vals[idx] <= grid_vals[idx + 1]:
            candidate_indices.add(idx)

    for idx in sorted(candidate_indices):
        if idx == 0:
            res = optimize.minimize_scalar(
                lambda t: (evaluate(float(t)) or (np.inf,))[0],
                bounds=(0.0, float(grid_thetas[2])),
                method="bounded",
                options={"xatol": 1e-12},
            )
            if res.fun < best_val:
                best_val = float(res.fun)
                best_theta = float(res.x)
        else:
            lo = np.log(grid_thetas[max(1, idx - 1)])
            hi = np.log(grid_thetas[min(len(grid_thetas) - 1, idx + 1)])
            res = optimize.minimize_scalar(
                objective_log,
                bounds=(lo, hi),
                method="bounded",
                options={"xatol": 1e-12},
            )
            if res.fun < best_val:
                best_val = float(res.fun)
                best_theta = float(np.exp(res.x))

    boundary = evaluate(0.0)
    if boundary is not None and (best_theta <= 1e-10 or boundary[0] <= best_val):
        best_theta = 0.0
        best_fit = boundary
    else:
        best_fit = evaluate(best_theta)
    require(best_fit is not None, "The model did not converge. Check the grouping and predictor.")
    _, g0, g1, scale, m00, m01, m11, det, r_bar = best_fit

    cov_gamma = (scale / det) * np.array([[m11, -m01], [-m01, m00]], dtype=float)
    transform = np.array([[1.0, -x_mean / x_scale], [0.0, 1.0 / x_scale]], dtype=float)
    fe_params = transform @ np.array([g0, g1], dtype=float)
    cov_fe = transform @ cov_gamma @ transform.T
    bse_fe = np.sqrt(np.maximum(np.diag(cov_fe), 0.0))
    require(np.all(bse_fe > 0) and np.all(np.isfinite(bse_fe)), "The model did not converge. Check the grouping and predictor.")

    z_values = fe_params / bse_fe
    p_values = 2.0 * scipy_stats.norm.sf(np.abs(z_values))
    z_crit = float(scipy_stats.norm.ppf(0.975))
    ci = np.column_stack([fe_params - z_crit * bse_fe, fe_params + z_crit * bse_fe])

    random_intercepts = (n_g * best_theta / (1.0 + n_g * best_theta)) * r_bar
    fitted = fe_params[0] + fe_params[1] * x + random_intercepts[inv]
    resid = y - fitted
    group_variance = best_theta * scale
    return dict(
        inv=inv,
        fe_params=fe_params,
        bse_fe=bse_fe,
        z_values=z_values,
        p_values=p_values,
        ci=ci,
        random_intercepts=random_intercepts,
        fitted=fitted,
        resid=resid,
        group_variance=group_variance,
        scale=scale,
        at_boundary=best_theta == 0.0,
        at_upper_bound=best_theta >= 0.99 * max_theta,
    )


def analyze():
    pos, values = complete([p["group"], p["x"], p["y"]], 6, 10000)
    groups = np.array([row[0] for row in values])
    counts = np.unique(groups, return_counts=True)[1]
    require(2 <= len(counts) <= 1000 and np.sum(counts > 1) >= 2, "Include repeated observations in at least two groups.")
    if len(counts) < 5:
        messages.append("Few groups. Treat the estimated group variance with caution.")
    x, y = numeric([row[1:] for row in values]).T
    require(np.ptp(x) > 0, "The predictor must vary.")
    require(np.ptp(y) > 0, "The response must vary.")
    fit = _fit_random_intercept_reml(x, y, groups)
    if fit["at_boundary"]:
        messages.append("Estimated group variance is zero (boundary fit). Random intercepts are zero.")
    elif fit["at_upper_bound"]:
        messages.append("Residual variance is near zero and the variance ratio reached the upper optimization limit. Variance estimates are unreliable.")
    offsets = fit["random_intercepts"]
    inv = fit["inv"]
    rows = [[i+1, g, offsets[gi], value, estimate, value-estimate]
            for i, g, gi, value, estimate in zip(pos, groups, inv, y, fit["fitted"])]
    table = subtable(
        ["Fixed term", "Estimate", "SE", "z", "p", "Lower 95%", "Upper 95%"],
        [[name, beta, se, z, pv, lo, hi] for name, beta, se, z, pv, (lo, hi) in zip(
            ["Intercept", p["x"]], fit["fe_params"], fit["bse_fe"], fit["z_values"], fit["p_values"], fit["ci"])],
    )
    return result(["record", "group", "random_intercept", "observed", "fitted", "residual"], rows,
                  {"Groups": len(counts), "Slope": fit["fe_params"][1], "Group variance": fit["group_variance"], "Residual variance": fit["scale"]},
                  "Conditional fits include the estimated random intercept for each group. REML estimates variance components.",
                  scatter(np.column_stack([fit["fitted"], fit["resid"]]), "Conditional fitted value", "Residual", limits=[0]),
                  table=table)
