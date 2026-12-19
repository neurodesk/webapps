import test from "node:test";
import assert from "node:assert/strict";
import {
  FIT_STATUS,
  analyzeCartilageVolume,
  computeLaminarZones,
  computeSquaredEdt3D,
  createFitterWorkspace,
  fitVoxelCurve,
  parseRelaxationTimes,
} from "../src/index.js";

test("parseRelaxationTimes parses, sorts ascending, and rejects invalid/duplicate inputs", () => {
  const parsed = parseRelaxationTimes("64, 0, 16, 4, 32");
  assert.deepEqual(Array.from(parsed.sortedTimes), [0, 4, 16, 32, 64]);
  assert.deepEqual(Array.from(parsed.sortOrder), [1, 3, 2, 4, 0]);

  assert.throws(() => parseRelaxationTimes(""), /required/i);
  assert.throws(() => parseRelaxationTimes("0, 10, 10"), /Duplicate/i);
  assert.throws(() => parseRelaxationTimes("-5, 10, 20"), /non-negative/i);
  assert.throws(() => parseRelaxationTimes("0x10, 20, 30"), /decimal number/i);
  assert.throws(() => parseRelaxationTimes([10]), /At least 2/i);
});

test("mono_nls, mono_offset_nls, and mono_loglinear recover exact noiseless parameters and scale invariance", () => {
  const tsls = Float64Array.from([0, 4, 8, 16, 32, 64, 128]);
  const trueT = 62.5;
  const trueS0 = 420.0;
  const trueC = 35.0;

  const y2 = Float64Array.from(tsls, (t) => trueS0 * Math.exp(-t / trueT));
  const y3 = Float64Array.from(tsls, (t) => trueS0 * Math.exp(-t / trueT) + trueC);

  const ws2 = createFitterWorkspace(tsls, { model: "mono_nls", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0.7 });
  const r2 = fitVoxelCurve(y2, ws2);
  assert.equal(r2.status, FIT_STATUS.VALID);
  assert.ok(Math.abs(r2.timeMs - trueT) < 1e-9, `Expected ${trueT}, got ${r2.timeMs}`);
  assert.ok(Math.abs(r2.s0 - trueS0) < 1e-8);
  assert.ok(Math.abs(r2.ratePerSec - 1000 / trueT) < 1e-9);
  assert.ok(r2.r2 > 1 - 1e-12);

  // Scale invariance including very small amplitudes (S0 = 1e-14)
  for (const scale of [1e-16, 1e-4, 1e4]) {
    const yScaled = Float64Array.from(y2, (v) => v * scale);
    const rs = fitVoxelCurve(yScaled, ws2);
    assert.equal(rs.status, FIT_STATUS.VALID);
    assert.ok(Math.abs(rs.timeMs - trueT) < 1e-7);
    assert.ok(Math.abs(rs.s0 / scale - trueS0) / trueS0 < 1e-6);
  }

  const ws3 = createFitterWorkspace(tsls, { model: "mono_offset_nls", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0.7 });
  const r3 = fitVoxelCurve(y3, ws3);
  assert.equal(r3.status, FIT_STATUS.VALID);
  assert.ok(Math.abs(r3.timeMs - trueT) < 1e-8, `Expected ${trueT}, got ${r3.timeMs}`);
  assert.ok(Math.abs(r3.s0 - trueS0) < 1e-6);
  assert.ok(Math.abs(r3.offset - trueC) < 1e-6);

  const wsLin = createFitterWorkspace(tsls, { model: "mono_loglinear", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0.7 });
  const rLin = fitVoxelCurve(y2, wsLin);
  assert.equal(rLin.status, FIT_STATUS.VALID);
  assert.ok(Math.abs(rLin.timeMs - trueT) < 1e-10);
  assert.ok(Math.abs(rLin.s0 - trueS0) < 1e-9);
});

test("multi-bracket search escapes suboptimal basins on non-monotonic multi-basin signals", () => {
  const tsls = Float64Array.from([0, 4, 8, 16, 32, 64, 128]);

  // Multi-basin regression signals where single-bracket search selects T=250 ms
  const ws2 = createFitterWorkspace(tsls, { model: "mono_nls", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0 });
  const r2 = fitVoxelCurve(Float64Array.from([81, 86, 78, 5, 12, 25, 75]), ws2);
  assert.ok(Math.abs(r2.timeMs - 15.9061) < 1e-3, `Expected interior basin ~15.9061 ms, got ${r2.timeMs}`);
  assert.ok(r2.sse < 7811.0, `Expected SSE < 7811, got ${r2.sse}`);

  const ws3 = createFitterWorkspace(tsls, { model: "mono_offset_nls", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0 });
  const r3 = fitVoxelCurve(Float64Array.from([56, 99, 5, 37, 94, 36, 39]), ws3);
  assert.ok(Math.abs(r3.timeMs - 4.8112) < 1e-3, `Expected interior basin ~4.8112 ms, got ${r3.timeMs}`);
  assert.ok(r3.sse < 6591.5, `Expected SSE < 6591.5, got ${r3.sse}`);
});

test("degenerate, flat, non-finite, boundary-clamped, and insufficient-point inputs are handled explicitly", () => {
  const tsls = Float64Array.from([0, 4, 8, 16, 32, 64, 128]);
  const ws2 = createFitterWorkspace(tsls, { model: "mono_nls", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0 });
  const ws3 = createFitterWorkspace(tsls, { model: "mono_offset_nls", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0 });

  // Flat positive signal is unidentifiable even when r2Threshold === 0
  assert.equal(fitVoxelCurve(Float64Array.from([50, 50, 50, 50, 50, 50, 50]), ws2).status, FIT_STATUS.FAILED);
  assert.equal(fitVoxelCurve(Float64Array.from([50, 50, 50, 50, 50, 50, 50]), ws3).status, FIT_STATUS.FAILED);

  // Monotonically increasing signal hits zero amplitude in offset model -> unidentifiable FAILED
  assert.equal(fitVoxelCurve(Float64Array.from([10, 20, 30, 40, 50, 60, 70]), ws3).status, FIT_STATUS.FAILED);

  // NaN sample rejected cleanly
  assert.equal(fitVoxelCurve(Float64Array.from([100, 80, NaN, 50, 30, 15, 5]), ws2).status, FIT_STATUS.FAILED);

  // Boundary clamping excluded from VALID
  const verySlow = Float64Array.from(tsls, (t) => 100 * Math.exp(-t / 1000));
  assert.equal(fitVoxelCurve(verySlow, ws2).status, FIT_STATUS.BOUNDARY_CLAMPED);

  // Shifted basis prevents underflow when earliest time is large (e.g. TE=20..70 ms) and T is short
  const tes = Float64Array.from([20, 30, 40, 50, 60, 70]);
  const wsTe = createFitterWorkspace(tes, { model: "mono_nls", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0.7 });
  const shortDecay = Float64Array.from(tes, (t) => 500 * Math.exp(-(t - 20) / 5.0));
  const rShort = fitVoxelCurve(shortDecay, wsTe);
  assert.equal(rShort.status, FIT_STATUS.VALID);
  assert.ok(Math.abs(rShort.timeMs - 5.0) < 1e-8);

  // Extrapolated S0 overflowing Float32 is marked FAILED instead of exporting Infinity
  const lateTs = Float64Array.from([90, 91, 92, 93]);
  const wsLate = createFitterWorkspace(lateTs, { model: "mono_nls", minTimeMs: 0.5, maxTimeMs: 250, r2Threshold: 0.7 });
  const rOverflow = fitVoxelCurve(Float64Array.from(lateTs, (t) => 100 * Math.exp(-(t - 90) / 1.0)), wsLate);
  assert.equal(rOverflow.status, FIT_STATUS.FAILED);

  // Minimum time-point guards
  assert.throws(() => createFitterWorkspace(Float64Array.from([0, 10]), { model: "mono_nls" }), /at least 3/i);
  assert.throws(() => createFitterWorkspace(Float64Array.from([0, 10, 20]), { model: "mono_offset_nls" }), /at least 4/i);
});

test("log-linear requires 3 usable positive samples and enforces relative boundary clamping", () => {
  const tsls = Float64Array.from([0, 10, 20, 30, 40]);
  const wsLin = createFitterWorkspace(tsls, { model: "mono_loglinear", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0.5 });
  const yOneZero = Float64Array.from([100, 100 * Math.exp(-10 / 25), 100 * Math.exp(-20 / 25), 100 * Math.exp(-30 / 25), 0]);
  const res = fitVoxelCurve(yOneZero, wsLin);
  assert.equal(res.status, FIT_STATUS.VALID);
  assert.equal(res.skippedNonPositive, 1);
  assert.ok(Math.abs(res.timeMs - 25) < 1e-8);

  // Only 2 positive samples remaining -> FAILED
  const yTwoPos = Float64Array.from([100, 80, 0, 0, 0]);
  assert.equal(fitVoxelCurve(yTwoPos, wsLin).status, FIT_STATUS.FAILED);

  // Near-bound T = 249.999 ms with maxTimeMs = 250 -> BOUNDARY_CLAMPED
  const yNearBound = Float64Array.from(tsls, (t) => 100 * Math.exp(-t / 249.999));
  assert.equal(fitVoxelCurve(yNearBound, wsLin).status, FIT_STATUS.BOUNDARY_CLAMPED);
});

test("anisotropic 3D EDT respects through-plane dz, exact non-dyadic equidistant ties, shear rejection, and overlap warnings", () => {
  // True 3D test: dz = 0.5 mm strictly smaller than dx = dy = 2.0 mm
  const dims = [5, 5, 5];
  const spacingMm = [2.0, 2.0, 0.5];
  const total = 125;
  const cart = new Uint8Array(total);
  const bone = new Uint8Array(total);
  const idx = (x, y, z) => x + 5 * (y + 5 * z);
  for (let z = 1; z <= 3; z += 1) {
    for (let y = 1; y <= 3; y += 1) {
      for (let x = 1; x <= 3; x += 1) cart[idx(x, y, z)] = 1;
    }
  }
  for (let y = 0; y < 5; y += 1) {
    for (let x = 0; x < 5; x += 1) bone[idx(x, y, 0)] = 1;
  }
  const lam = computeLaminarZones({ cartMask: cart, boneMask: bone, dims, spacingMm });
  assert.equal(lam.applied, true);
  // Center column (2,2,z): z=1 is 0.5 mm from bone, 1.5 mm from z=4 surface -> Deep (1)
  // z=2 is 1.0 mm from bone, 1.0 mm from z=4 surface -> Equidistant tie -> Superficial (2)
  // z=3 is 1.5 mm from bone, 0.5 mm from z=4 surface -> Superficial (2)
  assert.equal(lam.zoneMap[idx(2, 2, 1)], 1);
  assert.equal(lam.zoneMap[idx(2, 2, 2)], 2);
  assert.equal(lam.zoneMap[idx(2, 2, 3)], 2);
  assert.ok(Math.abs(lam.normDepthMap[idx(2, 2, 1)] - 0.25) < 1e-6);
  assert.ok(Math.abs(lam.normDepthMap[idx(2, 2, 2)] - 0.5) < 1e-6);
  assert.ok(Math.abs(lam.normDepthMap[idx(2, 2, 3)] - 0.75) < 1e-6);

  // Non-dyadic spacing equidistant tie check (0.3 mm x 0.3 mm x 0.3 mm)
  const dTie = [5, 1, 1];
  const cartTie = new Uint8Array([0, 1, 1, 1, 0]);
  const boneTie = new Uint8Array([1, 0, 0, 0, 0]);
  const lamTie = computeLaminarZones({ cartMask: cartTie, boneMask: boneTie, dims: dTie, spacingMm: [0.3, 0.3, 0.3] });
  assert.deepEqual(Array.from(lamTie.zoneMap), [0, 1, 2, 2, 0]);
  assert.equal(lamTie.equidistantTieCount, 1);

  // Sheared affine rejected cleanly
  const sheared = [
    [1, 0.2, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const lamShear = computeLaminarZones({ cartMask: cart, boneMask: bone, dims, spacingMm, affine: sheared });
  assert.equal(lamShear.applied, false);
  assert.ok(lamShear.warnings.some((w) => /shear/i.test(w)));

  // Empty bone mask skipped cleanly
  const lamEmpty = computeLaminarZones({ cartMask: cart, boneMask: new Uint8Array(total), dims, spacingMm });
  assert.equal(lamEmpty.applied, false);

  // Overlapping bone/cartilage warns and excludes overlap from bone seeds
  const boneOverlap = bone.slice();
  boneOverlap[idx(2, 2, 1)] = 1;
  const lamOv = computeLaminarZones({ cartMask: cart, boneMask: boneOverlap, dims, spacingMm });
  assert.equal(lamOv.applied, true);
  assert.equal(lamOv.overlapCount, 1);
  assert.ok(lamOv.warnings.some((w) => /overlapped/i.test(w)));

  // Splitting a continuous cartilage plate into adjacent ROI labels must NOT create a false articular surface
  const pDims = [12, 8, 1];
  const singlePlate = new Uint8Array(12 * 8);
  const splitPlate = new Uint8Array(12 * 8);
  const plateBone = new Uint8Array(12 * 8);
  for (let x = 0; x < 12; x += 1) {
    plateBone[x + 12 * 0] = 1;
    for (let y = 1; y <= 6; y += 1) {
      singlePlate[x + 12 * y] = 1;
      splitPlate[x + 12 * y] = x < 6 ? 1 : 2;
    }
  }
  const lamSingle = computeLaminarZones({ cartMask: singlePlate, boneMask: plateBone, dims: pDims, spacingMm: [1, 1, 1] });
  const lamSplit = computeLaminarZones({ cartMask: splitPlate, boneMask: plateBone, dims: pDims, spacingMm: [1, 1, 1] });
  assert.deepEqual(Array.from(lamSplit.zoneMap), Array.from(lamSingle.zoneMap));

  // Verify exact squared EDT directly
  const dSq = computeSquaredEdt3D(boneTie, dTie, [0.3, 0.3, 0.3]);
  assert.ok(Math.abs(dSq[2] - 0.36) < 1e-12);
});

test("analyzeCartilageVolume uses |det(affine)| for physical voxel volume on sheared grids", () => {
  const nVox = 4;
  const tsls = [0, 20, 40, 80];
  const data = new Float32Array(nVox * 4);
  for (let i = 0; i < nVox; i += 1) {
    for (let f = 0; f < 4; f += 1) data[f * nVox + i] = 200 * Math.exp(-tsls[f] / 50);
  }
  // Unit-determinant shear matrix (col 1 has norm sqrt(2), det = 1)
  const shearedAffine = [
    [1, 1, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const res = analyzeCartilageVolume(
    { data, dims: [2, 2, 1, 4], spacingMm: [1, Math.SQRT2, 1], affine: shearedAffine, mask: new Uint8Array([1, 1, 1, 1]) },
    { timesMs: tsls }
  );
  assert.ok(Math.abs(res.voxelVolumeMm3 - 1.0) < 1e-12);
  assert.ok(Math.abs(res.compartments[0].volumeMm3 - 4.0) < 1e-12);
});

test("analyzeCartilageVolume handles unsorted times, dropFirstEcho, multi-compartment ROIs, and laminar gradients", () => {
  // 6x6x1 volume, 5 echoes provided out of order (including stimulated-echo Echo 1)
  const nx = 6;
  const ny = 6;
  const nz = 1;
  const nVox = nx * ny * nz;
  const unsortedTes = [30, 10, 50, 20, 40];
  const data = new Float32Array(nVox * 5);
  const mask = new Uint8Array(nVox);
  const bone = new Uint8Array(nVox);

  // Bone on x=0; ROI 1 at x=1..2 (Deep x=1 T=35ms, Sup x=2 T=55ms); ROI 2 at x=4 (T=45ms)
  for (let y = 1; y <= 4; y += 1) {
    bone[0 + nx * y] = 1;
    mask[1 + nx * y] = 1;
    mask[2 + nx * y] = 1;
    mask[4 + nx * y] = 2;
  }

  for (let i = 0; i < nVox; i += 1) {
    const x = i % nx;
    const T = x === 1 ? 35 : x === 2 ? 55 : x === 4 ? 45 : 0;
    if (!T) continue;
    for (let f = 0; f < 5; f += 1) {
      const te = unsortedTes[f];
      // Perturb Echo 1 (te === 10) to verify dropFirstEcho removes it cleanly
      const sig = te === 10 ? 150 : 500 * Math.exp(-te / T);
      data[f * nVox + i] = sig;
    }
  }

  const res = analyzeCartilageVolume(
    { data, dims: [nx, ny, nz, 5], spacingMm: [0.5, 0.5, 1.0], mask, boneMask: bone, roiNames: { 1: "Femoral", 2: "Tibial" } },
    { contrast: "t2", timesMs: unsortedTes, model: "mono_nls", dropFirstEcho: "yes", r2Threshold: 0.7 }
  );

  assert.equal(res.laminarApplied, true);
  assert.deepEqual(res.fittedTimes, [20, 30, 40, 50]);
  assert.equal(res.counts.valid, 12);
  const fem = res.compartments.find((c) => c.name === "Femoral");
  assert.ok(fem);
  assert.ok(Math.abs(fem.deepMedianMs - 35) < 1e-4, `Deep=${fem.deepMedianMs}`);
  assert.ok(Math.abs(fem.superficialMedianMs - 55) < 1e-4, `Sup=${fem.superficialMedianMs}`);
  assert.ok(Math.abs(fem.laminarDeltaMs - 20) < 1e-4);
  const tib = res.compartments.find((c) => c.name === "Tibial");
  assert.ok(tib && Math.abs(tib.medianTimeMs - 45) < 1e-4);
});
