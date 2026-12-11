import { test } from "node:test";
import assert from "node:assert/strict";
import { buildModel } from "../src/models.js";
import { classifyFile, emptyInputs, missingInputs, sameScientificInputs } from "../src/inputs.js";
import { isOutputMapName } from "../src/results.js";
import {
  describeSeedSource,
  describeVertexHrf,
  hasVertexHrfRows,
  reconcileSeedMapping,
  safeVertexHrfModelName,
  seedMappingProblems,
  snapshotFromResult,
} from "../src/seeds.js";
import { runAnalysis } from "../src/pool.js";
import { buildSeedMatrix, extractVertexHrfMaps, hrf, predictTimecourse, prfProfile, readApertures, readLossless, VERTEX_HRF_PARAMS } from "@neurodesk/samsrf/node";
import * as engine from "../src/engine.js";
import { giftiRun, matFile } from "../../../packages/samsrf/test/fixtures.js";

function fakeWorker() {
  let job = null;
  const worker = {
    terminated: false,
    terminate() { this.terminated = true; },
    postMessage(message) {
      queueMicrotask(async () => {
        const send = (data) => !worker.terminated && worker.onmessage({ data });
        try {
          let value;
          if (message.type === "prepare") value = job = await engine.createJob(message.inputs);
          if (message.type === "job") job = message.job;
          if (message.type === "run") value = await engine.runShard(job, message.start, message.end, (done) => send({ type: "progress", done }));
          if (message.type === "merge") value = await engine.mergeShards(job, message.shards);
          send({ type: "done", value });
        } catch (error) {
          send({ type: "error", message: error.message });
        }
      });
    },
  };
  return worker;
}

test("snapshotFromResult decouples last-completed results from later mutations and detects HRF rows", () => {
  const data = Float64Array.of(0.8, 0.9, 1.0, -1.0, 6.0, 5.5, 16.0, 15.0, 1.0, 1.1, 1.0, 1.2, 6.0, 5.0);
  const snap = snapshotFromResult({
    outName: "lh_pRF_Gaussian_Hrf",
    space: "surface",
    hemisphere: "lh",
    nvertLh: null,
    vertexCount: 2,
    mapsPrecision: "float64",
    merged: {
      maps: { values: ["R^2", "x0", "RLat", "ULat", "RDisp", "UDisp", "AmpRat"], vertices: 2, data },
      imaginary: null,
    },
  });
  assert.equal(snap.label, "lh_pRF_Gaussian_Hrf");
  assert.equal(hasVertexHrfRows(snap), true);
  data[0] = 0;
  assert.equal(snap.maps.get("R^2")[0], 0.8, "snapshot keeps an independent copy");
  assert.equal(safeVertexHrfModelName("hrf_custom"), "maps_hrf_custom");
  assert.equal(safeVertexHrfModelName("Inf"), "vertex_hrf");
  assert.equal(safeVertexHrfModelName("Infinity"), "vertex_hrf");
  assert.equal(safeVertexHrfModelName("lh_pRF_Hrf"), "lh_pRF_Hrf");
  assert.ok(describeSeedSource(snap).length <= 90);
  assert.ok(describeVertexHrf(extractVertexHrfMaps(snap)).length <= 90);
});

test("reconcileSeedMapping and missingInputs gate complex models and Coarse_Fit_Only cleanly", () => {
  const dog = buildModel("dog");
  const prior = {
    label: "lh_pRF_Gaussian",
    space: "surface",
    hemisphere: "lh",
    nvertLh: null,
    vertices: 4,
    values: ["R^2", "x0", "y0", "Sigma"],
    data: new Float64Array(16),
    maps: new Map([
      ["R^2", Float64Array.of(0.8, 0.9, 0.7, 0)],
      ["x0", Float64Array.of(1, 2, 3, 0)],
      ["y0", Float64Array.of(-1, 0, 1, 0)],
      ["Sigma", Float64Array.of(1.5, 2.0, 1.2, 0)],
    ]),
  };
  const mapping = reconcileSeedMapping(dog, prior, {}, new Map());
  assert.deepEqual(mapping.Centre, { mode: "source", source: "Sigma", scale: Math.SQRT2 });
  assert.deepEqual(mapping.Surround, { mode: "source", source: "Sigma", scale: 2 });
  assert.deepEqual(mapping.Delta, { mode: "constant", value: 0.5 });
  assert.deepEqual(seedMappingProblems(dog, prior, mapping), []);

  const readyInputs = {
    ...emptyInputs(),
    runs: [{ name: "lh_run.gii" }],
    apertures: { name: "aps.mat" },
    seedSource: prior,
    seedMapping: mapping,
  };
  assert.deepEqual(missingInputs("prf", dog, readyInputs), []);
  assert.deepEqual(
    missingInputs("prf", { ...dog, Coarse_Fit_Only: true }, readyInputs),
    ["Coarse fit only turned off (cannot combine with fine-fit seeds)"],
  );

  const unsetMapping = { ...mapping, Delta: { mode: "unset" } };
  const unsetInputs = { ...readyInputs, seedMapping: unsetMapping };
  assert.deepEqual(seedMappingProblems(dog, prior, unsetMapping), ["seed values for Delta"]);
  assert.deepEqual(missingInputs("prf", dog, unsetInputs), ["seed values for Delta"]);
  assert.equal(sameScientificInputs(unsetInputs, readyInputs, "prf", dog), false);

  // Automatic DoG Delta=0.5 does not leak when switching to a custom model with Delta,
  // or when editing Prf_Function so Delta no longer maps directly to prf_dog_rf,
  // while an explicit user choice or explicit clear is preserved across model edits (e.g. TR).
  const customWithDelta = { ...dog, Name: "Custom_Delta", Param_Names: ["x0", "y0", "Sigma", "Delta"] };
  const switchedAuto = reconcileSeedMapping(customWithDelta, prior, mapping, new Map());
  assert.deepEqual(switchedAuto.Delta, { mode: "unset" });
  assert.deepEqual(seedMappingProblems(customWithDelta, prior, switchedAuto), ["seed values for Delta"]);
  const backToDog = reconcileSeedMapping(dog, prior, switchedAuto, new Map());
  assert.deepEqual(backToDog.Delta, { mode: "constant", value: 0.5 });

  const squaredDeltaDog = { ...dog, Prf_Function: "@(P,ApWidth)prf_dog_rf(P(1),P(2),P(3),P(4),P(5)^2,ApWidth)" };
  const editedPrfAuto = reconcileSeedMapping(squaredDeltaDog, prior, mapping, new Map());
  assert.deepEqual(editedPrfAuto.Delta, { mode: "unset" });
  assert.deepEqual(seedMappingProblems(squaredDeltaDog, prior, editedPrfAuto), ["seed values for Delta"]);
  assert.deepEqual(missingInputs("prf", squaredDeltaDog, { ...readyInputs, seedMapping: editedPrfAuto }), ["seed values for Delta"]);

  const afterTrEdit = reconcileSeedMapping({ ...dog, TR: 2 }, prior, unsetMapping, new Map());
  assert.deepEqual(afterTrEdit.Delta, { mode: "unset" });
  assert.deepEqual(seedMappingProblems(dog, prior, afterTrEdit), ["seed values for Delta"]);

  const explicitDelta = { ...mapping, Delta: { mode: "constant", value: 0.7 } };
  const switchedExplicit = reconcileSeedMapping(customWithDelta, prior, explicitDelta, new Map());
  assert.deepEqual(switchedExplicit.Delta, { mode: "constant", value: 0.7 });
});

test("engine pool runs seeded fine fit and vertex-wise HRF and persists lossless v2", async () => {
  const volumes = 60;
  const pixel = (p) => Float64Array.from({ length: volumes }, (_, n) => Number((n + 3 * p) % 8 < 2));
  const frames = Array.from({ length: volumes }, (_, n) => [0, 1, 2, 3].map((p) => pixel(p)[n])).flat();
  const apMat = matFile({ ApFrm: { dims: [2, 2, volumes], data: frames } });
  const ap = readApertures(apMat, "mat");
  const xy = ap.scaledXy(1);
  const p0 = [5.0, 14.0, 1.0, 1.0, 5.0];
  const p1 = [7.5, 17.5, 1.3, 1.2, 7.0];
  const c0 = hrf.convolve(predictTimecourse(prfProfile("prf_gaussian_rf", [-0.5, 0.5, 0.5], xy), ap), hrf.doublegamma(1, p0));
  const c1 = hrf.convolve(predictTimecourse(prfProfile("prf_gaussian_rf", [0.5, -0.5, 0.6], xy), ap), hrf.doublegamma(1, p1));
  ap.free();

  const runFile = { name: "lh_run.gii", bytes: new Uint8Array(giftiRun([Array.from(c0), Array.from(c1)])) };
  const apFile = { name: "aps.mat", bytes: new Uint8Array(apMat) };
  const vertexHrf = {
    values: [...VERTEX_HRF_PARAMS],
    vertices: 2,
    label: "lh_hrf_fits",
    space: "surface",
    hemisphere: "lh",
    nvertLh: null,
    volume: null,
    sources: ["lh_hrf_fits"],
    data: Float64Array.from([p0[0], p1[0], p0[1], p1[1], p0[2], p1[2], p0[3], p1[3], p0[4], p1[4]]),
  };
  const model = {
    ...buildModel("example-gaussian"),
    Name: "SeededHrf",
    Hrf: "lh_hrf_fits",
    TR: 1,
    Scaling_Factor: 1,
    Polar_Search_Space: false,
    Param1: [-0.5, 0.5],
    Param2: [-0.5, 0.5],
    Param3: [0.5],
    Fine_Fit_Threshold: 0.01,
  };
  const seedSource = {
    label: "lh_prior",
    space: "surface",
    hemisphere: "lh",
    nvertLh: null,
    vertices: 2,
    values: ["R^2", "x0", "y0", "Sigma"],
    data: Float64Array.of(0.9, 0.9, -0.45, 0.45, 0.45, -0.45, 0.5, 0.6),
    maps: new Map([
      ["R^2", Float64Array.of(0.9, 0.9)],
      ["x0", Float64Array.of(-0.45, 0.45)],
      ["y0", Float64Array.of(0.45, -0.45)],
      ["Sigma", Float64Array.of(0.5, 0.6)],
    ]),
  };
  const seedFineFit = buildSeedMatrix(model, seedSource, reconcileSeedMapping(model, seedSource));
  const result = await runAnalysis({
    analysis: "prf",
    model,
    runs: [runFile],
    apertures: apFile,
    roi: null,
    surfaces: {},
    template: null,
    seed: null,
    subjectHrf: null,
    vertexHrf,
    seedFineFit,
    seedMeta: { source: seedSource.label, geometry: seedSource, provenance: { source: seedSource.label, rows: seedFineFit.values } },
    normalise: false,
    average: true,
  }, { workers: 2, createWorker: fakeWorker });

  const r2 = result.maps.find(({ name }) => name === "R^2").values;
  assert.ok(r2[0] > 0.99 && r2[1] > 0.99, `expected near-1 R^2, got ${r2[0]}, ${r2[1]}`);
  const lossless = readLossless(result.lossless.bytes);
  assert.ok(lossless.vertexHrf, "lossless v2 stores vertexHrf");
  assert.deepEqual(lossless.vertexHrf.values, [...VERTEX_HRF_PARAMS]);
  assert.ok(result.seedFineFit);
  assert.ok(result.vertexHrf);
});

test("reconcileSeedMapping seeds divisive normalisation from Gaussian and DoG without leaking auto constants", () => {
  const dn = buildModel("divnorm");
  const gaussPrior = {
    label: "lh_pRF_Gaussian",
    space: "surface",
    hemisphere: "lh",
    nvertLh: null,
    vertices: 2,
    values: ["R^2", "x0", "y0", "Sigma"],
    data: new Float64Array(8),
    maps: new Map([
      ["R^2", Float64Array.of(0.8, 0.9)],
      ["x0", Float64Array.of(1, 2)],
      ["y0", Float64Array.of(-1, 0)],
      ["Sigma", Float64Array.of(1.5, 2.0)],
    ]),
  };
  const fromGauss = reconcileSeedMapping(dn, gaussPrior, {}, new Map());
  assert.deepEqual(fromGauss.Centre, { mode: "source", source: "Sigma", scale: 1 });
  assert.deepEqual(fromGauss.Surround, { mode: "source", source: "Sigma", scale: 2 });
  assert.deepEqual(fromGauss.Delta, { mode: "constant", value: 0.25 });
  assert.deepEqual(fromGauss.NormConst, { mode: "constant", value: 100 });
  assert.deepEqual(seedMappingProblems(dn, gaussPrior, fromGauss), []);

  // Switching from DN to a custom non-DN model with Delta/NormConst must NOT leak automatic constants.
  const custom = { ...dn, Divisive_Normalisation: false, Name: "Custom" };
  const switched = reconcileSeedMapping(custom, gaussPrior, fromGauss, new Map());
  assert.deepEqual(switched.Delta, { mode: "unset" });
  assert.deepEqual(switched.NormConst, { mode: "unset" });

  // Explicit user override survives a TR edit on DN.
  const explicit = { ...fromGauss, NormConst: { mode: "constant", value: 50 } };
  const afterTr = reconcileSeedMapping({ ...dn, TR: 2 }, gaussPrior, explicit, new Map());
  assert.deepEqual(afterTr.NormConst, { mode: "constant", value: 50 });

  // Seeding DN from a DoG prior starts with a high-NormConst (1000) heuristic and keeps Delta.
  const dogPrior = {
    ...gaussPrior,
    label: "lh_pRF_DoG",
    values: ["R^2", "x0", "y0", "Centre", "Surround", "Delta"],
    maps: new Map([
      ["R^2", Float64Array.of(0.85, 0.92)],
      ["x0", Float64Array.of(1, 2)],
      ["y0", Float64Array.of(-1, 0)],
      ["Centre", Float64Array.of(1.2, 1.5)],
      ["Surround", Float64Array.of(3.0, 3.6)],
      ["Delta", Float64Array.of(0.4, 0.6)],
    ]),
  };
  const fromDog = reconcileSeedMapping(dn, dogPrior, {}, new Map());
  assert.deepEqual(fromDog.Centre, { mode: "source", source: "Centre", scale: 1 });
  assert.deepEqual(fromDog.Surround, { mode: "source", source: "Surround", scale: 1 });
  assert.deepEqual(fromDog.Delta, { mode: "source", source: "Delta", scale: 1 });
  assert.deepEqual(fromDog.NormConst, { mode: "constant", value: 1000 });

  // Exported DN NormConst maps classify as results (not runs or ROI) on drop.
  assert.equal(isOutputMapName("lh_pRF_DivNorm_normconst.gii"), true);
  assert.equal(isOutputMapName("vol_pRF_DivNorm_normconst.nii.gz"), true);
  assert.equal(classifyFile("lh_pRF_DivNorm_normconst.gii").slot, "results");
  assert.equal(classifyFile("vol_pRF_DivNorm_normconst.nii.gz").slot, "results");
});
