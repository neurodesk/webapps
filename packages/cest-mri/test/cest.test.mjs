import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  prepareSmoothingSpline,
  fitSmoothingSpline,
  evalSmoothingSpline,
  findSplineMinimum,
  fitWaterLorentzianB0,
  evalMultiPoolLorentzian,
  fitMultiPoolLorentzian,
  prepareOffsets,
  analyzeCestVolume,
} from "../src/index.js";

describe("Reinsch cubic smoothing spline (csaps)", () => {
  it("interpolates knots exactly at p = 1 with zero natural endpoint curvature", () => {
    const x = [-4, -2.5, -1, -0.2, 0.3, 1.2, 2.8, 4.5];
    const y = x.map((w) => 1 - 0.8 / (1 + w * w));
    const prep = prepareSmoothingSpline(x, 1.0);
    const ws = fitSmoothingSpline(prep, y);

    for (let i = 0; i < x.length; i++) {
      assert.ok(Math.abs(evalSmoothingSpline(prep.x, ws, x[i]) - y[i]) < 1e-14);
    }
    // Natural boundary conditions: f''(x_0) = 2*c[0] = 0 and f''(x_{n-1}) = 2*c[n-2] + 6*d[n-2]*h[n-2] = 0
    const last = x.length - 2;
    assert.ok(Math.abs(2 * ws.c[0]) < 1e-14);
    assert.ok(Math.abs(2 * ws.c[last] + 6 * ws.d[last] * prep.h[last]) < 1e-13);
  });

  it("smooths noisy spectra monotonically with decreasing p and breaks flat ties toward 0 ppm", () => {
    const x = Array.from({ length: 17 }, (_, i) => -4 + 0.5 * i);
    const flat = x.map(() => 0.8);
    const prepFlat = prepareSmoothingSpline(x, 0.95);
    const wsFlat = fitSmoothingSpline(prepFlat, flat);
    const minFlat = findSplineMinimum(prepFlat.x, wsFlat, 1.0, 0.005);
    assert.equal(minFlat.shiftPpm, 0);

    const noisy = x.map((w, i) => 1 - 0.85 / (1 + (w - 0.15) ** 2) + (i % 2 ? 0.03 : -0.03));
    const wsRough = fitSmoothingSpline(prepareSmoothingSpline(x, 0.999), noisy);
    const wsSmooth = fitSmoothingSpline(prepareSmoothingSpline(x, 0.5), noisy);
    const roughResidual = x.reduce((s, w, i) => s + (evalSmoothingSpline(x, wsRough, w) - noisy[i]) ** 2, 0);
    const smoothResidual = x.reduce((s, w, i) => s + (evalSmoothingSpline(x, wsSmooth, w) - noisy[i]) ** 2, 0);
    assert.ok(smoothResidual > roughResidual);
  });
});

describe("offset preparation and normalization guards", () => {
  it("preserves +-100 ppm MT anchors at default m0OffsetMinPpm=200 and merges near-duplicates", () => {
    const raw = [-300, -100, -10, -3.5, -1, 0, 0.00005, 1, 3.5, 10, 100, 300];
    const plan = prepareOffsets(raw);
    assert.deepEqual(Array.from(plan.m0Indices), [0, 11]);
    assert.equal(plan.mergedDuplicateFrames, 1);
    assert.equal(plan.uniqueOffsets.length, 9);
    assert.equal(plan.minOffsetPpm, -100);
    assert.equal(plan.maxOffsetPpm, 100);
  });

  it("handles interleaved unsorted offsets and rejects missing M0 frame", () => {
    const interleaved = [40, 4, -4, 3, -3, 2, -2, 1, -1, 0];
    const plan = prepareOffsets(interleaved, { m0OffsetMinPpm: 20 });
    assert.deepEqual(Array.from(plan.m0Indices), [0]);
    assert.deepEqual(Array.from(plan.uniqueOffsets), [-4, -3, -2, -1, 0, 1, 2, 3, 4]);
    assert.throws(() => prepareOffsets(interleaved, { m0OffsetMinPpm: 100 }), /No M0 reference frame/);
  });
});

describe("asymmetry analysis (MTRasym, MTRrex, B0 methods, validity guards)", () => {
  it("recovers shifted B0, MTRasym(3.5 ppm), and MTRrex(3.5 ppm) across B0 methods", () => {
    const satOffsets = Array.from({ length: 33 }, (_, i) => -4 + 0.25 * i);
    const allOffsets = [-300, ...satOffsets];
    const nt = allOffsets.length;
    const trueB0 = 0.22;
    const trueParams = [1.0, 0.85, 1.2, trueB0, 0.06, 1.4, 0.02, 2.0];

    // 2x2x1 volume: voxel 0 normal, voxel 1 huge B0 out of range, voxel 2 near-zero Z(+3.5), voxel 3 M0=0
    const nx = 2;
    const ny = 2;
    const nz = 1;
    const nVoxels = 4;
    const data = new Float32Array(nVoxels * nt);
    const zClean = evalMultiPoolLorentzian(satOffsets, trueParams, "3pool");

    // Voxel 0: clean shifted spectrum, M0 = 1000
    data[0] = 1000;
    for (let t = 0; t < satOffsets.length; t++) data[(t + 1) * nVoxels + 0] = 1000 * zClean[t];

    // Voxel 1: shift +0.85 ppm pushes +3.5 + 0.85 = +4.35 outside [-4, +4]
    const zShiftedOut = evalMultiPoolLorentzian(satOffsets, [1.0, 0.85, 1.2, 0.85, 0.06, 1.4, 0.02, 2.0], "3pool");
    data[1] = 1000;
    for (let t = 0; t < satOffsets.length; t++) data[(t + 1) * nVoxels + 1] = 1000 * zShiftedOut[t];

    // Voxel 2: Z(+3.5) forced to 0.01 (< 0.02 MIN_REX_Z) so MTRasym stays valid while MTRrex is excluded
    data[2] = 1000;
    for (let t = 0; t < satOffsets.length; t++) {
      const zVal = Math.abs(satOffsets[t] - 3.5) < 0.01 ? 0.01 : zClean[t];
      data[(t + 1) * nVoxels + 2] = 1000 * zVal;
    }

    // Voxel 3: zero M0 (background)
    data[3] = 0;

    const extB0 = new Float32Array([trueB0, 0.85, 0.0, 0.0]);
    const resExt = analyzeCestVolume(
      { data, dims: [nx, ny, nz, nt], b0Map: extB0 },
      {
        analysisMode: "asymmetry",
        b0Method: "external",
        offsetsPpm: allOffsets,
        smoothingParam: 1.0,
        targetOffsetPpm: 3.5,
        maskThresholdPct: 10,
      }
    );

    const zPosTrue = evalMultiPoolLorentzian([3.5 + trueB0], trueParams, "3pool")[0];
    const zNegTrue = evalMultiPoolLorentzian([-3.5 + trueB0], trueParams, "3pool")[0];
    const expectedAsym = 100 * (zNegTrue - zPosTrue);
    const expectedRex = 100 * (1 / zPosTrue - 1 / zNegTrue);

    assert.ok(Math.abs(resExt.maps.mtrAsymPct[0] - expectedAsym) < 0.02);
    assert.ok(Math.abs(resExt.maps.mtrRexPct[0] - expectedRex) < 0.05);
    assert.equal(resExt.diagnostics.outOfRangeVoxels, 1);
    assert.equal(resExt.diagnostics.validVoxels, 2);
    assert.equal(resExt.diagnostics.rexValidVoxels, 1);
    assert.equal(resExt.diagnostics.rexExcludedVoxels, 1);
    assert.equal(resExt.maps.mtrRexPct[2], 0);

    // Water Lorentzian B0 estimation on clean voxel 0
    const waterFit = fitWaterLorentzianB0(satOffsets, zClean, { searchRangePpm: 1.0 });
    assert.ok(waterFit.converged);
    assert.ok(Math.abs(waterFit.shiftPpm - trueB0) < 0.02);

    // Reject external B0 map that looks like Hz instead of ppm
    const hzB0 = new Float32Array([120, 95, -80, 0]);
    assert.throws(
      () =>
        analyzeCestVolume(
          { data, dims: [nx, ny, nz, nt], b0Map: hzB0 },
          { analysisMode: "asymmetry", b0Method: "external", offsetsPpm: allOffsets }
        ),
      /Hz/
    );
  });
});

describe("multi-pool Lorentzian fitting (3-pool, 4-pool, b0Method semantics, coverage guards)", () => {
  it("recovers 4-pool parameters accurately and respects fixed external/none B0", () => {
    const satOffsets = [
      -100, -50, -30, -20, -12, -8, -6, -5, -4.5, -4, -3.5, -3, -2.5, -2, -1.5, -1, -0.5, -0.25, 0,
      0.25, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 6, 8, 12, 20, 30, 50, 100,
    ];
    const allOffsets = [-300, ...satOffsets];
    const trueP = [0.99, 0.82, 1.6, 0.14, 0.055, 1.5, 0.075, 3.2, 0.14, 45.0];
    const zClean = evalMultiPoolLorentzian(satOffsets, trueP, "4pool");

    // Joint B0 fit recovers all 10 parameters accurately
    const fitJoint = fitMultiPoolLorentzian(satOffsets, zClean, {
      model: "4pool",
      initialB0: 0.05,
      b0SearchRangePpm: 1.0,
    });
    assert.ok(fitJoint.converged);
    assert.ok(fitJoint.rmse < 1e-6);
    assert.ok(Math.abs(fitJoint.b0Ppm - 0.14) < 1e-4);
    assert.ok(Math.abs(fitJoint.amideAmpPct - 5.5) < 0.02);
    assert.ok(Math.abs(fitJoint.noeAmpPct - 7.5) < 0.02);
    assert.ok(Math.abs(fitJoint.mtAmpPct - 14.0) < 0.05);

    // Fixed external B0 (intentionally offset from 0.14) MUST NOT be moved by optimizer
    const data = new Float32Array(allOffsets.length);
    data[0] = 500;
    for (let t = 0; t < satOffsets.length; t++) data[t + 1] = 500 * zClean[t];
    const forcedB0 = new Float32Array([-0.25]);
    const resExt = analyzeCestVolume(
      { data, dims: [1, 1, 1, allOffsets.length], b0Map: forcedB0 },
      {
        analysisMode: "lorentzian",
        lorentzianModel: "4pool",
        b0Method: "external",
        offsetsPpm: allOffsets,
      }
    );
    assert.ok(Math.abs(resExt.maps.b0Ppm[0] - -0.25) < 1e-6);

    // b0Method = "none" MUST hold dB0 strictly at 0
    const resNone = analyzeCestVolume(
      { data, dims: [1, 1, 1, allOffsets.length] },
      {
        analysisMode: "lorentzian",
        lorentzianModel: "4pool",
        b0Method: "none",
        offsetsPpm: allOffsets,
      }
    );
    assert.equal(resNone.maps.b0Ppm[0], 0);
  });

  it("rejects narrow +-4 ppm and underdetermined 5-point offset lists in Lorentzian mode", () => {
    const narrow = [-300, -4, -3, -2, -1, 0, 1, 2, 3, 4];
    const data10 = new Float32Array(narrow.length).fill(100);
    assert.throws(
      () =>
        analyzeCestVolume(
          { data: data10, dims: [1, 1, 1, narrow.length] },
          { analysisMode: "lorentzian", lorentzianModel: "3pool", offsetsPpm: narrow }
        ),
      /covering at least \[-5, \+5\] ppm/
    );

    const underdet = [-300, -25, -5, -1, 0, 1, 5, 25];
    const data8 = new Float32Array(underdet.length).fill(100);
    assert.throws(
      () =>
        analyzeCestVolume(
          { data: data8, dims: [1, 1, 1, underdet.length] },
          { analysisMode: "lorentzian", lorentzianModel: "4pool", offsetsPpm: underdet }
        ),
      /at least 12 distinct offsets/
    );
  });

  it("applies the ±10 ppm window for fixed-B0 3-pool fits with 9 in-window offsets and extra outer anchors", () => {
    const inner = [-6, -4, -3.5, -1.5, 0, 1.5, 3.5, 4, 6];
    const withOuter = [-50, ...inner, 50];
    const p3True = [0.98, 0.8, 1.4, 0.0, 0.08, 1.6, 0.09, 2.8];
    const zInner = evalMultiPoolLorentzian(inner, p3True, "3pool");
    const zWithOuter = new Float64Array(withOuter.length);
    zWithOuter[0] = 0.25; // strong outer perturbation outside ±10 ppm
    zWithOuter.set(zInner, 1);
    zWithOuter[withOuter.length - 1] = 0.25;

    const fitInner = fitMultiPoolLorentzian(inner, zInner, { model: "3pool", fixedB0: 0 });
    const fitOuter = fitMultiPoolLorentzian(withOuter, zWithOuter, { model: "3pool", fixedB0: 0 });
    assert.ok(fitOuter.converged);
    assert.ok(Math.abs(fitOuter.amideAmpPct - fitInner.amideAmpPct) < 1e-6);
    assert.ok(Math.abs(fitOuter.noeAmpPct - fitInner.noeAmpPct) < 1e-6);
  });

  it("validates shifted asymmetry coverage, non-positive B0 step, sparse water seed, fractional masks, and edge-pinned B0 warnings", () => {
    // 1. Shifted asymmetric acquisition [-3, +5] ppm with external +0.5 ppm B0 covers -3.5+0.5=-3 and +3.5+0.5=+4
    const asymOffsets = [-300, -3, -2, -1, 0, 0.5, 1, 2, 3, 4, 5];
    const sat = asymOffsets.slice(1);
    const zCurve = evalMultiPoolLorentzian(sat, [1.0, 0.8, 1.2, 0.5, 0.05, 1.5, 0.02, 2.0], "3pool");
    const dataAsym = new Float32Array(asymOffsets.length);
    dataAsym[0] = 1000;
    for (let t = 0; t < sat.length; t++) dataAsym[t + 1] = 1000 * zCurve[t];

    const resShifted = analyzeCestVolume(
      { data: dataAsym, dims: [1, 1, 1, asymOffsets.length], b0Map: new Float32Array([0.5]) },
      { analysisMode: "asymmetry", b0Method: "external", offsetsPpm: asymOffsets, targetOffsetPpm: 3.5 }
    );
    assert.equal(resShifted.diagnostics.validVoxels, 1);
    assert.ok(Number.isFinite(resShifted.maps.mtrAsymPct[0]));

    // 2. Non-positive B0 grid step throws immediately instead of hanging
    assert.throws(
      () =>
        analyzeCestVolume(
          { data: dataAsym, dims: [1, 1, 1, asymOffsets.length] },
          { analysisMode: "asymmetry", b0Method: "smoothing_spline", offsetsPpm: asymOffsets, b0GridStepPpm: 0 }
        ),
      /finite and positive/
    );

    // 3. Sparse near-water protocol fails upfront with explicit coverage error under lorentzian_water
    const sparseOffsets = [-300, -10, -4, -2, 0, 2, 4, 10];
    assert.throws(
      () =>
        analyzeCestVolume(
          { data: new Float32Array(sparseOffsets.length).fill(100), dims: [1, 1, 1, sparseOffsets.length] },
          { analysisMode: "asymmetry", b0Method: "lorentzian_water", offsetsPpm: sparseOffsets, targetOffsetPpm: 3.5 }
        ),
      /at least 5 saturation offsets within ±1\.5 ppm/
    );

    // 4. Fractional mask value 0.3 rounds to 0 and is excluded cleanly without double-counting
    const twoVox = new Float32Array(asymOffsets.length * 2);
    for (let t = 0; t < asymOffsets.length; t++) {
      twoVox[t * 2 + 0] = dataAsym[t];
      twoVox[t * 2 + 1] = dataAsym[t];
    }
    const resFrac = analyzeCestVolume(
      {
        data: twoVox,
        dims: [2, 1, 1, asymOffsets.length],
        b0Map: new Float32Array([0.5, 0.5]),
        mask: new Float32Array([1, 0.3]),
      },
      { analysisMode: "asymmetry", b0Method: "external", offsetsPpm: asymOffsets, targetOffsetPpm: 3.5 }
    );
    assert.equal(resFrac.diagnostics.maskedVoxels, 1);
    assert.equal(resFrac.roiSummary[0].maskVoxels, 1);

    // 5. Edge-pinned spline B0 shift records diagnostic count and emits a user-visible warning
    const wideOffsets = [-300, -4, -3.5, -3, -2.5, -2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4];
    const zFarShift = evalMultiPoolLorentzian(wideOffsets.slice(1), [1.0, 0.85, 1.0, 0.9, 0.03, 1.5, 0.02, 2.0], "3pool");
    const farData = new Float32Array(wideOffsets.length);
    farData[0] = 1000;
    for (let t = 0; t < zFarShift.length; t++) farData[t + 1] = 1000 * zFarShift[t];
    const resEdge = analyzeCestVolume(
      { data: farData, dims: [1, 1, 1, wideOffsets.length] },
      {
        analysisMode: "asymmetry",
        b0Method: "smoothing_spline",
        offsetsPpm: wideOffsets,
        b0SearchRangePpm: 0.4,
        targetOffsetPpm: 3.5,
      }
    );
    assert.equal(resEdge.diagnostics.edgePinnedB0Voxels, 1);
    assert.ok(resEdge.warnings.some((w) => /search bound/.test(w)));

    // 6. Frequency offsets typed in Hz (3T and high-field 7T/11.7T with default M0 threshold 100 ppm)
    // are refused as Hz before M0 separation can trigger "At least 5 unique saturation offsets".
    const hzOffsets = [5108, ...wideOffsets.slice(1).map((w) => +(w * 127.7).toFixed(2))];
    assert.throws(
      () =>
        analyzeCestVolume(
          { data: farData, dims: [1, 1, 1, hzOffsets.length] },
          {
            analysisMode: "asymmetry",
            b0Method: "smoothing_spline",
            offsetsPpm: hzOffsets,
            m0OffsetMinPpm: 1000,
            targetOffsetPpm: 3.5,
          }
        ),
      /Hz rather than ppm/i
    );
    const hz7t = [5000, ...wideOffsets.slice(1).map((w) => +(w * 298.0).toFixed(2))];
    assert.throws(
      () =>
        analyzeCestVolume(
          { data: farData, dims: [1, 1, 1, hz7t.length] },
          {
            analysisMode: "asymmetry",
            b0Method: "none",
            offsetsPpm: hz7t,
            targetOffsetPpm: 3.5,
          }
        ),
      /Hz rather than ppm/i
    );

    // 7. Valid ppm acquisitions with interleaved repeated M0 reference frames are accepted
    const interleavedOffsets = [300, -4, 300, -2, 300, 0, 300, 2, 300, 4];
    const interData = new Float32Array(interleavedOffsets.length);
    for (let t = 0; t < interleavedOffsets.length; t++) {
      interData[t] = Math.abs(interleavedOffsets[t]) >= 200 ? 1000 : 800;
    }
    const resInter = analyzeCestVolume(
      { data: interData, dims: [1, 1, 1, interleavedOffsets.length] },
      {
        analysisMode: "asymmetry",
        b0Method: "none",
        offsetsPpm: interleavedOffsets,
        targetOffsetPpm: 2.0,
      }
    );
    assert.equal(resInter.diagnostics.validVoxels, 1);
  });
});
