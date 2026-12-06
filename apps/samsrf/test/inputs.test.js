import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyFile,
  displaySurface,
  emptyInputs,
  inputSpace,
  mergeInputs,
  missingInputs,
  previewHemisphereConflict,
  sameScientificInputs,
  scientificHemisphere,
  sortFiles,
} from "../src/inputs.js";

const file = (name) => ({ name });

test("files of a SamSrf data folder find their slots by name", () => {
  const cases = {
    "lh_uBars1.gii": { slot: "runs" },
    "aps_Bars.mat": { slot: "apertures" },
    "aps_Bars.nii.gz": { slot: "apertures" },
    "bars.gif": { slot: "apertures" },
    "lh.V123.label": { slot: "roi" },
    "lh.V1_seed.label": { slot: "seed" },
    "lh_benson.gii": { slot: "template" },
    "lh.white": { slot: "surfaces", role: "white" },
    "lh.inflated": { slot: "surfaces", role: "inflated" },
    "lh.inflated.gii": { slot: "surfaces", role: "inflated" },
    "lh.midthickness.surf.gii": { slot: "surfaces", role: "mesh" },
    "lh.curv": { slot: "surfaces", role: "curv" },
    "lh.area": { slot: "surfaces", role: "area" },
    "2dGaussian.json": { slot: "model" },
    "lh_pRF_Gaussian_model.json": { slot: "model" },
    "lh_pRF_Gaussian_maps.zip": { slot: "results" },
    "lh_pRF_Gaussian_lossless.bin": { slot: "results" },
    "lh_pRF_Gaussian_r^2.gii": { slot: "results" },
    "lh_pRF_Gaussian_provenance.json": { slot: "results" },
    "hrf_sub01.mat": { slot: "subjectHrf" },
    "HRF_sub01.MAT": { slot: "subjectHrf" },
    "sub01_hrf.mat": { slot: "apertures" },
  };
  for (const [name, expected] of Object.entries(cases)) assert.deepEqual(classifyFile(name), expected, name);
  assert.equal(classifyFile("notes.txt"), null);
});

test("runs keep MATLAB character order and unknown files are reported", () => {
  const { filled, ignored } = sortFiles(["lh_uBars10.gii", "lh_uBars2.gii", "lh_uBars1.gii", "README.md"].map(file));
  assert.deepEqual(filled.runs.map(({ name }) => name), ["lh_uBars1.gii", "lh_uBars10.gii", "lh_uBars2.gii"]);
  assert.deepEqual(ignored, ["README.md"]);
});

test("a later drop replaces only the slots it fills", () => {
  const first = mergeInputs(emptyInputs(), sortFiles(["lh_uBars1.gii", "aps_Bars.mat", "lh.white"].map(file)).filled);
  const second = mergeInputs(first, sortFiles(["lh.inflated", "lh.V123.label"].map(file)).filled);
  assert.equal(second.apertures.name, "aps_Bars.mat");
  assert.equal(second.roi.name, "lh.V123.label");
  assert.deepEqual(Object.keys(second.surfaces), ["white", "inflated"]);
  assert.equal(displaySurface(second.surfaces).name, "lh.inflated", "the inflated surface is drawn when there is one");
});

test("each analysis names what it still needs", () => {
  const inputs = emptyInputs();
  assert.deepEqual(missingInputs("prf", {}, inputs), ["runs", "apertures"]);
  assert.deepEqual(missingInputs("cf", {}, inputs), ["runs", "a template map", "a seed label", "a surface area file"]);
  inputs.runs = [file("lh_uBars1.gii")];
  inputs.apertures = file("aps_Bars.mat");
  assert.deepEqual(missingInputs("rc", {}, inputs), []);
  Object.assign(inputs, { template: file("t.gii"), seed: file("s.label"), surfaces: { area: file("lh.area") } });
  assert.deepEqual(missingInputs("cf", { Smoothing: 2 }, inputs), ["a white surface"], "smoothing needs geodesic distances");
});

test("a model that names a subject HRF fit needs that file, and a folder brings it with the apertures", () => {
  const { filled } = sortFiles(["lh_uBars1.gii", "aps_Bars.mat", "hrf_sub01.mat"].map(file));
  assert.equal(filled.apertures.name, "aps_Bars.mat");
  assert.equal(filled.subjectHrf.name, "hrf_sub01.mat");
  const inputs = mergeInputs(emptyInputs(), { runs: filled.runs, apertures: filled.apertures });
  for (const analysis of ["prf", "rc"]) {
    assert.deepEqual(missingInputs(analysis, { Hrf: "hrf_sub01" }, inputs), ["the subject HRF hrf_sub01.mat"]);
    assert.deepEqual(missingInputs(analysis, { Hrf: "hrf_sub01" }, mergeInputs(inputs, { subjectHrf: filled.subjectHrf })), []);
  }
  assert.deepEqual(missingInputs("rc", { Hrf: "lh_hrf_fits" }, inputs), [], "a vertex-wise HRF map is left to the engine, which refuses it");
  assert.equal(emptyInputs().subjectHrf, null);
});


test("folder drops reject ambiguous single-file inputs before choosing anatomy", () => {
  for (const [names, slot] of [
    [["lh.white", "rh.white"], "white file"],
    [["lh_benson.gii", "rh_benson.gii"], "template map"],
    [["a.label", "b.label"], "ROI mask or label"],
    [["a.json", "b.json"], "model JSON"],
    [["aps_a.mat", "aps_b.mat"], "apertures file"],
    [["lh.V1_seed.label", "lh.V2_seed.label"], "seed label"],
    [["hrf_a.mat", "hrf_b.mat"], "subject HRF fit"],
  ]) {
    assert.throws(() => sortFiles(names.map(file)), { message: `Choose one ${slot}: ${names[0]} and ${names[1]} are ambiguous.` });
  }
  assert.throws(() => sortFiles(["lh_run.gii", "rh_run.gii"].map(file)), /different hemispheres/);
});

test("inputs can switch hemispheres one slot at a time, with Run blocked until consistent", () => {
  const left = mergeInputs(emptyInputs(), sortFiles(["lh_run.gii", "aps.mat", "lh.V123.label"].map(file)).filled);
  const mixed = mergeInputs(left, { runs: [file("rh_run.gii")] });
  assert.equal(mixed.runs[0].name, "rh_run.gii");
  assert.match(missingInputs("prf", {}, mixed).join(", "), /matching hemispheres/);
  const right = mergeInputs(mixed, { roi: file("rh.V123.label") });
  assert.deepEqual(missingInputs("prf", {}, right), []);
});

test("sameScientificInputs distinguishes preview-only surface changes from analysis input changes", () => {
  const base = mergeInputs(emptyInputs(), sortFiles(["lh_run.gii", "aps.mat", "lh_benson.gii", "lh.V1_seed.label", "lh.area"].map(file)).filled);
  const withPreview = mergeInputs(base, { surfaces: { inflated: file("lh.inflated"), curv: file("lh.curv") } });
  assert.equal(sameScientificInputs(base, withPreview, "prf", {}), true);
  assert.equal(sameScientificInputs(base, withPreview, "rc", {}), true);
  assert.equal(sameScientificInputs(base, withPreview, "cf", { Smoothing: 0 }), true);
  const withWhite = mergeInputs(base, { surfaces: { white: file("lh.white") } });
  assert.equal(sameScientificInputs(base, withWhite, "cf", { Smoothing: 0 }), true);
  assert.equal(sameScientificInputs(base, withWhite, "cf", { Smoothing: 2 }), false);
  const withNewArea = mergeInputs(base, { surfaces: { area: file("lh.other.area") } });
  assert.equal(sameScientificInputs(base, withNewArea, "cf", { Smoothing: 0 }), false);
  assert.equal(sameScientificInputs(base, withNewArea, "prf", {}), true);
});

test("preview-only surface hemispheres never block scientific analysis but report a preview conflict", () => {
  const base = mergeInputs(emptyInputs(), sortFiles(["lh_run.gii", "aps.mat"].map(file)).filled);
  const withOppositePreview = mergeInputs(base, { surfaces: { inflated: file("rh.inflated") } });
  assert.deepEqual(missingInputs("prf", {}, withOppositePreview), []);
  assert.equal(scientificHemisphere("prf", {}, withOppositePreview), "lh");
  assert.match(previewHemisphereConflict("lh", file("rh.inflated")), /rh\.inflated is rh, while the analysis is lh/);
  assert.equal(previewHemisphereConflict("lh", file("lh.inflated")), null);
  assert.equal(previewHemisphereConflict("srf", file("rh.inflated")), null);
});

test("folder routing separates runs, output maps with surface words, provenance, and result sidecar models", () => {
  const { filled, ignored } = sortFiles([
    "lh_run_sigma.gii",
    "lh_pRF_white_sigma.gii",
    "lh_pRF_white_lossless.bin",
    "lh_pRF_white_model.json",
    "lh_pRF_white_provenance.json",
    "pRF_Gaussian.json",
  ].map(file));
  assert.deepEqual(ignored, []);
  assert.deepEqual(filled.runs.map((f) => f.name), ["lh_run_sigma.gii"]);
  assert.equal(filled.model?.name, "pRF_Gaussian.json");
  assert.equal(filled.surfaces, undefined);
  assert.deepEqual(
    filled.results.map((f) => f.name).sort(),
    ["lh_pRF_white_lossless.bin", "lh_pRF_white_model.json", "lh_pRF_white_provenance.json", "lh_pRF_white_sigma.gii"],
  );
});

test("volumetric NIfTI header sniffing separates 4D runs, 3D ROI masks, 3D apertures, and output maps", () => {
  const runHeader = {
    dims: [4, 3, 2],
    pixdim: [2, 2, 2],
    affine: [[2, 0, 0, -4], [0, 2, 0, -3], [0, 0, 2, -2], [0, 0, 0, 1]],
  };
  const apHeader = {
    dims: [10, 10, 16],
    pixdim: [1, 1, 1],
    affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
  };
  const run1 = file("sub-01_run-01_bold.nii.gz");
  const run2 = file("sub-01_run-02_bold.nii.gz");
  const unnamedRoi = file("sub-01_region.nii.gz");
  const aps = file("stimulus_frames.nii");
  const niftiInfo = new Map([
    [run1, { kind: "run", header: runHeader }],
    [run2, { kind: "run", header: runHeader }],
    [unnamedRoi, { kind: "volume3d", header: runHeader }],
    [aps, { kind: "volume3d", header: apHeader }],
  ]);

  const { filled, ignored } = sortFiles([run2, aps, unnamedRoi, run1], { niftiInfo });
  assert.deepEqual(ignored, []);
  assert.deepEqual(filled.runs.map((f) => f.name), ["sub-01_run-01_bold.nii.gz", "sub-01_run-02_bold.nii.gz"]);
  assert.equal(filled.roi?.name, "sub-01_region.nii.gz");
  assert.equal(filled.apertures?.name, "stimulus_frames.nii");

  const session = mergeInputs(emptyInputs(), filled);
  assert.equal(inputSpace(session), "volume");
  assert.equal(scientificHemisphere("prf", {}, session), "vol");
  assert.deepEqual(missingInputs("prf", {}, session), []);
  assert.deepEqual(missingInputs("rc", {}, session), []);
  assert.match(missingInputs("cf", {}, session).join(", "), /connective fields require cortical surface/);

  // Mixing GIfTI and NIfTI runs is rejected; mismatched ROI formats are flagged.
  assert.throws(() => sortFiles([file("lh_run.gii"), run1], { niftiInfo }), /Cannot mix volumetric NIfTI runs/);
  assert.match(missingInputs("prf", {}, mergeInputs(session, { roi: file("lh.V1.label") })).join(", "), /3D NIfTI ROI mask/);
  assert.match(
    missingInputs("prf", {}, mergeInputs(emptyInputs(), { runs: [file("lh_run.gii")], roi: unnamedRoi, apertures: file("aps.mat") })).join(", "),
    /FreeSurfer \.label ROI/,
  );

  // Provenance-listed custom 3D NIfTI outputs route straight to results without colliding with apertures/ROI.
  const custom1 = file("vol_pRF_customA.nii");
  const custom2 = file("vol_pRF_customB.nii");
  const prov = file("vol_pRF_provenance.json");
  const customInfo = new Map([
    [custom1, { kind: "volume3d", header: runHeader }],
    [custom2, { kind: "volume3d", header: runHeader }],
  ]);
  const res = sortFiles([custom1, custom2, prov], {
    niftiInfo: customInfo,
    resultFileNames: new Set([custom1.name, custom2.name]),
  });
  assert.deepEqual(res.filled.results.map((f) => f.name).sort(), ["vol_pRF_customA.nii", "vol_pRF_customB.nii", "vol_pRF_provenance.json"]);
  assert.equal(res.filled.apertures, undefined);
  assert.equal(res.filled.roi, undefined);

  // Sniffed 4D NIfTI runs outrank output-suffix names (output maps are always 3D).
  const suffixRun = file("func_x0.nii.gz");
  const suffixMap = file("vol_pRF_x0.nii");
  const mixedSuffix = sortFiles([suffixRun, suffixMap], {
    niftiInfo: new Map([
      [suffixRun, { kind: "run", header: runHeader }],
      [suffixMap, { kind: "volume3d", header: runHeader }],
    ]),
  });
  assert.deepEqual(mixedSuffix.filled.runs.map((f) => f.name), ["func_x0.nii.gz"]);
  assert.deepEqual(mixedSuffix.filled.results.map((f) => f.name), ["vol_pRF_x0.nii"]);
});
