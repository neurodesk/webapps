"""Check the browser worker sources with native scientific Python. See docs/quality/datascience.md."""

import csv
import io
import json
from pathlib import Path
import unittest
import warnings

import numpy as np
from scipy.stats import ttest_ind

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


class ReferenceTests(unittest.TestCase):
    def setUp(self):
        rng = np.random.default_rng(1729)
        self.x, self.z = rng.normal(size=(2, 80))
        self.y = 3 + self.x - 2 * self.z + rng.normal(size=80)
        self.group = np.arange(80) % 2
        self.data = [["x", "z", "y", "group"]]
        for row in zip(self.x, self.z, self.y, self.group):
            self.data.append(list(map(str, row)))

    def test_coefficients(self):
        result = analyze("multiple-regression", self.data, target="y", features=["x", "z"])
        design = np.column_stack([np.ones(len(self.x)), self.x, self.z])
        coefficients = np.linalg.lstsq(design, self.y, rcond=None)[0]
        np.testing.assert_allclose([r[1] for r in result["details"]["table"]["rows"]], coefficients)

    def test_group_order_and_probability(self):
        stats = analyze("group-comparison", self.data, x="x", group="group")["stats"]
        reference = ttest_ind(self.x[::2], self.x[1::2], equal_var=False)
        self.assertAlmostEqual(stats["Statistic"], reference.statistic)
        self.assertAlmostEqual(stats["Two-sided p"], reference.pvalue)

    def test_auc_includes_half_credit_for_ties(self):
        data = table("response,score\n1,2\n0,1\n1,1\n0,2\n1,3")
        result = analyze("roc-explorer", data, target="response", score="score")
        self.assertAlmostEqual(result["stats"]["ROC AUC"], 4/6)
        self.assertEqual(len(result["rows"]), 4)

    def test_positive_class_requires_a_known_pair_or_an_explicit_label(self):
        data = table("response,score\ncase,2\ncontrol,1\ncontrol,0\ncase,3")
        options = dict(target="response", score="score")
        result = analyze("roc-explorer", data, **options)
        self.assertEqual(result["stats"]["Positive"], "case")
        self.assertEqual(result["stats"]["ROC AUC"], 1)
        self.assertEqual(analyze("roc-explorer", data, positive="control", **options)["stats"]["ROC AUC"], 0)
        with self.assertRaisesRegex(ValueError, "positive class"):
            analyze("roc-explorer", table("response,score\na,1\nb,2"), **options)

    def test_single_linkage_chain(self):
        data = [["a", "b"]] + [[str(i+i*i*0.0001), str(i/2)] for i in range(1000)]
        result = analyze("hierarchical-clustering", data, features=["a", "b"], linkage="Single")
        self.assertEqual(len(result["plot"]["segments"]), 999)
        self.assertEqual(sorted(result["plot"]["labels"]), list(range(1, 1001)))

    def test_spectrum_excludes_the_dc_offset_from_peak_selection(self):
        signal = 100 + np.sin(2*np.pi*np.arange(128)/16)
        data = [["amplitude"]] + [[str(x)] for x in signal]
        self.assertEqual(analyze("signal-explorer", data, column="amplitude")["stats"]["Peak Hz"], 8)
        tiny = [["amplitude"]] + [[str(x * 1e-13)] for x in np.sin(2*np.pi*np.arange(128)/16)]
        self.assertEqual(analyze("signal-explorer", tiny, column="amplitude")["stats"]["Peak Hz"], 8)
        self.assertIsNone(analyze("signal-explorer", data, column="amplitude", low=20, high=30)["stats"]["Peak Hz"])
        large_dc = [["amplitude"]] + [[str(1e6 + x)] for x in np.sin(2*np.pi*np.arange(128)/16)]
        self.assertEqual(analyze("signal-explorer", large_dc, column="amplitude")["stats"]["Peak Hz"], 8)
        self.assertIsNone(analyze("signal-explorer", large_dc, column="amplitude", low=20, high=30)["stats"]["Peak Hz"])
        small_ac_large_dc = [["amplitude"]] + [[str(1e6 + 1e-7 * x)] for x in np.sin(2*np.pi*np.arange(128)/16)]
        self.assertEqual(analyze("signal-explorer", small_ac_large_dc, column="amplitude", low=5, high=10)["stats"]["Peak Hz"], 8)
        self.assertIsNone(analyze("signal-explorer", small_ac_large_dc, column="amplitude", low=20, high=30)["stats"]["Peak Hz"])

    def test_repeated_measures(self):
        data = table("id,visit,y\na,1,2\na,2,4\nb,1,1\nb,2,4\nc,1,3\nc,2,4")
        options = dict(method="Repeated measures", group="visit", column="y", second="id")
        result = analyze("anova", data, **options)
        self.assertAlmostEqual(result["stats"]["First F"], 12)
        with self.assertRaisesRegex(ValueError, "exactly one"):
            analyze("anova", data[:-1], **options)

    def test_rater_labels(self):
        data = table("a,b\nyes,yes\nyes,no\nno,no\nno,no")
        result = analyze("reliability-analysis", data, first="a", second="b", method="Cohen kappa", features=[])
        self.assertAlmostEqual(result["stats"]["Estimate"], 0.5)
        with self.assertRaisesRegex(ValueError, "two numeric"):
            analyze("reliability-analysis", data, method="Cronbach alpha", features=[])

    def test_censoring_and_ties(self):
        data = table("t,event\n1,1\n1,0\n2,0\n3,1")
        result = analyze("survival-analysis", data, time="t", event="event", cox=False)
        np.testing.assert_allclose(result["rows"], [[1, 4, 1, 1, 0.75], [2, 2, 0, 1, 0.75], [3, 1, 1, 0, 0]])
        censor_heavy = [["t", "event"]] + [[str(i), "0"] for i in range(1, 5000)] + [["5000", "1"]]
        heavy = analyze("survival-analysis", censor_heavy, time="t", event="event", cox=False)
        self.assertEqual(heavy["plot"]["points"], [[0, 1.0], [5000.0, 1.0], [5000.0, 0.0]])
        # Downsampled high-event curves must stay strictly horizontal/vertical and preserve large cliffs.
        cliff = [["t", "event"]] + [[str(i), "1"] for i in range(1, 1000)] + [["1000", "1"]] * 1500 + [["1000.5", "0"]] + [[str(i), "1"] for i in range(1001, 2005)]
        down = analyze("survival-analysis", cliff, time="t", event="event", cox=False)
        pts = down["plot"]["points"]
        for a, b in zip(pts, pts[1:]):
            self.assertTrue(a[0] == b[0] or a[1] == b[1], f"Diagonal KM segment {a} -> {b}")
        censor_t, censor_s = down["plot"]["censoring"][0]
        # Right-continuous step value at censor_t is the last point with x <= censor_t.
        curve_at_censor = [p[1] for p in pts if p[0] <= censor_t][-1]
        self.assertLess(abs(curve_at_censor - censor_s), 1e-3)

    def test_mixed_effects_fixed_table_reports_z_p_and_ci(self):
        data = [["g", "x", "y"]] + [[f"G{i % 10}", str(i % 4), str(2 + 1.5 * (i % 4) + (i % 10) * 0.2)] for i in range(40)]
        result = analyze("mixed-effects", data, group="g", x="x", y="y")
        fixed = result["details"]["table"]
        self.assertEqual(fixed["headers"], ["Fixed term", "Estimate", "SE", "z", "p", "Lower 95%", "Upper 95%"])
        self.assertEqual(len(fixed["rows"]), 2)
        self.assertTrue(all(np.isfinite(val) for row in fixed["rows"] for val in row[1:]))

    def test_holdout(self):
        for app in models:
            for task, response in [("Regression", "y"), ("Classification", "group")]:
                with self.subTest(app=app, task=task):
                    options = dict(task=task, target=response, features=["x", "z"])
                    result = analyze(app, self.data, **options)
                    rows = result["rows"]
                    train = set(result["details"]["trainingRecords"])
                    test = {row[0] for row in rows}
                    self.assertFalse(train & test)
                    self.assertEqual(train | test, set(range(1, len(self.data))))
                    self.assertEqual(analyze(app, self.data, **options)["rows"], rows)
                    if task == "Regression":
                        rmse = np.sqrt(np.mean([(actual-predicted)**2 for _, actual, predicted in rows]))
                        self.assertAlmostEqual(result["stats"]["RMSE"], rmse)
                    else:
                        score = np.mean([actual == predicted for _, actual, predicted in rows])
                        self.assertAlmostEqual(result["stats"]["Accuracy"], score)


if __name__ == "__main__":
    unittest.main()
