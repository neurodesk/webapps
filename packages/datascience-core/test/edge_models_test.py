"""Regression tests for data science statistical models and edge-case fixes."""

import csv
import io
from itertools import combinations
import json
from math import comb
from pathlib import Path
import unittest
import warnings

import numpy as np
from sklearn.metrics import cohen_kappa_score
from statsmodels.discrete.discrete_model import Logit
from statsmodels.duration.hazard_regression import PHReg
from statsmodels.regression.linear_model import OLS
from statsmodels.regression.mixed_linear_model import MixedLM, MixedLMParams
from statsmodels.tsa.holtwinters import Holt

core = Path(__file__).resolve().parents[1] / "src"
apps = core.parents[2] / "apps"
models = ("decision-trees", "random-forest", "gradient-boosting", "support-vector-machines", "nearest-neighbours")


def analyze(app, table, **settings):
    directory = apps / app
    schema = json.loads((directory / "automation.json").read_text())["operations"]["analyze"]["parameters"]
    parameters = {name: field["default"] for name, field in schema.items() if "default" in field}
    parameters.update(settings)
    payload = {"headers": table[0], "rows": table[1:], "parameters": parameters}
    scope = {"payload": json.dumps(payload)}
    sources = [core / "common.py"]
    if app in models or app == "model-benchmark":
        sources.append(core / "models.py")
    sources.append(directory / "src" / "analysis.py")
    with warnings.catch_warnings():
        for path in sources:
            exec(compile(path.read_text(), str(path), "exec"), scope)
        return json.loads(scope["encode"](scope["analyze"]()))


def table(data):
    return list(csv.reader(io.StringIO(data)))


class EdgeModelsTests(unittest.TestCase):
    def test_mixed_effects_matches_independent_reml_profile_and_avoids_singular_trap(self):
        # Unbalanced groups with large response scale where MixedLM.fit(method=["lbfgs","powell"])
        # frequently stalls far from the REML optimum. Reference: statsmodels MixedLM.loglike.
        rng = np.random.default_rng(2026)
        rows = [["group", "time", "weight"]]
        for g in range(30):
            u_g = rng.normal(0.0, 25.0)
            n_g = 6 + (g % 5)
            for t in range(n_g):
                x = float(t * 2)
                y = 40.0 + 8.5 * x + u_g + rng.normal(0.0, 28.0)
                rows.append([f"G{g}", f"{x:.6f}", f"{y:.6f}"])

        res = analyze("mixed-effects", rows, group="group", x="time", y="weight")
        stats = res["stats"]
        self.assertGreater(stats["Group variance"], 0.0)
        self.assertNotIn("warnings", res["details"])

        # Independent reference: statsmodels MixedLM REML log-likelihood at the reported optimum.
        groups = np.array([r[0] for r in rows[1:]])
        x_arr = np.array([float(r[1]) for r in rows[1:]])
        y_arr = np.array([float(r[2]) for r in rows[1:]])
        design = np.column_stack([np.ones(len(x_arr)), x_arr])
        mlm = MixedLM(y_arr, design, groups)
        mlm.reml = True
        mlm.cov_pen = None
        mlm.fe_pen = None
        fe = np.array([row[1] for row in res["details"]["table"]["rows"]])
        theta = stats["Group variance"] / stats["Residual variance"]

        def reml_ll(th):
            params = MixedLMParams.from_components(fe_params=fe, cov_re=np.array([[th]]))
            return float(mlm.loglike(params, profile_fe=True))

        ll_opt = reml_ll(theta)
        self.assertGreaterEqual(ll_opt, reml_ll(theta * 0.9) - 1e-6)
        self.assertGreaterEqual(ll_opt, reml_ll(theta * 1.1) - 1e-6)
        self.assertGreaterEqual(ll_opt, reml_ll(theta * 10.0) + 1.0)

    def test_mixed_effects_warns_when_residual_variance_hits_upper_limit(self):
        # Exact linear fit with group offsets has zero within-group residual variance, so the
        # variance ratio hits the upper bound and must warn the user.
        rows = [["g", "x", "y"]] + [
            [f"G{i % 10}", str(i % 4), str(2.0 + 2.0 * (i % 4) + (i % 10) * 1.0)] for i in range(40)
        ]
        res = analyze("mixed-effects", rows, group="g", x="x", y="y")
        self.assertIn("warnings", res["details"])
        self.assertRegex(res["details"]["warnings"][0], "upper optimization limit")

    def test_mixed_effects_preserves_within_group_ss_under_steep_slope_and_offset(self):
        # Adding a huge linear slope (1e8 * x) and response offset (1e10) must not cancel the
        # within-group residual sum of squares; variance components are affine-invariant.
        rng = np.random.default_rng(123)
        base_rows = [["g", "x", "y"]]
        steep_rows = [["g", "x", "y"]]
        for g in range(15):
            u_g = rng.normal(0.0, 3.0)
            for t in range(6):
                x = float(t)
                eps = rng.normal(0.0, 1.5)
                base_y = 2.0 * x + u_g + eps
                steep_y = 1e10 + 1e8 * x + u_g + eps
                base_rows.append([f"G{g}", f"{x:.6f}", f"{base_y:.12f}"])
                steep_rows.append([f"G{g}", f"{x:.6f}", f"{steep_y:.12f}"])

        ref = analyze("mixed-effects", base_rows, group="g", x="x", y="y")
        steep = analyze("mixed-effects", steep_rows, group="g", x="x", y="y")
        self.assertNotIn("warnings", steep["details"])
        self.assertAlmostEqual(steep["stats"]["Residual variance"], ref["stats"]["Residual variance"], delta=1e-4)
        self.assertAlmostEqual(steep["stats"]["Group variance"], ref["stats"]["Group variance"], delta=1e-4)
        self.assertAlmostEqual(steep["stats"]["Slope"], 1e8, delta=1.0)

    def test_mixed_effects_preserves_slope_with_tiny_within_group_predictor_noise(self):
        # Group-level predictors with last-digit floating-point noise (nextafter) or ~1e-17
        # within-group perturbation must match the clean group-level fit without cancellation.
        rng = np.random.default_rng(19)
        clean_rows = [["g", "x", "y"]]
        noisy_rows = [["g", "x", "y"]]
        for g in range(10):
            xg = float(np.round(rng.uniform(1.0, 9.0), 1))
            u_g = rng.normal(0.0, 2.0)
            for k in range(5):
                y = 1.5 * xg + u_g + rng.normal(0.0, 1.0)
                xn = float(np.nextafter(xg, 99.0)) if k == 0 else xg
                clean_rows.append([f"G{g}", repr(xg), repr(y)])
                noisy_rows.append([f"G{g}", repr(xn), repr(y)])

        clean = analyze("mixed-effects", clean_rows, group="g", x="x", y="y")
        noisy = analyze("mixed-effects", noisy_rows, group="g", x="x", y="y")
        self.assertAlmostEqual(noisy["stats"]["Slope"], clean["stats"]["Slope"], places=10)
        self.assertAlmostEqual(noisy["stats"]["Residual variance"], clean["stats"]["Residual variance"], places=6)
        self.assertAlmostEqual(noisy["stats"]["Group variance"], clean["stats"]["Group variance"], places=6)

        # Five groups with means [-2,-1,0,1,2], responses 0.25*mean +/- 1, and +/-1e-17 within-group
        # variation in the middle group; exact boundary REML slope is 0.25.
        tiny_rows = [
            ["g", "x", "y"],
            ["G0", "-2.0", "-1.5"], ["G0", "-2.0", "0.5"],
            ["G1", "-1.0", "-1.25"], ["G1", "-1.0", "0.75"],
            ["G2", "-1e-17", "-1.0"], ["G2", "1e-17", "1.0"],
            ["G3", "1.0", "-0.75"], ["G3", "1.0", "1.25"],
            ["G4", "2.0", "-0.5"], ["G4", "2.0", "1.5"],
        ]
        tiny = analyze("mixed-effects", tiny_rows, group="g", x="x", y="y")
        self.assertAlmostEqual(tiny["stats"]["Slope"], 0.25, places=10)
        self.assertAlmostEqual(tiny["stats"]["Residual variance"], 1.25, places=10)
        self.assertAlmostEqual(tiny["stats"]["Group variance"], 0.0, places=10)

    def test_bootstrap_permutation_counts_tied_splits_with_large_offset(self):
        # 4 vs 4 observations around 37.1 where mean difference is 0.1.
        # Exact permutation reference: enumerate all C(8,4)=70 balanced splits.
        data = table(
            "beaver,temp\n"
            "1,37.10\n1,37.15\n1,37.20\n1,37.25\n"
            "2,37.00\n2,37.05\n2,37.10\n2,37.15"
        )
        res = analyze("bootstrap-explorer", data, method="Permutation", column="temp", group="beaver", repeats=2000, seed=42)
        min_possible = 2 / comb(8, 4)
        self.assertGreaterEqual(res["stats"]["Two-sided p"], min_possible)

        vals = np.array([37.10, 37.15, 37.20, 37.25, 37.00, 37.05, 37.10, 37.15])
        obs = abs(vals[:4].mean() - vals[4:].mean())
        extreme = 0
        for idx in combinations(range(8), 4):
            mask = np.zeros(8, dtype=bool)
            mask[list(idx)] = True
            diff = abs(vals[mask].mean() - vals[~mask].mean())
            if diff >= obs - 1e-10:
                extreme += 1
        exact_p = extreme / comb(8, 4)
        self.assertAlmostEqual(res["stats"]["Two-sided p"], exact_p, delta=0.025)

    def test_bootstrap_permutation_is_shift_invariant_under_huge_constant_offset(self):
        # Adding a constant offset (1e13) must not inflate the tie tolerance and force p = 1.
        base = table("group,value\nA,0\nA,1\nA,2\nA,3\nB,10\nB,11\nB,12\nB,13")
        shifted = [["group", "value"]] + [[g, f"{1e13 + float(v):.1f}"] for g, v in base[1:]]
        ref = analyze("bootstrap-explorer", base, method="Permutation", column="value", group="group", repeats=1000, seed=7)
        res = analyze("bootstrap-explorer", shifted, method="Permutation", column="value", group="group", repeats=1000, seed=7)
        self.assertAlmostEqual(res["stats"]["Mean difference"], ref["stats"]["Mean difference"], places=9)
        self.assertAlmostEqual(res["stats"]["Two-sided p"], ref["stats"]["Two-sided p"], places=12)
        self.assertLess(res["stats"]["Two-sided p"], 0.08)

    def test_bootstrap_permutation_handles_cancelling_outliers_and_offset_decimal_steps(self):
        # Cancelling outliers A=[1e15,-1e15,2,2], B=[0,0,0,0] have exact mean difference 1 and
        # 54/70 extreme balanced splits; tolerance must not inflate to count all 70.
        outliers = table("group,value\nA,1e15\nA,-1e15\nA,2\nA,2\nB,0\nB,0\nB,0\nB,0")
        res_out = analyze("bootstrap-explorer", outliers, method="Permutation", column="value", group="group", repeats=3000, seed=11)
        self.assertAlmostEqual(res_out["stats"]["Mean difference"], 1.0, places=12)
        self.assertAlmostEqual(res_out["stats"]["Two-sided p"], 54 / 70, delta=0.03)

        # Decimal steps on a large offset (1e6 + 0.1 * k) carry float64 input rounding; tied
        # splits must still match exact integer enumeration.
        ia = [0, 1, 2, 3, 4]
        ib = [1, 2, 3, 4, 5]
        vals = ia + ib
        total = sum(vals)
        obs_int = abs(sum(ia) - sum(ib))
        exact_extreme = sum(abs(2 * sum(vals[i] for i in idx) - total) >= obs_int for idx in combinations(range(10), 5))
        exact_p = exact_extreme / comb(10, 5)
        offset_rows = [["group", "value"]] + [["A", repr(1e6 + 0.1 * k)] for k in ia] + [["B", repr(1e6 + 0.1 * k)] for k in ib]
        res_off = analyze("bootstrap-explorer", offset_rows, method="Permutation", column="value", group="group", repeats=3000, seed=13)
        self.assertAlmostEqual(res_off["stats"]["Two-sided p"], exact_p, delta=0.03)

        # Equal-mean decimal change scores (e.g. -0.3, 0.1, 0.2) have exact p = 1.0 even when
        # the global mean is 0.
        equal_means = table("group,value\nA,-0.3\nA,0.1\nA,0.2\nB,-0.3\nB,0.1\nB,0.2")
        res_eq = analyze("bootstrap-explorer", equal_means, method="Permutation", column="value", group="group", repeats=1000, seed=17)
        self.assertEqual(res_eq["stats"]["Two-sided p"], 1.0)

        # Exact integers at 1e15 vs 1e15 + 1 (5 vs 5) have exact p = 2/252 = 0.00794;
        # no decimal-storage tolerance should conflate distinct integer splits.
        int15 = [["group", "value"]] + [["A", "1e15"]] * 5 + [["B", repr(1e15 + 1.0)]] * 5
        res_15 = analyze("bootstrap-explorer", int15, method="Permutation", column="value", group="group", repeats=4000, seed=19)
        self.assertAlmostEqual(res_15["stats"]["Mean difference"], -1.0, places=12)
        self.assertAlmostEqual(res_15["stats"]["Two-sided p"], 2 / comb(10, 5), delta=0.006)

        # Unequal groups with cancelling 1e17 terms: exact mean difference is 32/3, not 8.
        unequal_cancel = [["group", "value"], ["A", "1e17"], ["A", "1e17"], ["A", "-199999999999999968"]] + [["B", "0"]] * 4
        res_uc = analyze("bootstrap-explorer", unequal_cancel, method="Permutation", column="value", group="group", repeats=1000, seed=23)
        self.assertAlmostEqual(res_uc["stats"]["Mean difference"], 32.0 / 3.0, places=12)

        # Two-level and three-level Unix timestamps separated by 1 microsecond: exact integer
        # comparison preserves significance without float64 storage-tolerance inflation.
        unix_1us = [["group", "value"]] + [["A", "1700000000"]] * 5 + [["B", "1700000000.000001"]] * 5
        res_us = analyze("bootstrap-explorer", unix_1us, method="Permutation", column="value", group="group", repeats=4000, seed=29)
        self.assertAlmostEqual(res_us["stats"]["Two-sided p"], 2 / comb(10, 5), delta=0.006)

        unix_3val = (
            [["group", "value"]]
            + [["A", "1700000000"]] * 10
            + [["B", "1700000000"]] * 5
            + [["B", "1700000000.000001"]] * 4
            + [["B", "1700000000.000002"]]
        )
        res_3val = analyze("bootstrap-explorer", unix_3val, method="Permutation", column="value", group="group", repeats=6000, seed=31)
        self.assertAlmostEqual(res_3val["stats"]["Mean difference"], -6e-7, places=15)
        self.assertAlmostEqual(res_3val["stats"]["Two-sided p"], 0.03251, delta=0.01)

        # Unequal groups with 3e16 mixed with 1: exact mean difference is 1/3, not 0.
        mixed_3e16 = [["group", "value"], ["A", "0"], ["A", "3e16"], ["A", "1"]] + [["B", "1e16"]] * 4
        res_3e16 = analyze("bootstrap-explorer", mixed_3e16, method="Permutation", column="value", group="group", repeats=1000, seed=37)
        self.assertAlmostEqual(res_3e16["stats"]["Mean difference"], 1.0 / 3.0, places=12)

        # Exact dyadic 0.5-step on 1e15 (5 vs 5): exact p = 2/252, not 1.
        dyadic_15 = [["group", "value"]] + [["A", "1000000000000000.5"]] * 5 + [["B", "1000000000000001"]] * 5
        res_d15 = analyze("bootstrap-explorer", dyadic_15, method="Permutation", column="value", group="group", repeats=4000, seed=41)
        self.assertAlmostEqual(res_d15["stats"]["Mean difference"], -0.5, places=12)
        self.assertAlmostEqual(res_d15["stats"]["Two-sided p"], 2 / comb(10, 5), delta=0.006)

        # Sub-float64 positive decimal within 400-digit scale (1e-324): must not underflow to 0.
        subnormal_dec = [["group", "value"]] + [["A", "0"]] * 5 + [["B", "1e-324"]] * 4 + [["B", "1"]]
        res_sub = analyze("bootstrap-explorer", subnormal_dec, method="Permutation", column="value", group="group", repeats=4000, seed=43)
        self.assertAlmostEqual(res_sub["stats"]["Two-sided p"], 2 / comb(10, 5), delta=0.006)

    def test_survival_median_handles_exact_half_float_product(self):
        # Uncensored n=24 has S(t_12) = 12/24 = 0.5 exactly, which accumulates as 0.5000000000000001
        # in IEEE-754 float64. Reference: lifelines / exact KM definition min{t : S(t) <= 0.5}.
        rows = [["time", "event"]] + [[str(i * 10), "1"] for i in range(1, 25)]
        res = analyze("survival-analysis", rows, time="time", event="event", cox=False)
        self.assertEqual(res["stats"]["Median"], 120.0)

    def test_survival_cox_converges_for_large_scale_predictor(self):
        # Predictor around 263,000 (like platelet counts) previously failed raw score < 1e-4.
        # Reference: statsmodels PHReg on scaled covariate with beta = gamma / scale.
        rng = np.random.default_rng(11)
        n = 120
        x = 263000.0 + 95000.0 * rng.normal(size=n)
        lin = 3e-6 * (x - 263000.0)
        t = rng.exponential(scale=100.0 * np.exp(-lin))
        e = (t < 150.0).astype(int)
        t = np.minimum(t, 150.0)
        rows = [["time", "event", "platelets"]] + [[f"{ti:.6f}", str(ei), f"{xi:.4f}"] for ti, ei, xi in zip(t, e, x)]
        res = analyze("survival-analysis", rows, time="time", event="event", cox=True, covariate="platelets")

        t_csv = np.array([float(r[0]) for r in rows[1:]])
        e_csv = np.array([int(r[1]) for r in rows[1:]])
        x_csv = np.array([float(r[2]) for r in rows[1:]])
        x_std = (x_csv - x_csv.mean()) / x_csv.std()
        ref = PHReg(t_csv, x_std[:, None], status=e_csv, ties="breslow").fit(disp=False)
        expected_hr = float(np.exp(ref.params[0] / x_csv.std()))
        self.assertAlmostEqual(res["stats"]["Hazard ratio"], expected_hr, places=9)
        self.assertAlmostEqual(res["details"]["table"]["rows"][0][4], float(ref.pvalues[0]), places=9)

    def test_multiple_and_logistic_regression_handle_extreme_predictor_scales(self):
        # Predictors differing by 10 orders of magnitude (1e13 vs 2000) are full-rank.
        # Reference: statsmodels OLS and Logit on standardized predictors transformed back.
        rng = np.random.default_rng(7)
        n = 120
        year = np.linspace(1952.0, 2007.0, n)
        gdp = np.exp(rng.uniform(np.log(1e9), np.log(1e13), size=n))
        y = 40.0 + 0.3 * (year - 1952.0) + 2e-12 * gdp + rng.normal(0.0, 2.0, size=n)
        cls = (y > np.median(y)).astype(int)
        rows = [["lifeExp", "high", "gdp", "year"]] + [
            [f"{yi:.6f}", str(ci), f"{gi:.2f}", f"{yr:.4f}"] for yi, ci, gi, yr in zip(y, cls, gdp, year)
        ]

        y_csv = np.array([float(r[0]) for r in rows[1:]])
        cls_csv = np.array([int(r[1]) for r in rows[1:]])
        raw_x = np.column_stack([[float(r[2]) for r in rows[1:]], [float(r[3]) for r in rows[1:]]])
        mu, sd = raw_x.mean(axis=0), raw_x.std(axis=0)
        design_std = np.column_stack([np.ones(n), (raw_x - mu) / sd])

        ols_res = analyze("multiple-regression", rows, target="lifeExp", features=["gdp", "year"])
        ref_ols = OLS(y_csv, design_std).fit()
        self.assertAlmostEqual(ols_res["stats"]["R²"], ref_ols.rsquared, places=10)
        expected_slope_year = ref_ols.params[2] / sd[1]
        self.assertAlmostEqual(ols_res["details"]["table"]["rows"][2][1], expected_slope_year, places=9)

        logit_res = analyze("logistic-regression", rows, target="high", features=["gdp", "year"])
        ref_logit = Logit(cls_csv, design_std).fit(disp=False)
        self.assertAlmostEqual(logit_res["stats"]["Pseudo R²"], ref_logit.prsquared, places=8)
        expected_or_year = float(np.exp(ref_logit.params[2] / sd[1]))
        self.assertAlmostEqual(logit_res["details"]["table"]["rows"][2][2], expected_or_year, places=6)

    def test_multiple_and_logistic_regression_accept_large_offset_low_spread_predictors(self):
        # 1,000 observations equally split at 1e13 and 1e13 + 1 have condition number 1 after
        # standardization and must be accepted both alone and with a second independent predictor.
        rng = np.random.default_rng(29)
        n = 1000
        x1 = np.array([1e13, 1e13 + 1.0] * (n // 2))
        x2 = rng.normal(0.0, 1.0, size=n)
        dx = x1 - 1e13
        y = 3.0 + 2.5 * dx - 0.8 * x2 + rng.normal(0.0, 0.5, size=n)
        prob = 1.0 / (1.0 + np.exp(-(-0.6 + 1.2 * dx - 0.5 * x2)))
        cls = (rng.uniform(size=n) < prob).astype(int)
        rows = [["y", "cls", "x1", "x2"]] + [
            [f"{yi:.6f}", str(ci), f"{v1:.1f}", f"{v2:.6f}"] for yi, ci, v1, v2 in zip(y, cls, x1, x2)
        ]

        ols_one = analyze("multiple-regression", rows, target="y", features=["x1"])
        self.assertAlmostEqual(ols_one["details"]["table"]["rows"][1][1], 2.5, delta=0.15)
        ols_two = analyze("multiple-regression", rows, target="y", features=["x1", "x2"])
        self.assertAlmostEqual(ols_two["details"]["table"]["rows"][1][1], 2.5, delta=0.15)
        self.assertAlmostEqual(ols_two["details"]["table"]["rows"][2][1], -0.8, delta=0.1)

        logit_one = analyze("logistic-regression", rows, target="cls", features=["x1"])
        self.assertGreater(logit_one["details"]["table"]["rows"][1][2], 1.5)
        logit_two = analyze("logistic-regression", rows, target="cls", features=["x1", "x2"])
        self.assertGreater(logit_two["details"]["table"]["rows"][1][2], 1.5)
        self.assertLess(logit_two["details"]["table"]["rows"][2][2], 0.9)

        # Balanced [1e14 + b, t, 12*t + u] has condition number ~24; the unrelated large offset
        # on column 1 must not trigger rejection along the (t, 12*t+u) direction.
        grid = [(bb, tt, uu) for bb in (0.0, 1.0) for tt in (-1.0, 1.0) for uu in (-1.0, 1.0)] * 25
        gb = np.array([g[0] for g in grid])
        gt = np.array([g[1] for g in grid])
        gu = np.array([g[2] for g in grid])
        yg = 1.0 + 0.5 * gb + 2.0 * gt - 0.4 * gu + rng.normal(0.0, 0.2, size=len(grid))
        cg = (rng.uniform(size=len(grid)) < 1.0 / (1.0 + np.exp(-(0.5 * gb + 1.0 * gt - 0.5 * gu)))).astype(int)
        grid_rows = [["y", "cls", "b", "t", "tu"]] + [
            [f"{yi:.6f}", str(ci), repr(float(1e14 + bi)), repr(float(ti)), repr(float(12.0 * ti + ui))]
            for yi, ci, bi, ti, ui in zip(yg, cg, gb, gt, gu)
        ]
        ols_grid = analyze("multiple-regression", grid_rows, target="y", features=["b", "t", "tu"])
        self.assertGreater(ols_grid["stats"]["R²"], 0.95)
        logit_grid = analyze("logistic-regression", grid_rows, target="cls", features=["b", "t", "tu"])
        self.assertGreater(logit_grid["stats"]["Pseudo R²"], 0.1)

        # Constant predictor with float rounding noise (0.3 vs 0.1 + 0.2) must be refused in
        # both apps, while genuinely varying offset predictors (100 +/- 1e-9 in OLS) are accepted.
        noise_rows = [["y", "cls", "const_noise", "tiny_spread", "small_spread"]] + [
            [
                f"{1.0 + 0.5 * (i % 2) + 0.01 * i:.6f}",
                str(1 if (i % 4 in (1, 2)) else 0),
                repr(0.3 if i % 2 == 0 else 0.1 + 0.2),
                repr(100.0 + (1e-9 if i % 2 else -1e-9)),
                repr(100.0 + (0.5 if i % 2 else -0.5)),
            ]
            for i in range(40)
        ]
        for app_id, tgt in (("multiple-regression", "y"), ("logistic-regression", "cls")):
            with self.assertRaisesRegex(Exception, "Remove constant or linearly dependent predictors\\."):
                analyze(app_id, noise_rows, target=tgt, features=["const_noise"])
        ols_tiny = analyze("multiple-regression", noise_rows, target="y", features=["tiny_spread"])
        self.assertEqual(ols_tiny["stats"]["Complete"], 40)
        logit_small = analyze("logistic-regression", noise_rows, target="cls", features=["small_spread"])
        self.assertEqual(logit_small["stats"]["Complete"], 40)

    def test_multiple_and_logistic_regression_reject_collinear_and_accept_scaled_predictors(self):
        # Centring large-offset collinear predictors (Unix seconds vs days, metres vs kilometres,
        # Celsius vs Kelvin, etc.) leaves floating-point noise; both apps must still reject them
        # with the collinearity message while accepting valid polynomial and multi-scale predictors.
        rng = np.random.default_rng(5)
        n = 60
        a, b = rng.normal(size=(2, n))
        yr = np.linspace(1950.0, 2020.0, n).round()
        d = np.sort(rng.integers(0, 1440, n))
        sec = 1.6e9 + d * 60.0
        pr = np.round(rng.uniform(100.0, 101.0, n), 2)
        temp_c = np.round(rng.normal(15.0, 8.0, n), 1)
        gdp = np.exp(rng.uniform(np.log(1e9), np.log(1e13), n))
        y = 1.5 + 0.8 * a - 0.5 * b + rng.normal(0.0, 0.5, size=n)
        cls = (rng.uniform(size=n) < 1.0 / (1.0 + np.exp(-(0.6 * a - 0.4 * b)))).astype(int)

        collinear_sets = {
            "sec_days": [sec, sec / 86400.0],
            "sec_jd": [sec, sec / 86400.0 + 2440587.5],
            "m_km": [5e5 + pr, (5e5 + pr) / 1000.0],
            "C_K": [temp_c, np.round(temp_c + 273.15, 2)],
            "net_gross": [pr, pr * 1.19],
            "total": [temp_c, pr, temp_c + pr],
        }
        valid_ols = {
            "ordinary": [a, b],
            "gdp_year": [gdp, yr],
            "year_sq": [yr, yr ** 2],
            "year_cu": [yr, yr ** 2, yr ** 3],
            "tiny": [a * 1e-9, b],
            "day_and_sec": [sec, b],
            "big_offset": [1e6 + a, 1e6 + b],
        }
        yr_c = yr - 1985.0
        valid_logit = {
            "ordinary": [a, b],
            "gdp_year": [gdp, yr],
            "gdp_small": [gdp, a],
            "year_sq_centered": [yr_c, yr_c ** 2],
            "year_cu_centered": [yr_c, yr_c ** 2, yr_c ** 3],
        }

        def make_table(cols):
            names = [f"x{i}" for i in range(len(cols))]
            header = ["y", "cls", *names]
            body = [
                [repr(float(y[r])), str(int(cls[r])), *[repr(float(c[r])) for c in cols]]
                for r in range(n)
            ]
            return [header, *body], names

        for label, cols in collinear_sets.items():
            tbl, names = make_table(cols)
            for app, target in (("multiple-regression", "y"), ("logistic-regression", "cls")):
                with self.subTest(kind="collinear", app=app, case=label):
                    with self.assertRaisesRegex(ValueError, "Remove constant or linearly dependent predictors."):
                        analyze(app, tbl, target=target, features=names)

        for label, cols in valid_ols.items():
            tbl, names = make_table(cols)
            with self.subTest(kind="valid", app="multiple-regression", case=label):
                res = analyze("multiple-regression", tbl, target="y", features=names)
                self.assertEqual(res["stats"]["Complete"], n)

        for label, cols in valid_logit.items():
            tbl, names = make_table(cols)
            with self.subTest(kind="valid", app="logistic-regression", case=label):
                res = analyze("logistic-regression", tbl, target="cls", features=names)
                self.assertEqual(res["stats"]["Complete"], n)

    def test_reliability_kappa_normalizes_trailing_zero_without_merging_distinct_codes(self):
        # Independent reference: sklearn.metrics.cohen_kappa_score.
        int_data = table("r1,r2\n1,1\n2,2\n3,2\n1,2\n2,1\n3,3\n1,1\n2,3")
        flt_data = table("r1,r2\n1,1.0\n2,2.0\n3,2.0\n1,2.0\n2,1.0\n3,3.0\n1,1.0\n2,3.0")
        expected = float(cohen_kappa_score([1, 2, 3, 1, 2, 3, 1, 2], [1, 2, 2, 2, 1, 3, 1, 3]))
        res_int = analyze("reliability-analysis", int_data, method="Cohen kappa", first="r1", second="r2", features=[])
        res_flt = analyze("reliability-analysis", flt_data, method="Cohen kappa", first="r1", second="r2", features=[])
        self.assertAlmostEqual(res_int["stats"]["Estimate"], expected, places=12)
        self.assertAlmostEqual(res_flt["stats"]["Estimate"], expected, places=12)

        # Mixed integer/float + shared text label ("unsure") still matches 1 with 1.0 and 2 with 2.0.
        mixed = table("r1,r2\n1,1.0\n2,2.0\n1,1.0\n2,2.0\nunsure,unsure")
        res_mixed = analyze("reliability-analysis", mixed, method="Cohen kappa", first="r1", second="r2", features=[])
        self.assertAlmostEqual(res_mixed["stats"]["Estimate"], 1.0, places=12)

        # Non-integer outline codes (1.1 vs 1.10), leading zeros (01 vs 1), and underscores (1_1 vs 11)
        # must remain distinct labels.
        outline = table("r1,r2\n1.1,1.1\n1.1,1.10\n1.2,1.2\n1.2,1.2\n1.10,1.10")
        expected_outline = float(cohen_kappa_score(["1.1", "1.1", "1.2", "1.2", "1.10"], ["1.1", "1.10", "1.2", "1.2", "1.10"]))
        res_outline = analyze("reliability-analysis", outline, method="Cohen kappa", first="r1", second="r2", features=[])
        self.assertAlmostEqual(res_outline["stats"]["Estimate"], expected_outline, places=12)

        padded = table("r1,r2\n01,1\n01,01\n02,02\n02,02")
        res_padded = analyze("reliability-analysis", padded, method="Cohen kappa", first="r1", second="r2", features=[])
        self.assertLess(res_padded["stats"]["Estimate"], 1.0)

        underscore = table("r1,r2\n1_1,11\n2,2\n2,2")
        res_under = analyze("reliability-analysis", underscore, method="Cohen kappa", first="r1", second="r2", features=[])
        self.assertLess(res_under["stats"]["Estimate"], 1.0)

        disjoint = table("r1,r2\nyes,true\nno,false\nyes,false\nno,true")
        res_disjoint = analyze("reliability-analysis", disjoint, method="Cohen kappa", first="r1", second="r2", features=[])
        self.assertIn("warnings", res_disjoint["details"])
        self.assertRegex(res_disjoint["details"]["warnings"][0], "share no matching")

    def test_forecast_holt_converges_on_oscillatory_large_scale_series(self):
        # Cyclic large-scale series (modeled on lynx) where default unscaled Holt fails or stalls.
        # Independent reference: statsmodels Holt fit on standardized series.
        t = np.arange(80, dtype=float)
        y = 1800.0 + 1500.0 * np.sin(2.0 * np.pi * t / 9.6) + 250.0 * np.cos(2.0 * np.pi * t / 4.8)
        rows = [["value"]] + [[f"{v:.4f}"] for v in y]
        res = analyze("forecast-studio", rows, column="value", method="Holt", horizon=6)
        self.assertEqual(len(res["rows"]), 6)
        self.assertTrue(np.isfinite(res["stats"]["Next"]))
        self.assertNotIn("warnings", res["details"])

        y_csv = np.array([float(r[0]) for r in rows[1:]])
        z = (y_csv - y_csv.mean()) / y_csv.std()
        ref = Holt(z, initialization_method="estimated").fit(optimized=True, use_brute=True)
        ref_next = float(y_csv.mean() + y_csv.std() * ref.forecast(1)[0])
        self.assertAlmostEqual(res["stats"]["Next"], ref_next, delta=250.0)

    def test_feature_selection_skips_constant_columns_with_notice_and_refuses_all_constant(self):
        rows = [["target", "a01", "a02", "a03"]] + [
            ["good" if i % 2 == 0 else "bad", str(i), "0", str(i * 0.5)] for i in range(20)
        ]
        res = analyze("feature-selection", rows, target="target", features=["a01", "a02", "a03"])
        self.assertEqual([r[0] for r in res["rows"]], ["a01", "a03"] if res["rows"][0][0] == "a01" else ["a03", "a01"])
        self.assertEqual(res["stats"]["Features"], 2)
        self.assertIn("warnings", res["details"])
        self.assertRegex(res["details"]["warnings"][0], "Skipped constant feature: a02")

        with self.assertRaisesRegex(ValueError, "a02"):
            analyze("feature-selection", rows, target="target", features=["a02"])

    def test_nearest_neighbours_reports_plain_error_when_k_exceeds_training_rows(self):
        rows = [["target", "x", "z"]] + [
            ["A" if i % 2 == 0 else "B", str(i), str(i * 2)] for i in range(20)
        ]
        with self.assertRaisesRegex(ValueError, "Use at most 15 neighbours: this split has 15 training rows"):
            analyze("nearest-neighbours", rows, target="target", features=["x", "z"], neighbours=50, testFraction=0.25)


if __name__ == "__main__":
    unittest.main()
