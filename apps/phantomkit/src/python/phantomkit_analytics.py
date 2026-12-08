"""
PhantomKit browser analytics module for Pyodide (numpy + scipy).

Adapted from Australian-Imaging-Service/phantomkit
(commit 22aae4e1df118824ce66e9b4803070d164155763):
  - phantomkit/plotting/maps_ir.py  (inv_rec, _compute_fits_ir)
  - phantomkit/plotting/maps_te.py  (mono_exp, _compute_fits_te)
  - phantomkit/plotting/calibration_plotter.py (_fit_and_invert, estimate_temperature)

Adaptations vs upstream:
  - Enforces positivity bounds (TRF), multi-start initializations (T1: 200/500/1000/2000 ms;
    T2: 20/100/300 ms), and deterministic RNG seed 42 for 200-draw 95% CI bands.
  - Rejects unidentifiable inputs (duplicate acquisition times, flat/non-positive signal,
    or non-finite/rank-deficient covariance).
  - Detects ADC units once per series (<0.1 -> mm^2/s, >100 -> 10^-6 mm^2/s, else 10^-3 mm^2/s).

Accepts a JSON payload of per-vial summary tables and pinned calibration tables,
and returns JSON results. Never touches raw NIfTI image volumes.
"""
from __future__ import annotations

import json
import warnings
from typing import Any

import numpy as np
from scipy.optimize import brentq, curve_fit


def inv_rec(ti: np.ndarray, s0: float, t1: float) -> np.ndarray:
    return np.abs(s0 * (1.0 - 2.0 * np.exp(-ti / t1)))


def mono_exp(te: np.ndarray, s0: float, t2: float) -> np.ndarray:
    return s0 * np.exp(-te / t2)


def calc_r2(y_true: np.ndarray, y_pred: np.ndarray) -> float:
    ss_res = float(np.sum((y_true - y_pred) ** 2))
    ss_tot = float(np.sum((y_true - np.mean(y_true)) ** 2))
    if ss_tot == 0.0:
        return float("nan")
    return 1.0 - (ss_res / ss_tot)


def _finite_or_none(val: Any) -> float | None:
    try:
        f = float(val)
        return f if np.isfinite(f) else None
    except Exception:
        return None


def _validate_fit_inputs(x: np.ndarray, y: np.ndarray, min_distinct: int) -> str | None:
    if len(x) < min_distinct or len(x) != len(y):
        return f"Insufficient points (need >= {min_distinct})."
    if not np.all(np.isfinite(x)) or np.any(x <= 0.0) or not np.all(np.isfinite(y)):
        return "Non-finite acquisition time or signal value."
    distinct = {round(float(v), 6) for v in x}
    if len(distinct) < min_distinct:
        return f"Need at least {min_distinct} distinct acquisition times (found {len(distinct)})."
    y_max = float(np.max(y))
    y_min = float(np.min(y))
    if y_max <= 0.0 or (y_max - y_min) <= 1e-12:
        return "Flat or non-positive signal cannot be fitted."
    return None


def fit_t1_ir(ti_values: list[float], vial_series: list[dict], seed: int = 42) -> list[dict]:
    x = np.asarray(ti_values, dtype=float)
    x_max = float(np.max(x)) if len(x) else 1.0
    x_fit = np.linspace(0.0, x_max, 100)
    rng = np.random.default_rng(seed)
    results = []

    for item in vial_series:
        vial = item["vial"]
        y = np.asarray(item["means"], dtype=float)
        stds = item.get("stds")
        invalid = _validate_fit_inputs(x, y, 3)
        if invalid:
            results.append({"vial": vial, "status": "failed", "reason": invalid})
            continue
        try:
            s0_guess = float(np.max(y)) if np.max(y) > 0 else float(y[-1])
            best = None
            for t1_guess in (200.0, 500.0, 1000.0, 2000.0):
                try:
                    popt, pcov = curve_fit(
                        inv_rec,
                        x,
                        y,
                        p0=(s0_guess, t1_guess),
                        bounds=([0.0, 1.0], [np.inf, np.inf]),
                        maxfev=5000,
                    )
                    cost = float(np.sum((y - inv_rec(x, *popt)) ** 2))
                    if best is None or cost < best[2]:
                        best = (popt, pcov, cost)
                except RuntimeError:
                    continue
            if best is None:
                results.append({"vial": vial, "status": "failed", "reason": "SciPy curve_fit did not converge."})
                continue

            popt, pcov, _ = best
            s0_fit, t1_fit = float(popt[0]), float(popt[1])
            r2 = calc_r2(y, inv_rec(x, *popt))
            if not np.all(np.isfinite(pcov)) or not np.isfinite(t1_fit) or t1_fit <= 0 or not np.isfinite(r2):
                results.append({"vial": vial, "status": "failed", "reason": "Unidentifiable or rank-deficient T1 fit."})
                continue
            t1_se = _finite_or_none(np.sqrt(pcov[1, 1])) if pcov[1, 1] >= 0 else None
            y_fit = inv_rec(x_fit, *popt)
            ci_lower = ci_upper = None
            try:
                samples = rng.multivariate_normal(popt, pcov, 200)
                valid_s = [s for s in samples if s[1] > 1e-3]
                if len(valid_s) >= 10:
                    preds = np.array([inv_rec(x_fit, *s) for s in valid_s])
                    ci_lower = np.percentile(preds, 2.5, axis=0).tolist()
                    ci_upper = np.percentile(preds, 97.5, axis=0).tolist()
            except Exception:
                pass
            results.append({
                "vial": vial,
                "status": "ok",
                "S0": _finite_or_none(s0_fit),
                "T1_ms": _finite_or_none(t1_fit),
                "T1_se_ms": t1_se,
                "R2": _finite_or_none(r2),
                "points": {"x": x.tolist(), "y": y.tolist(), "std": stds},
                "curve": {
                    "xFit": x_fit.tolist(),
                    "yFit": y_fit.tolist(),
                    "ciLower": ci_lower,
                    "ciUpper": ci_upper,
                },
            })
        except Exception as exc:
            results.append({"vial": vial, "status": "failed", "reason": str(exc)})
    return results


def fit_t2_te(te_values: list[float], vial_series: list[dict], seed: int = 42) -> list[dict]:
    x = np.asarray(te_values, dtype=float)
    x_max = float(np.max(x)) if len(x) else 1.0
    x_fit = np.linspace(0.0, x_max, 100)
    rng = np.random.default_rng(seed)
    results = []

    for item in vial_series:
        vial = item["vial"]
        y = np.asarray(item["means"], dtype=float)
        stds = item.get("stds")
        invalid = _validate_fit_inputs(x, y, 2)
        if invalid:
            results.append({"vial": vial, "status": "failed", "reason": invalid})
            continue
        try:
            s0_guess = float(y[0]) if y[0] > 0 else float(np.max(y))
            best = None
            for t2_guess in (20.0, 100.0, 300.0):
                try:
                    popt, pcov = curve_fit(
                        mono_exp,
                        x,
                        y,
                        p0=(s0_guess, t2_guess),
                        bounds=([0.0, 0.5], [np.inf, np.inf]),
                        maxfev=5000,
                    )
                    cost = float(np.sum((y - mono_exp(x, *popt)) ** 2))
                    if best is None or cost < best[2]:
                        best = (popt, pcov, cost)
                except RuntimeError:
                    continue
            if best is None:
                results.append({"vial": vial, "status": "failed", "reason": "SciPy curve_fit did not converge."})
                continue

            popt, pcov, _ = best
            s0_fit, t2_fit = float(popt[0]), float(popt[1])
            r2 = calc_r2(y, mono_exp(x, *popt))
            needs_cov = len(x) > 2
            cov_valid = bool(np.all(np.isfinite(pcov)))
            if (needs_cov and not cov_valid) or not np.isfinite(t2_fit) or t2_fit <= 0 or not np.isfinite(r2):
                results.append({"vial": vial, "status": "failed", "reason": "Unidentifiable or rank-deficient T2 fit."})
                continue
            t2_se = _finite_or_none(np.sqrt(pcov[1, 1])) if (cov_valid and pcov[1, 1] >= 0) else None
            y_fit = mono_exp(x_fit, *popt)
            ci_lower = ci_upper = None
            if cov_valid:
                try:
                    samples = rng.multivariate_normal(popt, pcov, 200)
                    valid_s = [s for s in samples if s[1] > 1e-3]
                    if len(valid_s) >= 10:
                        preds = np.array([mono_exp(x_fit, *s) for s in valid_s])
                        ci_lower = np.percentile(preds, 2.5, axis=0).tolist()
                        ci_upper = np.percentile(preds, 97.5, axis=0).tolist()
                except Exception:
                    pass
            results.append({
                "vial": vial,
                "status": "ok",
                "S0": _finite_or_none(s0_fit),
                "T2_ms": _finite_or_none(t2_fit),
                "T2_se_ms": t2_se,
                "R2": _finite_or_none(r2),
                "points": {"x": x.tolist(), "y": y.tolist(), "std": stds},
                "curve": {
                    "xFit": x_fit.tolist(),
                    "yFit": y_fit.tolist(),
                    "ciLower": ci_lower,
                    "ciUpper": ci_upper,
                },
            })
        except Exception as exc:
            results.append({"vial": vial, "status": "failed", "reason": str(exc)})
    return results


def _best_poly_degree(n: int) -> int:
    if n <= 3:
        return 1
    if n <= 6:
        return 2
    return 3


def _detect_adc_unit(values: list[float]) -> tuple[str, float]:
    positives = sorted(float(v) for v in values if v is not None and np.isfinite(v) and float(v) > 0.0)
    if not positives:
        return ("10^-3 mm^2/s", 1.0)
    mid = positives[len(positives) // 2]
    if mid < 0.1:
        return ("mm^2/s", 1000.0)
    if mid > 100.0:
        return ("10^-6 mm^2/s", 0.001)
    return ("10^-3 mm^2/s", 1.0)


def estimate_temperatures(phantom: str, vial_adc_rows: list[dict], calibration: dict, seed: int = 42) -> dict:
    phantom_cfg = calibration["phantomConfig"].get(phantom, {})
    formulations = calibration["diffusion"]
    vial_map = {}
    for form, vials in phantom_cfg.items():
        if form in formulations:
            for v in vials:
                vial_map[v.upper()] = form

    matched_rows = [
        row for row in vial_adc_rows
        if str(row["vial"]).upper() in vial_map and row.get("mean") is not None and np.isfinite(row["mean"])
    ]
    detected_unit, scale_to_1e3 = _detect_adc_unit([row["mean"] for row in matched_rows])

    estimates = []
    for row in matched_rows:
        vial = str(row["vial"]).upper()
        form = vial_map[vial]
        d_conv = float(row["mean"]) * scale_to_1e3
        pts = [
            (r["temperature"], r["D_val"], r["D_unc"])
            for r in formulations[form]
            if r.get("D_val") is not None and r.get("D_unc") is not None
        ]
        if len(pts) < 2:
            estimates.append({"vial": vial, "formulation": form, "status": "failed", "reason": "Insufficient calibration points."})
            continue
        temps = np.array([p[0] for p in pts], dtype=float)
        vals = np.array([p[1] for p in pts], dtype=float)
        uncs = np.array([p[2] for p in pts], dtype=float)
        degree = _best_poly_degree(len(temps))
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            coeffs = np.polyfit(temps, vals, degree)
        poly = np.poly1d(coeffs)
        residual = float(np.sqrt(np.mean((poly(temps) - vals) ** 2)))
        t_min, t_max = float(temps.min()), float(temps.max())
        cal_vals = [float(poly(t)) for t in temps]
        cal_min, cal_max = min(cal_vals), max(cal_vals)
        margin = 0.1 * (cal_max - cal_min)
        if not (cal_min - margin <= d_conv <= cal_max + margin):
            estimates.append({
                "vial": vial,
                "formulation": form,
                "measured": d_conv,
                "status": "out-of-range",
                "reason": f"Measured ADC {d_conv:.4f} outside calibration range [{cal_min:.4f}, {cal_max:.4f}].",
            })
            continue

        def solve_t(target_val: float, p: np.poly1d) -> float | None:
            lo, hi = t_min - 5.0, t_max + 5.0
            try:
                if (p(lo) - target_val) * (p(hi) - target_val) < 0:
                    return float(brentq(lambda t: p(t) - target_val, lo, hi))
            except Exception:
                return None
            return None

        t_est = solve_t(d_conv, poly)
        if t_est is None:
            estimates.append({"vial": vial, "formulation": form, "measured": d_conv, "status": "failed", "reason": "Root bracket failed."})
            continue

        rng = np.random.default_rng(seed)
        t_samples = []
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            for _ in range(2000):
                vp = vals + rng.normal(0.0, uncs)
                mp = d_conv + rng.normal(0.0, max(residual, 1e-9))
                cp = np.polyfit(temps, vp, degree)
                t2 = solve_t(mp, np.poly1d(cp))
                if t2 is not None:
                    t_samples.append(t2)

        if len(t_samples) < 10:
            estimates.append({"vial": vial, "formulation": form, "measured": d_conv, "status": "failed", "reason": "MC uncertainty failed."})
            continue

        estimates.append({
            "vial": vial,
            "formulation": form,
            "status": "ok",
            "measured": d_conv,
            "temperature": t_est,
            "temp_unc": float(np.std(t_samples)),
            "fit_residual": residual,
            "poly_degree": degree,
            "t_range": [t_min, t_max],
            "coeffs": coeffs.tolist(),
        })

    valid = [e for e in estimates if e["status"] == "ok" and np.isfinite(e["temp_unc"]) and e["temp_unc"] > 0.0]
    consensus = None
    if valid:
        weights = [1.0 / (e["temp_unc"] ** 2) for e in valid]
        w_sum = sum(weights)
        consensus = {
            "weightedMeanC": sum(w * e["temperature"] for w, e in zip(weights, valid)) / w_sum,
            "uncertaintyC": float(np.sqrt(1.0 / w_sum)),
            "nVials": len(valid),
        }

    return {
        "estimates": estimates,
        "consensus": consensus,
        "detectedUnit": detected_unit,
        "scaleTo1e3": scale_to_1e3,
    }


def run_analytics_json(payload_json: str) -> str:
    payload = json.loads(payload_json)
    phantom = payload["phantom"]
    ir = payload.get("ir")
    te = payload.get("te")
    adc = payload.get("adc")
    calibration = payload["calibration"]

    t1_fits = fit_t1_ir(ir["times"], ir["vials"]) if ir and len(ir.get("times", [])) >= 3 else []
    t1_fits_median = (
        fit_t1_ir(ir["times"], [{**v, "means": v.get("medians") or v["means"]} for v in ir["vials"]])
        if ir and len(ir.get("times", [])) >= 3
        else []
    )
    t2_fits = fit_t2_te(te["times"], te["vials"]) if te and len(te.get("times", [])) >= 2 else []
    t2_fits_median = (
        fit_t2_te(te["times"], [{**v, "means": v.get("medians") or v["means"]} for v in te["vials"]])
        if te and len(te.get("times", [])) >= 2
        else []
    )
    temperature = (
        estimate_temperatures(phantom, adc["vials"], calibration)
        if adc and adc.get("vials")
        else {"estimates": [], "consensus": None, "detectedUnit": None, "scaleTo1e3": 1.0}
    )

    return json.dumps({
        "engine": "pyodide-scipy",
        "t1Fits": t1_fits,
        "t1FitsMedian": t1_fits_median,
        "t2Fits": t2_fits,
        "t2FitsMedian": t2_fits_median,
        "temperature": temperature,
    })
