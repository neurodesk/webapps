import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS, PRESETS, applyMatlabFitSettings, applyModelHrfOverride, buildModel, changeScalingFactor, fineFit, fineFitUnsupportedReason, hrfModel, hrfValue, parseModel, presetsFor, reconcileHookeJeevesSteps, setFineFit, singleUnsupportedReason, withInputNames } from "../src/models.js";

test("the 2D Gaussian example preset is SamSrf's Example_2D_Gaussian_pRF.json", () => {
  const model = withInputNames(buildModel("example-gaussian"), "prf", { apertures: { name: "aps_Bars.mat" } });
  assert.deepEqual(Object.keys(model), ["Name", "Prf_Function", "Param_Names", "Scaled_Param", "Only_Positive", "Scaling_Factor", "TR", "Hrf", "Aperture_File", "Polar_Search_Space", "Param1", "Param2", "Param3"]);
  assert.equal(model.Prf_Function, "@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)");
  assert.equal(model.Scaling_Factor, 9.5);
  assert.equal(model.Aperture_File, "aps_Bars");
  assert.deepEqual([model.Param1.length, model.Param1[0], model.Param1.at(-1)], [36, 0, 350]);
  assert.deepEqual([model.Param2.length, model.Param2[0], model.Param2.at(-1)], [30, 0.5, 15]);
  assert.deepEqual([model.Param3.length, model.Param3[0], model.Param3.at(-1)], [24, 0.5, 12]);
});

test("standard presets scale their search grids by the stimulus radius, as Models/*.m do", () => {
  const unit = buildModel("gaussian", { scalingFactor: 1, tr: 1 });
  const scaled = buildModel("gaussian", { scalingFactor: 10, tr: 1 });
  assert.equal(unit.Param2.length, 29, "2.^(-5:0.2:0.6) has 29 steps");
  assert.equal(unit.Param3.length, 34, "2.^(-5.6:0.2:1) has 34 steps");
  assert.equal(scaled.Param2[0], Number((2 ** -5 * 10).toPrecision(12)));
  assert.deepEqual(scaled.Param1, unit.Param1, "polar angles do not scale");
  assert.deepEqual(buildModel("tuning-circular", { scalingFactor: 10 }).Param2, buildModel("tuning-circular", { scalingFactor: 1 }).Param2);
  assert.equal(buildModel("tuning-circular", { scalingFactor: 10 }).Scaling_Factor, 1);
});

test("every preset belongs to one analysis and the forward models have a grid per parameter", () => {
  assert.deepEqual(presetsFor("cf").map(({ id }) => id), ["example-cf"]);
  for (const preset of presetsFor("prf")) {
    const model = buildModel(preset.id);
    model.Param_Names.forEach((_, index) => assert.ok(model[`Param${index + 1}`].length > 0, `${preset.id} Param${index + 1}`));
    assert.equal(model.Scaled_Param.length, model.Param_Names.length, preset.id);
    if (preset.hookeJeeves) assert.equal(preset.hookeJeeves.length, model.Param_Names.length, preset.id);
  }
  assert.equal(Object.keys(PRESETS).length, 13);
});

test("connective field models name the seed and template files", () => {
  const model = withInputNames(buildModel("example-cf"), "cf", { seed: { name: "lh.V1_seed.label" }, template: { name: "lh_benson.gii" } });
  assert.deepEqual(model, { Name: "CF_Rcp", SeedRoi: "lh.V1_seed", Template: "lh_benson" });
});

test("legacy exports persist in saved model JSON and invalid conventions are rejected", () => {
  for (const preset of Object.values(PRESETS)) {
    const model = buildModel(preset.id, { exportConvention: "samsrfx-10.003" });
    assert.equal(model.Export_Convention, "samsrfx-10.003");
    assert.deepEqual(parseModel(JSON.stringify(model), preset.analysis), model);
    assert.throws(() => parseModel(JSON.stringify({ ...model, Export_Convention: "unknown" }), preset.analysis), /export convention/);
    assert.throws(() => parseModel(JSON.stringify({ ...model, Export_Convention: ["samsrfx-10.003"] }), preset.analysis), /export convention/);
  }
});

test("HRF settings round-trip, including concurrent fitting that JSON cannot write as Infinity", () => {
  for (const value of ["0", "[]", "1", "Inf"]) assert.equal(hrfValue(hrfModel(value)), value);
  assert.equal(JSON.parse(JSON.stringify({ Hrf: hrfModel("Inf") })).Hrf, "Inf");
  assert.equal(buildModel("sumnorm").Hrf, "Inf");
});

test("choosing Hooke-Jeeves adds the preset's step sizes and Nelder-Mead removes them", () => {
  const model = buildModel("dog");
  const hooke = setFineFit(model, "hooke-jeeves", PRESETS.dog);
  assert.deepEqual(hooke.Hooke_Jeeves_Steps, [0.01, 0.01, 0.01, 0.01, 0.02]);
  assert.equal(fineFit(hooke), "hooke-jeeves");
  assert.equal("Hooke_Jeeves_Steps" in setFineFit(hooke, "nelder-mead"), false);
  assert.deepEqual(setFineFit(buildModel("oriented"), "hooke-jeeves", PRESETS.oriented).Hooke_Jeeves_Steps, [0.01, 0.01, 0.01, 0.01, 0.01]);
});

test("the JSON view rejects models SamSrf would reject, with the missing field named", () => {
  assert.throws(() => parseModel("{", "prf"), /not valid/);
  assert.throws(() => parseModel("[]", "prf"), /must be an object/);
  const model = buildModel("gaussian");
  delete model.Param3;
  assert.throws(() => parseModel(JSON.stringify(model), "prf"), /Param3/);
  assert.throws(() => parseModel(JSON.stringify({ Name: "pRF" }), "rc"), /Scaling_Factor/);
  assert.deepEqual(parseModel(JSON.stringify(buildModel("example-cf")), "cf"), buildModel("example-cf"));
});


test("editing a custom model's radius preserves its grids and optimizer steps", () => {
  const custom = { ...buildModel("dog"), Param1: [0, 90], Param2: [1, 3], Hooke_Jeeves_Steps: [1, 2, 3, 4, 5] };
  assert.deepEqual(changeScalingFactor(custom, 12), { ...custom, Scaling_Factor: 12 });
  const preset = buildModel("gaussian");
  const changed = changeScalingFactor(preset, 12, "gaussian");
  assert.deepEqual(changed.Param2, buildModel("gaussian", { scalingFactor: 12 }).Param2);
  assert.equal(changeScalingFactor(buildModel("tuning-circular"), 12, "tuning-circular").Scaling_Factor, 1);
});

test("horizontal tuning keeps the MATLAB GUI's unscaled Mu grid", () => {
  const model = buildModel("tuning-horizontal", { scalingFactor: 10 });
  assert.equal(model.Param1[0], -1.05);
  assert.equal(model.Param1.at(-1), 1.05);
});

test("a custom HRF kernel is not displayed as the de Haas preset", () => {
  assert.equal(hrfValue([0]), "0");
  assert.equal(hrfValue([1]), "1");
  assert.equal(hrfValue([0, 0.5, 1]), "custom");
});

test("an Hrf of hrf_* names a subject HRF fit, which follows the file given for it", () => {
  assert.equal(hrfValue("hrf_custom"), "subject");
  assert.equal(hrfValue("HRF_custom"), "subject");
  assert.equal(hrfValue("lh_hrf_fits"), "vertex", "SamSrf reads other names as vertex-wise HRF maps");
  assert.equal(hrfValue(hrfModel("vertex")), "vertex");
  const given = { apertures: { name: "aps_Bars.mat" }, subjectHrf: { name: "hrf_sub01.mat" } };
  for (const analysis of ["prf", "rc"]) {
    assert.equal(withInputNames({ Name: "pRF", Hrf: "hrf_custom" }, analysis, given).Hrf, "hrf_sub01");
    assert.equal(withInputNames({ Name: "pRF", Hrf: 0 }, analysis, given).Hrf, 0, "a chosen canonical HRF stays chosen");
  }
  assert.deepEqual(withInputNames({ Name: "CF" }, "cf", { ...given, seed: { name: "s.label" }, template: { name: "t.gii" } }), { Name: "CF", SeedRoi: "s", Template: "t" });
  assert.equal(parseModel(JSON.stringify({ ...buildModel("example-gaussian"), Hrf: "hrf_custom" }), "prf").Hrf, "hrf_custom");
});

test("forward precision and CSS conventions survive JSON and radius edits", () => {
  const model = buildModel("gaussian", { dataPrecision: "single", cssConvention: "samsrf" });
  const changed = changeScalingFactor({ ...model, Compressive_Nonlinearity: true }, 12, "gaussian");
  assert.equal(changed.Data_Precision, "single");
  assert.equal(changed.Css_Convention, "samsrf");
  assert.deepEqual(parseModel(JSON.stringify(changed), "prf"), changed);
  assert.throws(() => parseModel(JSON.stringify({ ...model, Data_Precision: "unknown" }), "prf"), /Data_Precision/);
  assert.throws(() => parseModel(JSON.stringify({ ...model, Css_Convention: "unknown" }), "prf"), /Css_Convention/);
});

test("reverse correlation takes single precision for both convex hull and 2D fits", () => {
  const cf = buildModel("example-cf", { dataPrecision: "single" });
  assert.equal(cf.Data_Precision, "single");
  assert.deepEqual(parseModel(JSON.stringify(cf), "cf"), cf);
  assert.deepEqual(parseModel(JSON.stringify({ ...cf, Fit_pRF: -1 }), "cf"), { ...cf, Fit_pRF: -1 });
  assert.throws(() => parseModel(JSON.stringify({ ...cf, Fit_pRF: 1 }), "cf"), /Gaussian fits need double precision/);
  const rc = buildModel("example-revcor", { dataPrecision: "single" });
  assert.equal(rc.Data_Precision, "single");
  assert.deepEqual(parseModel(JSON.stringify(rc), "rc"), rc);
  const rcFit = buildModel("revcor-fit", { dataPrecision: "single" });
  assert.equal(rcFit.Data_Precision, "single");
  assert.deepEqual(parseModel(JSON.stringify(rcFit), "rc"), rcFit);
});


test("arithmetic references round-trip through presets and imported models without CPU selection", () => {
  for (const arithmeticReference of ["current", "matlab-amd", "matlab-intel"]) {
    const model = buildModel("example-gaussian", { arithmeticReference });
    expectReference(model, arithmeticReference);
    assert.deepEqual(parseModel(JSON.stringify(model), "prf"), model);
  }
  const model = buildModel("example-gaussian");
  for (const value of ["auto", "intel", true, null, ["current"]]) {
    assert.throws(() => parseModel(JSON.stringify({ ...model, Arithmetic_Reference: value }), "prf"), /arithmetic reference/);
  }
  assert.doesNotThrow(() => parseModel(JSON.stringify({ ...model, Arithmetic_Reference: "matlab-intel", Data_Precision: "single" }), "prf"));
  assert.doesNotThrow(() => parseModel(JSON.stringify({ ...buildModel("revcor-fit", { dataPrecision: "single" }), Arithmetic_Reference: "matlab-intel" }), "rc"));
  assert.throws(() => parseModel(JSON.stringify({ ...buildModel("example-cf", { dataPrecision: "single" }), Arithmetic_Reference: "matlab-intel", Fit_pRF: 1 }), "cf"), /Gaussian fits need double precision/);
});

function expectReference(model, reference) {
  assert.equal(model.Arithmetic_Reference ?? "current", reference);
}

test("Intel CSS accepts both nonnegative and samsrf conventions", () => {
  const model = { ...buildModel("example-gaussian"), Compressive_Nonlinearity: true, Arithmetic_Reference: "matlab-intel" };
  delete model.Css_Convention;
  for (const Css_Convention of [undefined, "nonnegative", "samsrf"]) {
    assert.doesNotThrow(() => parseModel(JSON.stringify({ ...model, Css_Convention }), "prf"));
  }
  assert.doesNotThrow(() => parseModel(JSON.stringify({ ...model, Compressive_Nonlinearity: [0] }), "prf"));
  assert.doesNotThrow(() => parseModel(JSON.stringify({ ...model, Compressive_Nonlinearity: [1] }), "prf"));
  for (const Arithmetic_Reference of ["current", "matlab-amd"]) {
    assert.doesNotThrow(() => parseModel(JSON.stringify({ ...model, Arithmetic_Reference }), "prf"));
  }
});

test("forward pRF defaults to the standard exponential gaussian preset", () => {
  const forwardPresets = presetsFor("prf");
  assert.equal(forwardPresets[0].id, "gaussian");
  assert.equal(forwardPresets[1].id, "example-gaussian");
  const model = buildModel(forwardPresets[0].id);
  assert.equal(model.Name, "pRF_Gaussian");
  assert.equal(model.Param1.length, 36);
  assert.equal(model.Param2.length, 29);
  assert.equal(model.Param3.length, 34);
  assert.ok(Math.abs(model.Param2[0] - 2 ** -5 * DEFAULT_SETTINGS.scalingFactor) < 1e-9);
  assert.ok(Math.abs(model.Param3[0] - 2 ** -5.6 * DEFAULT_SETTINGS.scalingFactor) < 1e-9);
});

test("applyMatlabFitSettings patches precision and CSS without resetting grids or other fields", () => {
  const custom = {
    ...buildModel("gaussian", { scalingFactor: 8, tr: 2, arithmeticReference: "matlab-amd", exportConvention: "samsrfx-10.003" }),
    Hrf: "Inf",
    Fine_Fit_Threshold: 0.05,
    Hooke_Jeeves_Steps: [0.02, 0.02, 0.02],
    Compressive_Nonlinearity: true,
    Coarse_Fit_Only: true,
  };
  const applied = applyMatlabFitSettings(custom, "prf");
  assert.equal(applied.error, null);
  assert.equal(applied.changed, true);
  assert.equal(applied.model.Data_Precision, "single");
  assert.equal(applied.model.Css_Convention, "samsrf");
  assert.equal(applied.model.Hrf, "Inf");
  assert.equal(applied.model.Fine_Fit_Threshold, 0.05);
  assert.deepEqual(applied.model.Hooke_Jeeves_Steps, [0.02, 0.02, 0.02]);
  assert.equal(applied.model.Coarse_Fit_Only, true);
  assert.equal(applied.model.Arithmetic_Reference, "matlab-amd");
  assert.equal(applied.model.Export_Convention, "samsrfx-10.003");
  assert.deepEqual(applied.model.Param2, custom.Param2);

  // Re-applying when already configured is a no-op so callers do not clear completed results.
  const noop = applyMatlabFitSettings(applied.model, "prf");
  assert.equal(noop.error, null);
  assert.equal(noop.changed, false);
  assert.equal(noop.model, applied.model);

  // Without CSS enabled, Css_Convention is not added.
  const noCss = applyMatlabFitSettings(buildModel("gaussian"), "prf");
  assert.equal(noCss.error, null);
  assert.equal(noCss.changed, true);
  assert.equal(noCss.model.Data_Precision, "single");
  assert.equal(noCss.model.Css_Convention, undefined);

  // Volumetric runs set Data_Precision=single (consistent with #dataPrecision) and note double preprocessing.
  const vol = applyMatlabFitSettings(custom, "prf", { volumetric: true });
  assert.equal(vol.error, null);
  assert.equal(vol.changed, true);
  assert.equal(vol.model.Data_Precision, "single");
  assert.equal(vol.model.Css_Convention, "samsrf");
  assert.ok(vol.notes.some((n) => /volumetric.*double/i.test(n)));
  const volNoop = applyMatlabFitSettings(vol.model, "prf", { volumetric: true });
  assert.equal(volNoop.changed, false);

  // Reverse-correlation 2D fits now support single precision cleanly; CF Gaussian (Fit_pRF = 1) remains refused.
  const rcFit = buildModel("revcor-fit");
  assert.equal(singleUnsupportedReason(rcFit, "rc"), null);
  const rcApplied = applyMatlabFitSettings(rcFit, "rc");
  assert.equal(rcApplied.error, null);
  assert.equal(rcApplied.changed, true);
  assert.equal(rcApplied.model.Data_Precision, "single");

  const cfGauss = { ...buildModel("example-cf"), Fit_pRF: 1 };
  assert.equal(singleUnsupportedReason(cfGauss, "cf"), "Single precision connective fields support Fit_pRF 0 or -1; Gaussian fits need double precision.");
  const cfApplied = applyMatlabFitSettings(cfGauss, "cf");
  assert.equal(cfApplied.error, singleUnsupportedReason(cfGauss, "cf"));
  assert.equal(cfApplied.changed, false);
  assert.equal(cfApplied.model, cfGauss);

  assert.throws(
    () => parseModel(JSON.stringify({ ...buildModel("gaussian"), Name: "../evil" }), "prf"),
    /path separators/i,
  );
  assert.throws(
    () => parseModel(JSON.stringify({ ...buildModel("gaussian"), Name: "foo/bar" }), "prf"),
    /path separators/i,
  );
  assert.throws(
    () => parseModel(JSON.stringify({ ...buildModel("gaussian"), Name: ".hidden" }), "prf"),
    /dot|path separators/i,
  );
});

test("Fine_Fit_Optimizer supports bobyqa and bounded-lm, clears conflicting keys, and enforces conflicts", () => {
  const base = buildModel("gaussian");
  const bobyqa = setFineFit({ ...base, Hooke_Jeeves_Steps: [0.01, 0.01, 0.01], Nelder_Mead_Tolerance: 1e-4 }, "bobyqa", PRESETS.gaussian);
  assert.equal(bobyqa.Fine_Fit_Optimizer, "bobyqa");
  assert.equal("Hooke_Jeeves_Steps" in bobyqa, false);
  assert.equal("Nelder_Mead_Tolerance" in bobyqa, false);
  assert.equal(fineFit(bobyqa), "bobyqa");
  assert.deepEqual(parseModel(JSON.stringify(bobyqa), "prf"), bobyqa);

  const blm = setFineFit(bobyqa, "bounded-lm", PRESETS.gaussian);
  assert.equal(blm.Fine_Fit_Optimizer, "bounded-lm");
  assert.equal(fineFit(blm), "bounded-lm");
  assert.deepEqual(parseModel(JSON.stringify(blm), "prf"), blm);

  const backToHj = setFineFit(blm, "hooke-jeeves", PRESETS.gaussian);
  assert.equal("Fine_Fit_Optimizer" in backToHj, false);
  assert.deepEqual(backToHj.Hooke_Jeeves_Steps, [0.01, 0.01, 0.01]);
  assert.equal(fineFit(backToHj), "hooke-jeeves");

  const backToNm = setFineFit(blm, "nelder-mead", PRESETS.gaussian);
  assert.equal("Fine_Fit_Optimizer" in backToNm, false);
  assert.equal("Hooke_Jeeves_Steps" in backToNm, false);
  assert.equal(fineFit(backToNm), "nelder-mead");

  // Conflicts are rejected in parseModel.
  assert.throws(() => parseModel(JSON.stringify({ ...base, Fine_Fit_Optimizer: "bogus" }), "prf"), /Fine_Fit_Optimizer/);
  assert.throws(() => parseModel(JSON.stringify({ ...base, Fine_Fit_Optimizer: "nelder-mead", Hooke_Jeeves_Steps: [0.01, 0.01, 0.01] }), "prf"), /Hooke_Jeeves_Steps/);
  assert.throws(() => parseModel(JSON.stringify({ ...base, Fine_Fit_Optimizer: "hooke-jeeves" }), "prf"), /Hooke_Jeeves_Steps is missing/);
  assert.throws(() => parseModel(JSON.stringify({ ...base, Fine_Fit_Optimizer: "hooke-jeeves", Hooke_Jeeves_Steps: [0.01, 0.01, 0.01], Nelder_Mead_Tolerance: 1e-4 }), "prf"), /Nelder_Mead_Tolerance/);
  assert.throws(() => parseModel(JSON.stringify({ ...base, Fine_Fit_Optimizer: "bobyqa", Hooke_Jeeves_Steps: [0.01, 0.01, 0.01] }), "prf"), /Hooke_Jeeves_Steps/);
  assert.throws(() => parseModel(JSON.stringify({ ...base, Fine_Fit_Optimizer: "bounded-lm", Nelder_Mead_Tolerance: 1e-4 }), "prf"), /Nelder_Mead_Tolerance/);

  // rc and cf refuse bobyqa and bounded-lm.
  assert.throws(() => parseModel(JSON.stringify({ ...buildModel("revcor-fit"), Fine_Fit_Optimizer: "bobyqa" }), "rc"), /forward pRF/);
  assert.throws(() => parseModel(JSON.stringify({ ...buildModel("example-cf"), Fine_Fit_Optimizer: "bounded-lm" }), "cf"), /forward pRF/);

  // Active Css_Convention: "samsrf" refuses bobyqa and bounded-lm, and applyMatlabFitSettings refuses without mutation.
  const cssBlm = { ...blm, Compressive_Nonlinearity: true };
  assert.equal(fineFitUnsupportedReason(cssBlm, "prf"), null);
  assert.throws(() => parseModel(JSON.stringify({ ...cssBlm, Css_Convention: "samsrf" }), "prf"), /Css_Convention='samsrf'/);
  const refused = applyMatlabFitSettings(cssBlm, "prf");
  assert.ok(refused.error && /Css_Convention='samsrf'/.test(refused.error));
  assert.equal(refused.changed, false);
  assert.equal(refused.model, cssBlm);
});

test("Hooke-Jeeves accepts base (N) or full (N + E) step vectors for CSS and concurrent HRF", () => {
  const css = { ...buildModel("gaussian"), Compressive_Nonlinearity: true };
  assert.doesNotThrow(() => parseModel(JSON.stringify({ ...css, Hooke_Jeeves_Steps: [0.01, 0.01, 0.01] }), "prf"));
  assert.doesNotThrow(() => parseModel(JSON.stringify({ ...css, Hooke_Jeeves_Steps: [0.01, 0.01, 0.01, 0.05] }), "prf"));
  assert.throws(() => parseModel(JSON.stringify({ ...css, Hooke_Jeeves_Steps: [0.01, 0.01] }), "prf"), /expected 3 \(base\) or 4/);

  const cssHrf = { ...css, Hrf: "Inf" };
  assert.doesNotThrow(() => parseModel(JSON.stringify({ ...cssHrf, Hooke_Jeeves_Steps: [0.01, 0.01, 0.01] }), "prf"));
  assert.doesNotThrow(() => parseModel(JSON.stringify({ ...cssHrf, Hooke_Jeeves_Steps: [0.01, 0.01, 0.01, 0.1, 0.5, 1.0, 0.25, 0.25, 0.5] }), "prf"));
  assert.throws(() => parseModel(JSON.stringify({ ...cssHrf, Hooke_Jeeves_Steps: [0.01, 0.01, 0.01, 0.1] }), "prf"), /expected 3 \(base\) or 9/);
  assert.throws(() => parseModel(JSON.stringify({ ...cssHrf, Hooke_Jeeves_Steps: [0.01, -0.01, 0.01] }), "prf"), /non-negative/);

  // Reconciling trims stale full-length steps back to base length when Hrf switches off "Inf",
  // and retains the CSS Exponent step when only the 5 HRF dimensions are removed.
  const fullHrf = { ...buildModel("gaussian"), Hrf: "Inf", Hooke_Jeeves_Steps: [0.02, 0.02, 0.02, 0.5, 1.0, 0.25, 0.25, 0.5] };
  const switched = reconcileHookeJeevesSteps({ ...fullHrf, Hrf: 0 });
  assert.deepEqual(switched.Hooke_Jeeves_Steps, [0.02, 0.02, 0.02]);

  const fullCssHrf = { ...buildModel("gaussian"), Compressive_Nonlinearity: true, Hrf: "Inf", Hooke_Jeeves_Steps: [0.02, 0.02, 0.02, 0.07, 0.5, 1.0, 0.25, 0.25, 0.5] };
  const switchedCss = reconcileHookeJeevesSteps({ ...fullCssHrf, Hrf: "hrf_sub01" });
  assert.deepEqual(switchedCss.Hooke_Jeeves_Steps, [0.02, 0.02, 0.02, 0.07]);

  // applyModelHrfOverride handles all 4 automation HRF override cases cleanly:
  // 1) Valid 4-step CSS Hrf=0 -> Hrf="Inf" reconciles to base 3 steps.
  const css4 = { ...buildModel("gaussian"), Compressive_Nonlinearity: true, Hrf: 0, Hooke_Jeeves_Steps: [0.02, 0.02, 0.02, 0.07] };
  const css4Over = parseModel(applyModelHrfOverride(JSON.stringify(css4), css4, "prf", "Inf"), "prf");
  assert.equal(css4Over.Hrf, "Inf");
  assert.deepEqual(css4Over.Hooke_Jeeves_Steps, [0.02, 0.02, 0.02]);
  // 2) Pre-expanded 8-step Hrf=0 -> Hrf="Inf" passes verbatim.
  const pre8 = { ...buildModel("gaussian"), Hrf: 0, Hooke_Jeeves_Steps: [0.02, 0.02, 0.02, 0.5, 1.0, 0.25, 0.25, 0.5] };
  const pre8Over = parseModel(applyModelHrfOverride(JSON.stringify(pre8), pre8, "prf", "Inf"), "prf");
  assert.equal(pre8Over.Hrf, "Inf");
  assert.equal(pre8Over.Hooke_Jeeves_Steps.length, 8);
  // 3) Valid 9-step CSS+HRF -> Hrf=0 retains CSS step (4 steps).
  const css9Over = parseModel(applyModelHrfOverride(JSON.stringify(fullCssHrf), fullCssHrf, "prf", 0), "prf");
  assert.equal(css9Over.Hrf, 0);
  assert.deepEqual(css9Over.Hooke_Jeeves_Steps, [0.02, 0.02, 0.02, 0.07]);
  // 4) Invalid 4-step non-CSS Hrf=0 -> Hrf="Inf" still fails validation.
  const bad4 = { ...buildModel("gaussian"), Hrf: 0, Hooke_Jeeves_Steps: [0.02, 0.02, 0.02, 0.1] };
  assert.throws(() => parseModel(applyModelHrfOverride(JSON.stringify(bad4), bad4, "prf", "Inf"), "prf"), /expected 3 \(base\) or 8/);

  // Parity edge cases with Rust model.rs: null keys, trimmed Fine_Fit_Optimizer, [0] CSS flag, scalar/boolean HJ steps.
  const base = buildModel("gaussian");
  assert.throws(() => parseModel(JSON.stringify({ ...base, Fine_Fit_Optimizer: "bobyqa", Hooke_Jeeves_Steps: null }), "prf"), /Hooke_Jeeves_Steps/);
  assert.throws(() => parseModel(JSON.stringify({ ...base, Fine_Fit_Optimizer: "bounded-lm", Nelder_Mead_Tolerance: null }), "prf"), /Nelder_Mead_Tolerance/);
  assert.throws(() => parseModel(JSON.stringify({ ...base, Nelder_Mead_Tolerance: null }), "prf"), /Nelder_Mead_Tolerance/);
  assert.throws(() => parseModel(JSON.stringify({ ...base, Fine_Fit_Optimizer: "nelder-mead", Nelder_Mead_Tolerance: null }), "prf"), /Nelder_Mead_Tolerance/);
  assert.throws(() => parseModel(JSON.stringify({ ...base, Fine_Fit_Optimizer: "bobyqa", Compressive_Nonlinearity: null }), "prf"), /Compressive_Nonlinearity/);
  assert.throws(() => parseModel(JSON.stringify({ ...base, Fine_Fit_Optimizer: null }), "prf"), /Fine_Fit_Optimizer/);
  assert.doesNotThrow(() => parseModel(JSON.stringify({ ...base, Fine_Fit_Optimizer: " bobyqa " }), "prf"));
  assert.equal(fineFit({ ...base, Fine_Fit_Optimizer: " bobyqa " }), "bobyqa");
  assert.doesNotThrow(() => parseModel(JSON.stringify({ ...base, Fine_Fit_Optimizer: "bobyqa", Compressive_Nonlinearity: [0], Css_Convention: "samsrf" }), "prf"));
  assert.doesNotThrow(() => parseModel(JSON.stringify({ ...base, Hooke_Jeeves_Steps: [true, 0.01, false] }), "prf"));
  assert.equal(fineFit({ ...base, Param_Names: ["Mu"], Hooke_Jeeves_Steps: 0.01 }), "hooke-jeeves");
  assert.equal(fineFit({ ...base, Param_Names: ["Mu"], Hooke_Jeeves_Steps: true }), "hooke-jeeves");

  // applyMatlabFitSettings notes web-extension status for Hooke-Jeeves + CSS/HRF without refusing.
  const hjCss = applyMatlabFitSettings({ ...cssHrf, Hooke_Jeeves_Steps: [0.01, 0.01, 0.01] }, "prf");
  assert.equal(hjCss.error, null);
  assert.ok(hjCss.notes.some((n) => /web extension/i.test(n)));
});

test("divisive normalisation preset, parseModel refusals, and MATLAB settings note", () => {
  const dn = buildModel("divnorm", { scalingFactor: 9.5, tr: 1 });
  assert.equal(dn.Name, "pRF_DivNorm");
  assert.equal(dn.Divisive_Normalisation, true);
  assert.equal(dn.Prf_Function, "@(P,ApWidth)prf_gaussian_rf_2sigma(P(1),P(2),P(3),P(4),ApWidth)");
  assert.deepEqual(dn.Param_Names, ["x0", "y0", "Centre", "Surround", "Delta", "NormConst"]);
  assert.deepEqual(dn.Scaled_Param, [1, 1, 1, 1, 0, 0]);
  assert.deepEqual(dn.Only_Positive, [0, 0, 1, 1, 0, 1]);
  assert.equal(dn.Hrf, 0);
  assert.deepEqual(dn.Param5, [0, 0.5]);
  assert.deepEqual(dn.Param6, [10, 100, 1000]);
  const totalGrid = [1, 2, 3, 4, 5, 6].reduce((acc, idx) => acc * dn[`Param${idx}`].length, 1);
  assert.equal(totalGrid, 28800);
  assert.deepEqual(setFineFit(dn, "hooke-jeeves", PRESETS.divnorm).Hooke_Jeeves_Steps, [0.01, 0.01, 0.01, 0.01, 0.02, 10]);
  assert.deepEqual(parseModel(JSON.stringify(dn), "prf"), dn);

  // Refusals mirror Rust model.rs 1:1.
  assert.throws(() => parseModel(JSON.stringify({ ...dn, Divisive_Normalisation: null }), "prf"), /Divisive_Normalisation/);
  assert.throws(() => parseModel(JSON.stringify({ ...dn, Aperture_Mean_Response: null }), "prf"), /Aperture_Mean_Response/);
  assert.throws(() => parseModel(JSON.stringify({ ...dn, Compressive_Nonlinearity: true }), "prf"), /Compressive_Nonlinearity/);
  assert.throws(() => parseModel(JSON.stringify({ ...dn, Aperture_Mean_Response: true }), "prf"), /Aperture_Mean_Response/);
  assert.throws(() => parseModel(JSON.stringify({ ...dn, Param_Names: ["Delta", "NormConst"], Scaled_Param: [0, 0], Only_Positive: [0, 1] }), "prf"), /at least 3/);
  assert.throws(() => parseModel(JSON.stringify({ ...dn, Scaled_Param: [1, 1, 1, 1, 1, 0] }), "prf"), /Scaled_Param/);
  assert.throws(() => parseModel(JSON.stringify({ ...dn, Scaled_Param: [1, 1, 1, 1, 0, 1] }), "prf"), /Scaled_Param/);
  assert.throws(() => parseModel(JSON.stringify({ ...dn, Only_Positive: [0, 0, 1, 1, -1, 1] }), "prf"), /Delta.*Only_Positive/);
  assert.throws(() => parseModel(JSON.stringify({ ...dn, Only_Positive: [0, 0, 1, 1, 0, 0] }), "prf"), /Only_Positive/);
  assert.throws(() => parseModel(JSON.stringify({ ...dn, Only_Positive: [0, 0, 1, 1, 0, -1] }), "prf"), /Only_Positive/);

  // applyMatlabFitSettings allows single precision on DN and notes no MATLAB reference.
  const matlabDn = applyMatlabFitSettings(dn, "prf");
  assert.equal(matlabDn.error, null);
  assert.equal(matlabDn.model.Data_Precision, "single");
  assert.ok(matlabDn.notes.some((n) => /no MATLAB reference/i.test(n)));
});
