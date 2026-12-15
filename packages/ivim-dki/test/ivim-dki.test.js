import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeIvimDki,
  buildDkiDesignMatrix,
  checkGridAlignment,
  clusterDkiShells,
  computeDkiInvariants,
  computeMkWeights,
  fitDkiVoxel,
  fitIvimVoxel,
  groupExactIvimBvals,
  parseBvals,
  parseBvecs,
  prepareDkiAcquisition,
  prepareIvimAcquisition,
} from '../src/index.js';

function diagAffine(dx, dy, dz, ox = 0, oy = 0, oz = 0) {
  return [
    [dx, 0, 0, ox],
    [0, dy, 0, oy],
    [0, 0, dz, oz],
    [0, 0, 0, 1],
  ];
}

// Generate deterministic 32 Fibonacci unit directions on the hemisphere
function fibonacciDirs(n) {
  const dirs = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const z = 1 - (i + 0.5) / n;
    const r = Math.sqrt(Math.max(0, 1 - z * z));
    const phi = i * golden;
    dirs.push([r * Math.cos(phi), r * Math.sin(phi), z]);
  }
  return dirs;
}

function makeMultiShellSchedule() {
  const d1 = fibonacciDirs(16);
  const d2 = fibonacciDirs(32);
  const bvals = [];
  const bvecs = [];
  for (let i = 0; i < 4; i++) {
    bvals.push(0);
    bvecs.push([0, 0, 0]);
  }
  for (const g of d1) {
    bvals.push(1000);
    bvecs.push(g);
  }
  for (const g of d2) {
    bvals.push(2000);
    bvecs.push(g);
  }
  return { bvals: Float64Array.from(bvals), bvecs };
}

test('gradient parsing: FSL 3xN vs Nx3, unit validation, DKI clustering vs exact IVIM grouping', () => {
  const bvals = parseBvals('0 10 20 50 200 600');
  assert.equal(bvals.length, 6);
  assert.throws(() => parseBvals('0 -10 500'), /invalid b-value/i);
  assert.throws(() => parseBvals('0 100', 3), /does not match/i);

  // FSL 3 x 4 layout
  const b4 = parseBvals('0 1000 1000 2000');
  const bvec3x4 = '0 1 0 0\n0 0 1 0\n0 0 0 1\n';
  const g1 = parseBvecs(bvec3x4, b4);
  assert.deepEqual(g1[0], [0, 0, 0]);
  assert.deepEqual(g1[1], [1, 0, 0]);
  assert.deepEqual(g1[3], [0, 0, 1]);

  // Transposed 4 x 3 layout
  const bvec4x3 = '0 0 0\n1 0 0\n0 1 0\n0 0 1\n';
  const g2 = parseBvecs(bvec4x3, b4);
  assert.deepEqual(g2, g1);

  // Reject grossly non-unit vector on weighted volume
  assert.throws(() => parseBvecs('0 0 0\n2 0 0\n0 1 0\n0 0 1\n', b4), /non-unit norm/i);

  // Exact IVIM grouping preserves 0, 10, 20, 30, 40, 50 without merging!
  const ivimB = parseBvals('0 10 20 30 40 50 100 200 400 600 0 10');
  const groups = groupExactIvimBvals(ivimB);
  assert.equal(groups.length, 10);
  assert.equal(groups[0].b, 0);
  assert.equal(groups[0].count, 2);
  assert.equal(groups[1].b, 10);
  assert.equal(groups[1].count, 2);

  // DKI shell clustering groups within 50 s/mm^2
  const dkiSh = clusterDkiShells(parseBvals('0 5 995 1005 1990 2010'));
  assert.equal(dkiSh.baselineIndices.length, 2);
  assert.equal(dkiSh.shells.length, 2);
});

test('computeMkWeights is exact and smooth across triaxial, prolate, oblate, isotropic, and extreme 1000x gaps', () => {
  // Isotropic limit: MK == MKT even for anisotropic W (c11=c22=c33=1/5L^2, c12=c13=c23=2/5L^2)
  const wIso = computeMkWeights(1.5, 1.5, 1.5);
  const exp1 = 1 / (5 * 1.5 * 1.5);
  assert.ok(Math.abs(wIso.c11 - exp1) < 1e-13);
  assert.ok(Math.abs(wIso.c22 - exp1) < 1e-13);
  assert.ok(Math.abs(wIso.c33 - exp1) < 1e-13);
  assert.ok(Math.abs(wIso.c12 - 2 * exp1) < 1e-13);
  assert.ok(Math.abs(wIso.c13 - 2 * exp1) < 1e-13);
  assert.ok(Math.abs(wIso.c23 - 2 * exp1) < 1e-13);

  // Sweep relative eigenvalue gaps from 1e-1 down to 1e-15 (prolate, oblate, and all-three)
  for (const gap of [1e-1, 1e-3, 1e-4, 1e-6, 1e-9, 1e-12, 1e-15, 0]) {
    const wp = computeMkWeights(1.8, 0.6 + 1.8 * gap, 0.6);
    const wo = computeMkWeights(1.5, 1.5 * (1 - gap), 0.4);
    const wi = computeMkWeights(1 + gap, 1, 1 - gap);
    for (const w of [wp, wo, wi]) {
      for (const val of Object.values(w)) {
        assert.ok(Number.isFinite(val) && val > 0, `non-finite/non-positive weight at gap=${gap}`);
      }
    }
  }
  // Exact prolate limit at gap=1e-15 must match gap=0 to < 1e-12
  const p0 = computeMkWeights(1.8, 0.6, 0.6);
  const p15 = computeMkWeights(1.8, 0.6 + 1.8e-15, 0.6);
  assert.ok(Math.abs(p15.c11 - p0.c11) < 1e-12);
  assert.ok(Math.abs(p15.c22 - p0.c22) < 1e-12);
});

test('DKI recovers oblique rotated tensor with nonzero cross-terms, S0 != 1, and handles dropped non-positive rows', () => {
  const { bvals, bvecs } = makeMultiShellSchedule();
  const acq = prepareDkiAcquisition(bvals, bvecs);

  // Oblique diffusion tensor (in 10^-3 mm^2/s) + non-isotropic symmetric V = Dbar^2 * W
  const D6 = [1.45, 0.92, 0.68, 0.24, -0.17, 0.13];
  const V15 = [1.8, 0.9, 0.6, 0.15, -0.12, 0.08, 0.05, -0.07, 0.04, 0.55, 0.42, 0.31, 0.06, -0.04, 0.03];
  const s0True = 425.7;
  const thetaTrue = Float64Array.from([...D6, ...V15, Math.log(s0True)]);

  const X = buildDkiDesignMatrix(bvals, bvecs, acq.activeIndices);
  const sig = new Float64Array(bvals.length);
  for (let r = 0; r < bvals.length; r++) {
    let lp = 0;
    for (let c = 0; c < 22; c++) lp += X[r * 22 + c] * thetaTrue[c];
    sig[r] = Math.exp(lp);
  }

  const refInv = computeDkiInvariants(D6, V15);
  assert.equal(refInv.valid, true);

  for (const est of ['ols', 'wls']) {
    const fit = fitDkiVoxel(sig, bvals, bvecs, acq.activeIndices, acq.fullX, acq.fullQr, est);
    assert.equal(fit.ok, true);
    assert.ok(Math.abs(fit.s0 - s0True) / s0True < 1e-10);
    assert.ok(Math.abs(fit.md - refInv.md) < 1e-10);
    assert.ok(Math.abs(fit.fa - refInv.fa) < 1e-10);
    assert.ok(Math.abs(fit.mk - refInv.mk) < 1e-10);
    assert.ok(Math.abs(fit.ak - refInv.ak) < 1e-10);
    assert.ok(Math.abs(fit.rk - refInv.rk) < 1e-10);
    assert.ok(Math.abs(fit.mkt - refInv.mkt) < 1e-10);
    assert.ok(Math.abs(fit.r2 - 1) < 1e-12);
  }

  // Zero out 2 weighted observations -> dropped rows policy recovers exact noiseless tensor!
  const sigDrop = Float64Array.from(sig);
  sigDrop[10] = 0;
  sigDrop[25] = -3;
  const fitDrop = fitDkiVoxel(sigDrop, bvals, bvecs, acq.activeIndices, acq.fullX, acq.fullQr, 'wls');
  assert.equal(fitDrop.ok, true);
  assert.equal(fitDrop.droppedRows, 2);
  assert.ok(Math.abs(fitDrop.mk - refInv.mk) < 1e-9);
});

test('IVIM recovers bi-exponential parameters, handles f=0 unidentifiable D*, exact repeat equivalence, and fraction*D* product', () => {
  const bvals = parseBvals('0 0 10 10 20 30 40 50 75 100 150 250 400 600 600');
  const acq = prepareIvimAcquisition(bvals, { bSplit: 200 });

  // Synthetic liver-like voxel: S0=500, f=0.20 (20%), D=1.1e-3, D*=30e-3 -> f*D* = 6.0e-3
  const sig = new Float64Array(bvals.length);
  for (let i = 0; i < bvals.length; i++) {
    const bt = bvals[i] / 1000;
    sig[i] = 500 * (0.2 * Math.exp(-bt * 30) + 0.8 * Math.exp(-bt * 1.1));
  }
  const fit = fitIvimVoxel(sig, acq, { estimator: 'segmented-nlls' });
  assert.equal(fit.ok, true);
  assert.ok(Math.abs(fit.s0 - 500) < 1e-3);
  assert.ok(Math.abs(fit.fPct - 20) < 1e-3, `fPct=${fit.fPct}`);
  assert.ok(Math.abs(fit.D - 1.1) < 1e-4, `D=${fit.D}`);
  assert.ok(Math.abs(fit.dStar - 30) < 1e-2, `dStar=${fit.dStar}`);
  assert.ok(Math.abs(fit.fDStar - 6.0) < 1e-2, `fDStar=${fit.fDStar} (expected 6.0, not 600!)`);
  assert.equal(fit.dStarIdentifiable, true);
  assert.ok(Math.abs(fit.r2 - 1) < 1e-10);

  // Pure mono-exponential (f = 0): D* must be reported as 0 (unavailable) and fD* = 0
  const sigMono = new Float64Array(bvals.length);
  for (let i = 0; i < bvals.length; i++) {
    sigMono[i] = 400 * Math.exp(-(bvals[i] / 1000) * 1.3);
  }
  const fitMono = fitIvimVoxel(sigMono, acq, { estimator: 'segmented-nlls' });
  assert.equal(fitMono.ok, true);
  assert.ok(fitMono.fPct < 0.1);
  assert.ok(Math.abs(fitMono.D - 1.3) < 1e-4);
  assert.equal(fitMono.dStar, 0);
  assert.equal(fitMono.fDStar, 0);
  assert.equal(fitMono.dStarIdentifiable, false);

  // Exact sufficient-statistic check: noisy repeats at b=0 and b=600 produce exact raw-acquisition SSE & R^2
  const sigNoisy = Float64Array.from(sig);
  sigNoisy[0] += 20;
  sigNoisy[1] -= 20;
  sigNoisy[13] += 15;
  sigNoisy[14] -= 15;
  const fitNoisy = fitIvimVoxel(sigNoisy, acq, { estimator: 'segmented-nlls' });
  // Mean at each b is unchanged -> exact same parameters, while SSE increases by 2*20^2 + 2*15^2 = 1250!
  assert.ok(Math.abs(fitNoisy.fPct - fit.fPct) < 1e-5);
  assert.ok(Math.abs(fitNoisy.sse - 1250) < 1e-3, `noisy SSE=${fitNoisy.sse}`);
  assert.ok(fitNoisy.r2 < 1);
});

test('acquisition guards and 8-corner alignment reject invalid protocols and misaligned masks', () => {
  // Single-shell DWI rejected in DKI mode
  const singleB = parseBvals('0 0 ' + new Array(30).fill('1000').join(' '));
  const singleG = [[0, 0, 0], [0, 0, 0], ...fibonacciDirs(30)];
  assert.throws(() => prepareDkiAcquisition(singleB, singleG), /at least 2 distinct nonzero b-shells/i);

  // High-b brain DKI schedule rejected in IVIM mode (no low-b values between 5 and 200)
  const dkiB = parseBvals('0 500 1000 2000');
  assert.throws(() => prepareIvimAcquisition(dkiB, { bSplit: 200 }), /at least 2 distinct low b-values/i);

  // Missing bvec rejected in DKI mode
  assert.throws(
    () =>
      analyzeIvimDki({
        mode: 'dki',
        data: new Float32Array(2 * 2 * 2 * 4),
        dims: [2, 2, 2],
        frames: 4,
        voxelVolumeMm3: 8,
        bvals: dkiB,
        bvecs: null,
      }),
    /requires a \.bvec/i,
  );

  // 8-corner alignment rejects exact 0.5*minSpacing and NaN
  const a1 = diagAffine(2, 2, 2);
  const aHalf = diagAffine(2, 2, 2, 1, 0, 0);
  const aNan = diagAffine(2, 2, 2, NaN, 0, 0);
  assert.throws(() => checkGridAlignment({ dims: [10, 10, 10], affine: a1 }, { dims: [10, 10, 10], affine: aHalf }), /not spatially aligned/i);
  assert.throws(() => checkGridAlignment({ dims: [10, 10, 10], affine: a1 }, { dims: [10, 10, 10], affine: aNan }), /non-finite/i);
});

test('regression: IVIM enforces maxDStar cap, D* >= max(2D, D+2), consistent D* identifiability, centred R2, and exact grouping', () => {
  const bvals = parseBvals('0 0 10 20 30 40 50 75 100 150 200 300 450 600');
  const acq = prepareIvimAcquisition(bvals, { bSplit: 200 });

  // 1. maxDStar = 20 cap is never exceeded by either estimator (true D* = 80)
  const sigHighDs = new Float64Array(bvals.length);
  for (let i = 0; i < bvals.length; i++) {
    const bt = bvals[i] / 1000;
    sigHighDs[i] = 500 * (0.25 * Math.exp(-bt * 80) + 0.75 * Math.exp(-bt * 1.1));
  }
  for (const estimator of ['segmented-nlls', 'segmented']) {
    const fit = fitIvimVoxel(sigHighDs, acq, { estimator, maxDStar: 20 });
    assert.equal(fit.ok, true);
    assert.ok(fit.dStarRaw <= 20 + 1e-12, `${estimator} exceeded maxDStar=20: ${fit.dStarRaw}`);
    assert.equal(fit.dStarIdentifiable, false, `${estimator} boundary D* must be non-identifiable`);
    assert.equal(fit.dStar, 0);
    assert.equal(fit.fDStar, 0);
  }

  // 2. D=4, D*=7 violates D* >= 2D (=8) -> solver clamps D* >= 8 and flags non-identifiable
  const sigCloseD = new Float64Array(bvals.length);
  for (let i = 0; i < bvals.length; i++) {
    const bt = bvals[i] / 1000;
    sigCloseD[i] = 500 * (0.25 * Math.exp(-bt * 7.0) + 0.75 * Math.exp(-bt * 4.0));
  }
  const fitClose = fitIvimVoxel(sigCloseD, acq, { estimator: 'segmented-nlls' });
  assert.equal(fitClose.ok, true);
  assert.ok(fitClose.dStarRaw >= Math.max(2 * fitClose.D, fitClose.D + 2) - 1e-9);
  assert.equal(fitClose.dStarIdentifiable, false);
  assert.equal(fitClose.dStar, 0);
  assert.equal(fitClose.fDStar, 0);

  // 3. f = 0.7% (< 1%) and f = fMax both mark D* non-identifiable and write 0 to maps
  const sigLowF = new Float64Array(bvals.length);
  const sigCapF = new Float64Array(bvals.length);
  for (let i = 0; i < bvals.length; i++) {
    const bt = bvals[i] / 1000;
    sigLowF[i] = 500 * (0.007 * Math.exp(-bt * 40) + 0.993 * Math.exp(-bt * 1.0));
    sigCapF[i] = 500 * (0.9 * Math.exp(-bt * 40) + 0.1 * Math.exp(-bt * 1.0));
  }
  const fitLowF = fitIvimVoxel(sigLowF, acq, { estimator: 'segmented-nlls' });
  assert.equal(fitLowF.dStarIdentifiable, false);
  assert.equal(fitLowF.dStar, 0);
  assert.equal(fitLowF.fDStar, 0);

  const fitCapF = fitIvimVoxel(sigCapF, acq, { estimator: 'segmented-nlls', maxPerfusionFraction: 0.5 });
  assert.equal(fitCapF.dStarIdentifiable, false);
  assert.equal(fitCapF.dStar, 0);
  assert.equal(fitCapF.fDStar, 0);

  // 4. Constant 0.1 signal uses centred SST (R2 = 0, never -1e10)
  const sigConst = new Float64Array(bvals.length).fill(0.1);
  const fitConst = fitIvimVoxel(sigConst, acq, { estimator: 'segmented-nlls' });
  assert.equal(fitConst.ok, true);
  assert.equal(fitConst.r2, 0);

  // 5. Increasing signal (R2 < 0) is RETAINED when minR2 = 0 and curve uses actual voxel fits (no fake medD+30)
  const sigInc = Float32Array.from(bvals, (b) => 100 + 0.05 * b);
  const resInc = analyzeIvimDki({
    mode: 'ivim',
    data: sigInc,
    dims: [1, 1, 1],
    frames: bvals.length,
    voxelVolumeMm3: 1,
    bvals,
    labels: new Uint8Array([1]),
    minR2: 0,
  });
  assert.equal(resInc.wholeSummary.validVoxels, 1);
  assert.ok(resInc.maps.r2[0] < 0);
  assert.equal(resInc.maps.ivimDStar[0], 0);
  assert.ok(Number.isFinite(resInc.curves[0].predictedNorm));

  // 6. Exact b-value grouping does NOT merge 199.9996 and 200.0002 across bSplit = 200
  const bNearSplit = parseBvals('0 20 50 199.9996 200.0002 400');
  const gNear = groupExactIvimBvals(bNearSplit);
  assert.equal(gNear.length, 6);
  const acqNear = prepareIvimAcquisition(bNearSplit, { bSplit: 200 });
  assert.equal(acqNear.highGroupIndices.length, 2);
});

test('regression: DKI degenerate principal axis omits AK/RK, rejects NaN tensors, enforces spectral QR conditioning, and filters maxBValue before bvec norms', () => {
  // 1. Degenerate principal axis (gap = 5e-5 < 1e-4): AK/RK omitted in invariants, maps, and medians; MK/MKT preserved
  const V15 = [1.8, 0.9, 0.6, 0.15, -0.12, 0.08, 0.05, -0.07, 0.04, 0.55, 0.42, 0.31, 0.06, -0.04, 0.03];
  const invDeg = computeDkiInvariants([1.0, 1.0 - 5e-5, 0.5, 0, 0, 0], V15);
  assert.equal(invDeg.valid, true);
  assert.equal(invDeg.directionalDegenerate, true);
  assert.equal(invDeg.ak, null);
  assert.equal(invDeg.rk, null);
  assert.ok(Number.isFinite(invDeg.mk) && Number.isFinite(invDeg.mkt));

  // End-to-end analyzeIvimDki on a single isotropic-D + anisotropic-W voxel leaves AK/RK maps at 0 and medians null
  const { bvals, bvecs } = makeMultiShellSchedule();
  const acq = prepareDkiAcquisition(bvals, bvecs);
  const thetaIso = Float64Array.from([1.0, 1.0, 1.0, 0, 0, 0, ...V15, Math.log(300)]);
  const X = buildDkiDesignMatrix(bvals, bvecs, acq.activeIndices);
  const sigIso = new Float32Array(bvals.length);
  for (let r = 0; r < bvals.length; r++) {
    let lp = 0;
    for (let c = 0; c < 22; c++) lp += X[r * 22 + c] * thetaIso[c];
    sigIso[r] = Math.exp(lp);
  }
  const resIso = analyzeIvimDki({
    mode: 'dki',
    data: sigIso,
    dims: [1, 1, 1],
    frames: bvals.length,
    voxelVolumeMm3: 1,
    bvals,
    bvecs,
    labels: new Uint8Array([1]),
    minR2: 0,
  });
  assert.equal(resIso.diagnostics.directionalDegenerateVoxels, 1);
  assert.equal(resIso.maps.ak[0], 0);
  assert.equal(resIso.maps.rk[0], 0);
  assert.equal(resIso.wholeSummary.ak.median, null);
  assert.equal(resIso.wholeSummary.rk.median, null);
  assert.ok(resIso.wholeSummary.mk.median !== null && resIso.wholeSummary.mkt.median !== null);

  // 2. NaN component in D6 or V15 rejected immediately
  assert.equal(computeDkiInvariants([1, 1, 1, NaN, 0, 0], V15).valid, false);
  const badV = [...V15];
  badV[4] = NaN;
  assert.equal(computeDkiInvariants([1.5, 1.0, 0.5, 0, 0, 0], badV).valid, false);

  // 3. Near-coplanar 2-shell design (small z-tilt 1e-4) rejected by spectral condition number > 1e8
  const coplanarB = [];
  const coplanarG = [];
  for (let i = 0; i < 4; i++) {
    coplanarB.push(0);
    coplanarG.push([0, 0, 0]);
  }
  for (const b of [1000, 2000]) {
    for (let i = 0; i < 20; i++) {
      const ang = (Math.PI * i) / 20;
      const gz = 1e-4 * Math.sin(3 * ang);
      const r = Math.sqrt(1 - gz * gz);
      coplanarB.push(b);
      coplanarG.push([r * Math.cos(ang), r * Math.sin(ang), gz]);
    }
  }
  assert.throws(() => prepareDkiAcquisition(Float64Array.from(coplanarB), coplanarG), /ill-conditioned/i);

  // 4. parseBvecs ignores NaN on b=0 and invalid direction norms on volumes excluded by maxBValue
  const bWithHigh = parseBvals('0 1000 2000 4000');
  const bvecSpecial = 'NaN 1 0 9\nNaN 0 1 9\nNaN 0 0 9\n';
  const gFiltered = parseBvecs(bvecSpecial, bWithHigh, { maxBValue: 2000 });
  assert.deepEqual(gFiltered[0], [0, 0, 0]);
  assert.deepEqual(gFiltered[1], [1, 0, 0]);
  assert.deepEqual(gFiltered[2], [0, 1, 0]);
  assert.throws(() => parseBvecs(bvecSpecial, bWithHigh, { maxBValue: 0 }), /non-unit norm/i);
});
