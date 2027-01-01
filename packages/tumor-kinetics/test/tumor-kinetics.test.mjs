import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeGridGeometry,
  analyzeGrowthKinetics,
  analyzeTumorKinetics,
  extractComponents3D,
  measureComponentMorphometry,
  parseTargetLabels,
  parseTimepoints,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'tumor-kinetics-oracle-reference.json'), 'utf8'),
);

const EYE_AFFINE = [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
  [0, 0, 1, 0],
  [0, 0, 0, 1],
];

function drawBox(arr, shape, x0, x1, y0, y1, z0, z1, val = 1) {
  const [nx, ny] = shape;
  const nxy = nx * ny;
  for (let k = z0; k <= z1; k += 1) {
    for (let j = y0; j <= y1; j += 1) {
      for (let i = x0; i <= x1; i += 1) {
        arr[i + nx * j + nxy * k] = val;
      }
    }
  }
}

test('sheared affine computes exact slice separation via determinant over in-plane cross norm', () => {
  // 2 x 0.5 x 1 mm voxel volume = 1 mm^3, with 6 mm through-plane shear (||a2|| = sqrt(37) ≈ 6.083)
  const sheared = [
    [-2, 0, 6, 0],
    [0, -0.5, 0, 100],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const g = analyzeGridGeometry([32, 32, 16], sheared);
  assert.equal(g.axialAxis, 2);
  assert.ok(Math.abs(g.voxelVolumeMm3 - 1.0) < 1e-12);
  assert.ok(Math.abs(g.sliceSeparationMm - 1.0) < 1e-12);
  assert.equal(g.thickSliceWarning, false);

  // Reformatted thick-slice scan: in-plane spacing 6 mm triggers thickSliceWarning
  const reformattedThick = [
    [6, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const gThick = analyzeGridGeometry([16, 16, 16], reformattedThick);
  assert.equal(gThick.thickSliceWarning, true);

  // 45-degree oblique tie between axes 1 and 2 breaks deterministically to axis 2 with obliqueTie flag
  const s = Math.SQRT1_2;
  const oblique = [
    [1, 0, 0, 0],
    [0, s, -s, 0],
    [0, s, s, 0],
    [0, 0, 0, 1],
  ];
  const gObl = analyzeGridGeometry([16, 16, 16], oblique);
  assert.equal(gObl.obliqueTie, true);
  assert.equal(gObl.axialAxis, 2);
});

test('all 48 axis permutations and flips preserve volumes, 2D diameters, products, and centroid shift', () => {
  const shape = [24, 22, 14];
  const f0 = new Uint8Array(shape[0] * shape[1] * shape[2]);
  const f1 = new Uint8Array(shape[0] * shape[1] * shape[2]);
  drawBox(f0, shape, 4, 15, 4, 12, 3, 7, 2); // 12 x 9 x 5 -> L = sqrt(11^2 + 8^2)
  drawBox(f1, shape, 6, 19, 5, 16, 4, 9, 2);
  const affine = [
    [-1, 0, 0, 23],
    [0, -1, 0, 21],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const ref = analyzeTumorKinetics([f0, f1], shape, affine, { timepoints: [0, 60], targetLabels: '2' });

  const perms = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  for (const perm of perms) {
    for (let mask = 0; mask < 8; mask += 1) {
      const flips = [mask & 1 ? -1 : 1, mask & 2 ? -1 : 1, mask & 4 ? -1 : 1];
      const pShape = [shape[perm[0]], shape[perm[1]], shape[perm[2]]];
      const pAff = [
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 1],
      ];
      for (let r = 0; r < 3; r += 1) {
        let trans = affine[r][3];
        for (let d = 0; d < 3; d += 1) {
          const colVal = affine[r][perm[d]];
          if (flips[d] === 1) {
            pAff[r][d] = colVal;
          } else {
            pAff[r][d] = -colVal;
            trans += colVal * (pShape[d] - 1);
          }
        }
        pAff[r][3] = trans;
      }
      const pFrames = [f0, f1].map((src) => {
        const dst = new Uint8Array(pShape[0] * pShape[1] * pShape[2]);
        const pnxy = pShape[0] * pShape[1];
        const cnxy = shape[0] * shape[1];
        const pIdx = [0, 0, 0];
        for (let q2 = 0; q2 < pShape[2]; q2 += 1) {
          pIdx[perm[2]] = flips[2] === 1 ? q2 : pShape[2] - 1 - q2;
          for (let q1 = 0; q1 < pShape[1]; q1 += 1) {
            pIdx[perm[1]] = flips[1] === 1 ? q1 : pShape[1] - 1 - q1;
            for (let q0 = 0; q0 < pShape[0]; q0 += 1) {
              pIdx[perm[0]] = flips[0] === 1 ? q0 : pShape[0] - 1 - q0;
              const v = src[pIdx[0] + shape[0] * pIdx[1] + cnxy * pIdx[2]];
              if (v) dst[q0 + pShape[0] * q1 + pnxy * q2] = v;
            }
          }
        }
        return dst;
      });
      const res = analyzeTumorKinetics(pFrames, pShape, pAff, { timepoints: [0, 60], targetLabels: '2' });
      assert.ok(Math.abs(res.response.visits[0].sum1dMm - ref.response.visits[0].sum1dMm) < 1e-9);
      assert.ok(Math.abs(res.response.visits[0].sum2dMm2 - ref.response.visits[0].sum2dMm2) < 1e-9);
      assert.ok(Math.abs(res.spatial.centroidShiftMm - ref.spatial.centroidShiftMm) < 1e-9);
      assert.ok(Math.abs(res.spatial.dice - ref.spatial.dice) < 1e-12);
    }
  }
});

test('growth kinetics recovers Exponential, Gompertz, Logistic, and Decay and flags degenerate or ill-conditioned fits', () => {
  const t7 = [0, 20, 40, 60, 80, 100, 120];
  const expFit = analyzeGrowthKinetics(t7, t7.map((t) => 2.0 * Math.exp(0.02 * t)));
  assert.ok(Math.abs(expFit.models.exponential.params.v0Ml - 2.0) < 1e-4);
  assert.ok(Math.abs(expFit.models.exponential.params.ratePerDay - 0.02) < 1e-5);
  assert.ok(Math.abs(expFit.models.exponential.params.vdtDays - Math.LN2 / 0.02) < 1e-3);

  const gompFit = analyzeGrowthKinetics(
    t7,
    t7.map((t) => 20.0 * Math.exp(Math.log(1 / 20) * Math.exp(-0.04 * t))),
  );
  assert.equal(gompFit.modelSelection.selectedModel, 'gompertz');
  assert.ok(Math.abs(gompFit.models.gompertz.params.carryingCapacityMl - 20.0) < 1e-2);
  assert.ok(Math.abs(gompFit.models.gompertz.params.betaPerDay - 0.04) < 1e-4);

  const logFit = analyzeGrowthKinetics(t7, t7.map((t) => 20.0 / (1 + 19 * Math.exp(-0.06 * t))));
  assert.equal(logFit.modelSelection.selectedModel, 'logistic');
  assert.ok(Math.abs(logFit.models.logistic.params.carryingCapacityMl - 20.0) < 1e-2);
  assert.ok(Math.abs(logFit.models.logistic.params.ratePerDay - 0.06) < 1e-4);

  const decFit = analyzeGrowthKinetics(t7, t7.map((t) => 10.0 * Math.exp(-0.03 * t)));
  assert.ok(Math.abs(decFit.models.exponential.params.ratePerDay + 0.03) < 1e-5);
  assert.equal(decFit.models.gompertz.eligible, false);
  assert.equal(decFit.models.logistic.eligible, false);

  // Degenerate [1, 0, 3] hits parameter bounds, is flagged unidentifiable, and is NOT selected by BIC
  const degen = analyzeGrowthKinetics([0, 1, 2], [1, 0, 3]);
  assert.equal(degen.models.exponential.boundHit, true);
  assert.equal(degen.models.exponential.identifiable, false);
  assert.equal(degen.modelSelection.selectedModel, null);

  // Disappearance and regrowth [1, 0, 1, 1] is flagged non-monotonic
  const regrow = analyzeGrowthKinetics([0, 10, 20, 30], [1, 0, 1, 1]);
  assert.equal(regrow.nonMonotonic, true);

  // Overflowing weeks conversion is rejected cleanly
  assert.throws(() => parseTimepoints('0, 1e308', 2, 'weeks'), /overflow/);

  // Early-phase perturbed logistic has ill-conditioned carrying capacity
  const tEarly = [0, 1, 2, 3, 4, 5, 6];
  const ill = analyzeGrowthKinetics(
    tEarly,
    tEarly.map((t, i) => 20 / (1 + 19 * Math.exp(-0.06 * t)) + (i % 2 === 0 ? 0.001 : -0.001)),
  );
  assert.equal(ill.models.logistic.carryingCapacityIllConditioned, true);

  // Constant volume returns R^2 = null cleanly without NaN
  const flat = analyzeGrowthKinetics([0, 30, 60], [5, 5, 5]);
  assert.equal(flat.models.exponential.r2, null);
});

test('response tracking separates baseline non-targets from new lesions, guards CR against residual voxels, and applies RECIST 1.1 split/coalesce rules', () => {
  // 1. Exact -65% floating-point boundary: (0.021 - 0.060)/0.060 = -0.6499999999999999
  const sh = [30, 30, 10];
  const fR0 = new Uint8Array(9000);
  const fR1 = new Uint8Array(9000);
  drawBox(fR0, sh, 5, 16, 5, 9, 2, 2); // 60 voxels = 0.060 mL
  drawBox(fR1, sh, 5, 11, 5, 7, 2, 2); // 21 voxels = 0.021 mL
  const rBoundary = analyzeTumorKinetics([fR0, fR1], sh, EYE_AFFINE, {
    timepoints: [0, 30],
    targetLabels: '1',
  });
  assert.equal(rBoundary.response.visits[1].volTargetCategory, 'PR');

  // 2. Six unchanged measurable baseline lesions with maxTargets=5: 6th is tracked as non-target, NOT new lesion
  const sh6 = [120, 40, 10];
  const f6 = new Uint8Array(sh6[0] * sh6[1] * sh6[2]);
  for (let m = 0; m < 6; m += 1) {
    drawBox(f6, sh6, 2 + m * 19, 13 + m * 19, 5, 16, 2, 4);
  }
  const r6 = analyzeTumorKinetics([f6, new Uint8Array(f6)], sh6, EYE_AFFINE, {
    timepoints: [0, 30],
    targetLabels: '1',
    maxTargets: 5,
  });
  assert.equal(r6.response.baselineTargets.length, 5);
  assert.equal(r6.response.baselineNonTargetCount, 1);
  assert.equal(r6.response.visits[1].newLesions.count, 0);
  assert.equal(r6.response.visits[1].recistCategory, 'SD');

  // 3. Residual 1-voxel speck (L=0, P=0) must NOT trigger CR AND staying identical on visit 3 must NOT flip PR -> PD
  const f0 = new Uint8Array(9000);
  const f1 = new Uint8Array(9000);
  const f2 = new Uint8Array(9000);
  const f3 = new Uint8Array(9000);
  drawBox(f0, sh, 5, 16, 5, 16, 2, 4);
  f1[10 + 30 * 10 + 900 * 3] = 1;
  f2[10 + 30 * 10 + 900 * 3] = 1; // identical residual mask on next visit!
  const rResid = analyzeTumorKinetics([f0, f1, f2, f3], sh, EYE_AFFINE, {
    timepoints: [0, 30, 60, 90],
    targetLabels: '1',
  });
  assert.equal(rResid.response.visits[1].recistCategory, 'PR');
  assert.equal(rResid.response.visits[1].rano2dCategory, 'PR');
  assert.equal(rResid.response.visits[2].recistCategory, 'PR');
  assert.equal(rResid.response.visits[2].rano2dCategory, 'PR');
  assert.equal(rResid.response.visits[3].recistCategory, 'CR');
  assert.equal(rResid.response.visits[3].rano2dCategory, 'CR');

  // 3b. Target disappearance with persistent baseline non-target OR sub-threshold new lesion downgrades CR -> PR
  const shNT = [60, 30, 10];
  const nt0 = new Uint8Array(60 * 30 * 10);
  drawBox(nt0, shNT, 5, 16, 5, 16, 2, 4); // measurable target
  drawBox(nt0, shNT, 40, 44, 5, 9, 2, 4); // 5x5 non-target (< 10 mm)
  const nt1 = new Uint8Array(60 * 30 * 10);
  // Target disappears; non-target shifts 3 mm without voxel overlap -> tracked as non-target, downgraded to PR (not CR, not PD!)
  drawBox(nt1, shNT, 46, 50, 5, 9, 2, 4);
  const rNT = analyzeTumorKinetics([nt0, nt1], shNT, EYE_AFFINE, {
    timepoints: [0, 30],
    targetLabels: '1',
  });
  assert.equal(rNT.response.visits[1].newLesions.count, 0);
  assert.equal(rNT.response.visits[1].recistCategory, 'PR');
  assert.equal(rNT.response.visits[1].rano2dCategory, 'PR');
  assert.equal(rNT.response.visits[1].volTargetCategory, 'PR');

  // 3c. Optimal bipartite centroid matching: two competing targets both stay matched (no false new lesion / PD)
  const shBip = [80, 40, 10];
  const b0 = new Uint8Array(80 * 40 * 10);
  drawBox(b0, shBip, 10, 20, 10, 20, 2, 4); // Target 1 centered at x=15
  drawBox(b0, shBip, 24, 34, 10, 20, 2, 4); // Target 2 centered at x=29
  const b1 = new Uint8Array(80 * 40 * 10);
  // Comp A at x=22 (d=7 to T1, d=7 to T2) & Comp B at x=36 (d=21 > 15 to T1, d=7 to T2):
  // Greedy picking (T2, A) would orphan T1; optimal bipartite assigns (T1->A, T2->B)!
  drawBox(b1, shBip, 21, 23, 14, 16, 7, 8); // shifted in z (no voxel overlap)
  drawBox(b1, shBip, 35, 37, 14, 16, 7, 8);
  const rBip = analyzeTumorKinetics([b0, b1], shBip, EYE_AFFINE, {
    timepoints: [0, 30],
    targetLabels: '1',
  });
  assert.equal(rBip.response.visits[1].newLesions.count, 0);
  assert.equal(rBip.response.visits[1].perTarget.filter((t) => t.status === 'tracked').length, 2);

  // 4. Split (§4.3.2 sum), coalesce (counted once), genuine new lesion -> PD, and bestResponseBeforePd stops at PD
  const shSC = [80, 40, 10];
  const sc0 = new Uint8Array(shSC[0] * shSC[1] * shSC[2]);
  drawBox(sc0, shSC, 5, 25, 5, 16, 2, 4);
  drawBox(sc0, shSC, 30, 42, 5, 16, 2, 4);
  const sc1 = new Uint8Array(shSC[0] * shSC[1] * shSC[2]);
  drawBox(sc1, shSC, 5, 13, 5, 16, 2, 4);
  drawBox(sc1, shSC, 17, 25, 5, 16, 2, 4);
  drawBox(sc1, shSC, 30, 42, 5, 16, 2, 4);
  const sc2 = new Uint8Array(shSC[0] * shSC[1] * shSC[2]);
  drawBox(sc2, shSC, 5, 42, 5, 16, 2, 4);
  drawBox(sc2, shSC, 55, 67, 5, 16, 2, 4);
  const sc3 = new Uint8Array(shSC[0] * shSC[1] * shSC[2]); // later disappearance AFTER PD
  const rSC = analyzeTumorKinetics([sc0, sc1, sc2, sc3], shSC, EYE_AFFINE, {
    timepoints: [0, 30, 60, 90],
    targetLabels: '1',
  });
  assert.equal(rSC.response.visits[1].splitEventCount, 1);
  assert.equal(rSC.response.visits[2].coalesceEventCount, 1);
  assert.equal(rSC.response.visits[2].newLesions.count, 1);
  assert.equal(rSC.response.visits[2].recistCategory, 'PD');
  // bestResponseBeforePd must stop at PD (visit 1 was SD/PD, never counting visit 3's post-PD CR!)
  assert.notEqual(rSC.response.summary.recist1d.bestResponseBeforePd, 'CR');
});

test('validates integer masks, strictly increasing timepoints, weeks conversion, and empty masks', () => {
  assert.deepEqual(parseTimepoints('0, 2, 4', 3, 'weeks').days, [0, 14, 28]);
  assert.deepEqual(parseTargetLabels('2, 1, 2'), { mode: 'subset', labels: [1, 2] });
  assert.throws(() => parseTimepoints('0, 10, 10', 3, 'days'), /strictly increasing/);
  assert.throws(() => parseTargetLabels('0'), /positive integers/);

  const badMask = new Float64Array(8);
  badMask[0] = 1.00000001;
  assert.throws(
    () => analyzeTumorKinetics([badMask, new Float64Array(8)], [2, 2, 2], EYE_AFFINE, { timepoints: [0, 10] }),
    /non-integer/,
  );

  // Completely empty study returns NE cleanly without crashing
  const empty = analyzeTumorKinetics([new Uint8Array(64), new Uint8Array(64)], [4, 4, 4], EYE_AFFINE, {
    timepoints: [0, 30],
    targetLabels: '2',
  });
  assert.equal(empty.response.summary.recist1d.finalResponse, 'NE');
  assert.equal(empty.spatial.dice, null);
  assert.equal(empty.spatial.centroidShiftMm, null);
});

test('unequivocal progression of a baseline non-target lesion triggers PD with warning while stable non-targets stay SD', () => {
  const shape = [80, 60, 40];
  const nVol = shape[0] * shape[1] * shape[2];
  const f0 = new Uint8Array(nVol);
  const f1 = new Uint8Array(nVol);
  const f2 = new Uint8Array(nVol);

  // Stable measurable target lesion (20x20x10 mm) at all 3 visits
  drawBox(f0, shape, 4, 23, 4, 23, 5, 14, 1);
  drawBox(f1, shape, 4, 23, 4, 23, 5, 14, 1);
  drawBox(f2, shape, 4, 23, 4, 23, 5, 14, 1);

  // Baseline non-target lesion (5x5x4 mm, below 10 mm) that stays small at V2 and grows to 35x35x30 mm at V3
  drawBox(f0, shape, 40, 44, 20, 24, 5, 8, 1);
  drawBox(f1, shape, 40, 44, 20, 24, 5, 8, 1);
  drawBox(f2, shape, 38, 72, 18, 52, 5, 34, 1);

  const res = analyzeTumorKinetics([f0, f1, f2], shape, EYE_AFFINE, {
    timepoints: [0, 60, 120],
    targetLabels: '1',
  });
  assert.equal(res.response.baselineTargets.length, 1);
  assert.equal(res.response.baselineNonTargetCount, 1);
  // Visit 2: non-target unchanged -> SD
  assert.equal(res.response.visits[1].recistCategory, 'SD');
  assert.equal(res.response.visits[1].rano2dCategory, 'SD');
  assert.equal(res.response.visits[1].volTargetCategory, 'SD');
  // Visit 3: non-target progressed to 35x35x30 mm -> PD with non_target_progression
  assert.equal(res.response.visits[2].recistCategory, 'PD');
  assert.equal(res.response.visits[2].rano2dCategory, 'PD');
  assert.equal(res.response.visits[2].volTargetCategory, 'PD');
  assert.equal(res.response.visits[2].pdReason1d, 'non_target_progression');
  assert.equal(res.response.visits[2].pdReason2d, 'non_target_progression');
  assert.equal(res.response.visits[2].pdReasonVol, 'non_target_progression');
  assert.equal(res.response.summary.recist1d.finalResponse, 'PD');
  assert.ok(res.warnings.some((w) => /non-target/i.test(w) && /PD/i.test(w)));
});

test('fragmenting a shrinking baseline non-target lesion stays SD instead of summing fragment lengths', () => {
  const shape = [80, 60, 30];
  const nVol = shape[0] * shape[1] * shape[2];
  const f0 = new Uint8Array(nVol);
  const f1 = new Uint8Array(nVol);
  drawBox(f0, shape, 4, 23, 4, 23, 5, 14, 1);
  drawBox(f1, shape, 4, 23, 4, 23, 5, 14, 1);
  // 8x6x9 mm non-target loses its middle slices -> two 8x6x3 mm pieces
  drawBox(f0, shape, 40, 47, 20, 25, 5, 13, 1);
  drawBox(f1, shape, 40, 47, 20, 25, 5, 7, 1);
  drawBox(f1, shape, 40, 47, 20, 25, 11, 13, 1);

  const res = analyzeTumorKinetics([f0, f1], shape, EYE_AFFINE, {
    timepoints: [0, 60],
    targetLabels: '1',
  });
  assert.equal(res.response.visits[1].recistCategory, 'SD');
  assert.equal(res.response.visits[1].rano2dCategory, 'SD');
  assert.equal(res.response.visits[1].volTargetCategory, 'SD');
  assert.equal(res.response.visits[1].nonTargetProgression.count, 0);
});

test('merging two adjacent 6x6 mm non-target lesions via a 1-voxel bridge stays SD', () => {
  const shape = [80, 60, 20];
  const nVol = shape[0] * shape[1] * shape[2];
  const f0 = new Uint8Array(nVol);
  const f1 = new Uint8Array(nVol);
  drawBox(f0, shape, 4, 23, 4, 23, 5, 14, 1);
  drawBox(f1, shape, 4, 23, 4, 23, 5, 14, 1);
  drawBox(f0, shape, 40, 45, 20, 25, 5, 9, 1);
  drawBox(f0, shape, 47, 52, 20, 25, 5, 9, 1);
  drawBox(f1, shape, 40, 52, 20, 25, 5, 9, 1);

  const res = analyzeTumorKinetics([f0, f1], shape, EYE_AFFINE, {
    timepoints: [0, 60],
    targetLabels: '1',
  });
  assert.equal(res.response.visits[1].recistCategory, 'SD');
  assert.equal(res.response.visits[1].rano2dCategory, 'SD');
  assert.equal(res.response.visits[1].volTargetCategory, 'SD');
  assert.equal(res.response.visits[1].nonTargetProgression.count, 0);
});

test('two non-target lesions that merge at visit 2 and separate unchanged at visit 3 stay SD at both visits', () => {
  const shape = [90, 60, 20];
  const nVol = shape[0] * shape[1] * shape[2];
  const f0 = new Uint8Array(nVol);
  const f1 = new Uint8Array(nVol);
  const f2 = new Uint8Array(nVol);
  drawBox(f0, shape, 4, 23, 4, 23, 5, 14, 1);
  drawBox(f1, shape, 4, 23, 4, 23, 5, 14, 1);
  drawBox(f2, shape, 4, 23, 4, 23, 5, 14, 1);
  drawBox(f0, shape, 40, 49, 20, 27, 5, 10, 1);
  drawBox(f0, shape, 51, 60, 20, 27, 5, 10, 1);
  drawBox(f1, shape, 40, 60, 20, 27, 5, 10, 1);
  drawBox(f2, shape, 40, 49, 20, 27, 5, 10, 1);
  drawBox(f2, shape, 51, 60, 20, 27, 5, 10, 1);

  const res = analyzeTumorKinetics([f0, f1, f2], shape, EYE_AFFINE, {
    timepoints: [0, 60, 120],
    targetLabels: '1',
    maxTargets: 1,
  });
  assert.equal(res.response.visits[1].recistCategory, 'SD');
  assert.equal(res.response.visits[1].rano2dCategory, 'SD');
  assert.equal(res.response.visits[1].volTargetCategory, 'SD');
  assert.equal(res.response.visits[2].recistCategory, 'SD');
  assert.equal(res.response.visits[2].rano2dCategory, 'SD');
  assert.equal(res.response.visits[2].volTargetCategory, 'SD');
});

test('non-target lesion touching a target at visit 2 and separating unchanged at visit 3 is not marked disappeared', () => {
  const shape = [80, 60, 20];
  const nVol = shape[0] * shape[1] * shape[2];
  const f0 = new Uint8Array(nVol);
  const f1 = new Uint8Array(nVol);
  const f2 = new Uint8Array(nVol);
  drawBox(f0, shape, 4, 23, 4, 23, 5, 14, 1);
  drawBox(f1, shape, 4, 23, 4, 23, 5, 14, 1);
  drawBox(f2, shape, 4, 23, 4, 23, 5, 14, 1);
  drawBox(f0, shape, 25, 36, 4, 13, 5, 10, 1);
  drawBox(f1, shape, 24, 36, 4, 13, 5, 10, 1);
  drawBox(f2, shape, 25, 36, 4, 13, 5, 10, 1);

  const res = analyzeTumorKinetics([f0, f1, f2], shape, EYE_AFFINE, {
    timepoints: [0, 60, 120],
    targetLabels: '1',
    maxTargets: 1,
  });
  assert.equal(res.response.visits[1].recistCategory, 'SD');
  assert.equal(res.response.visits[1].rano2dCategory, 'SD');
  assert.equal(res.response.visits[1].volTargetCategory, 'SD');
  assert.equal(res.response.visits[1].volTotalCategory, 'SD');
  assert.equal(res.response.visits[2].recistCategory, 'SD');
  assert.equal(res.response.visits[2].rano2dCategory, 'SD');
  assert.equal(res.response.visits[2].volTargetCategory, 'SD');
  assert.equal(res.response.visits[2].volTotalCategory, 'SD');
  assert.equal(res.response.visits[2].nonTargetProgression.count, 0);
  assert.equal(res.response.summary.recist1d.bestResponseBeforePd, 'SD');
  assert.equal(res.response.summary.recist1d.finalResponse, 'SD');
  assert.equal(res.response.summary.rano2d.bestResponseBeforePd, 'SD');
  assert.equal(res.response.summary.volumetricTarget.bestResponseBeforePd, 'SD');
  assert.ok(res.warnings.some((w) => /coalesced with 1 baseline non-target/i.test(w)));
});

test('mixed measurable/non-measurable disease keeps PR and warns when target shrinks dramatically while small non-target grows', () => {
  const shape = [80, 70, 50];
  const nVol = shape[0] * shape[1] * shape[2];
  const f0 = new Uint8Array(nVol);
  const f1 = new Uint8Array(nVol);
  // Target shrinks 40x40x30 (48 mL) -> 20x20x10 (4 mL)
  drawBox(f0, shape, 2, 41, 2, 41, 5, 34, 1);
  drawBox(f1, shape, 12, 31, 12, 31, 15, 24, 1);
  // Small non-target grows 5x5x5 (0.125 mL) -> 9x9x5 (0.405 mL); overall burden drops 90.8%
  drawBox(f0, shape, 55, 59, 50, 54, 15, 19, 1);
  drawBox(f1, shape, 55, 63, 50, 58, 15, 19, 1);

  const res = analyzeTumorKinetics([f0, f1], shape, EYE_AFFINE, {
    timepoints: [0, 60],
    targetLabels: '1',
  });
  assert.equal(res.response.visits[1].recistCategory, 'PR');
  assert.equal(res.response.visits[1].rano2dCategory, 'PR');
  assert.equal(res.response.visits[1].volTargetCategory, 'PR');
  assert.equal(res.response.visits[1].volTotalCategory, 'PR');
  assert.equal(res.response.visits[1].nonTargetProgression.count, 0);
  assert.ok(res.warnings.some((w) => /Non-target lesion grew from .* a reader must decide/i.test(w)));
});

test('non-measurable-only disease declares PD when non-target reaches measurable size with >= 73% volume rise', () => {
  const shape = [50, 50, 25];
  const nVol = shape[0] * shape[1] * shape[2];
  const f0 = new Uint8Array(nVol);
  const f1 = new Uint8Array(nVol);
  // Only non-measurable baseline disease (5x5x4 mm = 0.10 mL) -> grows to 15x15x10 mm (2.25 mL)
  drawBox(f0, shape, 20, 24, 20, 24, 5, 8, 1);
  drawBox(f1, shape, 15, 29, 15, 29, 5, 14, 1);

  const res = analyzeTumorKinetics([f0, f1], shape, EYE_AFFINE, {
    timepoints: [0, 60],
    targetLabels: '1',
  });
  assert.equal(res.response.baselineMeasurable.recist1d, false);
  assert.equal(res.response.visits[1].recistCategory, 'PD');
  assert.equal(res.response.visits[1].pdReason1d, 'non_target_progression');
  assert.equal(res.response.visits[1].nonTargetProgression.count, 1);
});

test('purely through-plane non-target volume growth warns for reader assessment without false auto-PD', () => {
  const shape = [70, 50, 50];
  const nVol = shape[0] * shape[1] * shape[2];
  const f0 = new Uint8Array(nVol);
  const f1 = new Uint8Array(nVol);
  // Stable target (20x20x10 mm)
  drawBox(f0, shape, 4, 23, 4, 23, 5, 14, 1);
  drawBox(f1, shape, 4, 23, 4, 23, 5, 14, 1);
  // Non-target grows purely along Z: 6x6x2 (0.072 mL) -> 6x6x38 (1.368 mL), in-plane diameter unchanged
  drawBox(f0, shape, 40, 45, 20, 25, 5, 6, 1);
  drawBox(f1, shape, 40, 45, 20, 25, 5, 42, 1);

  const res = analyzeTumorKinetics([f0, f1], shape, EYE_AFFINE, {
    timepoints: [0, 60],
    targetLabels: '1',
  });
  assert.equal(res.response.visits[1].recistCategory, 'SD');
  assert.equal(res.response.visits[1].nonTargetProgression.count, 0);
  assert.ok(res.warnings.some((w) => /Non-target lesion volume grew from 0\.07 to 1\.37 mL/i.test(w)));
});

test('coalescence uses common-visit combined nadir instead of independent target and non-target minima', () => {
  const shape = [80, 60, 20];
  const nVol = shape[0] * shape[1] * shape[2];
  const f0 = new Uint8Array(nVol);
  const f1 = new Uint8Array(nVol);
  const f2 = new Uint8Array(nVol);
  const f3 = new Uint8Array(nVol);
  // V0: target 12x12x10 (1.44 mL) + NT 12x12x10 (1.44 mL) -> combined 2.88 mL
  drawBox(f0, shape, 4, 15, 10, 21, 5, 14, 1);
  drawBox(f0, shape, 17, 28, 10, 21, 5, 14, 1);
  // V1: target shrinks 10x10x10 (1.00 mL), NT grows 14x14x10 (1.96 mL) -> combined 2.96 mL
  drawBox(f1, shape, 5, 14, 11, 20, 5, 14, 1);
  drawBox(f1, shape, 17, 30, 9, 22, 5, 14, 1);
  // V2: target returns 14x14x10 (1.96 mL), NT shrinks 10x10x10 (1.00 mL) -> combined 2.96 mL
  drawBox(f2, shape, 2, 15, 9, 22, 5, 14, 1);
  drawBox(f2, shape, 18, 27, 11, 20, 5, 14, 1);
  // V3: back to 12x12x10 + 12x12x10 joined by a single 1-voxel bridge (2.881 mL)
  drawBox(f3, shape, 4, 15, 10, 21, 5, 14, 1);
  drawBox(f3, shape, 17, 28, 10, 21, 5, 14, 1);
  drawBox(f3, shape, 16, 16, 15, 15, 10, 10, 1);

  const res = analyzeTumorKinetics([f0, f1, f2, f3], shape, EYE_AFFINE, {
    timepoints: [0, 30, 60, 90],
    targetLabels: '1',
    maxTargets: 1,
  });
  assert.equal(res.response.visits[3].recistCategory, 'SD');
  assert.equal(res.response.visits[3].rano2dCategory, 'SD');
  assert.equal(res.response.visits[3].volTargetCategory, 'SD');
  assert.equal(res.response.visits[3].volTotalCategory, 'SD');
});

test('2D coalescence volume confirmation compares only the 2D-measurable target population', () => {
  const shape = [90, 80, 25];
  const nVol = shape[0] * shape[1] * shape[2];
  const f0 = new Uint8Array(nVol);
  const f1 = new Uint8Array(nVol);
  // Target 1 (2D-measurable): 16x16x10 -> grows massively to 30x30x10 and touches adjacent NT
  drawBox(f0, shape, 4, 19, 4, 19, 5, 14, 1);
  drawBox(f1, shape, 4, 33, 4, 33, 5, 14, 1);
  // Adjacent non-target (5x5x4) swallowed at V1
  drawBox(f0, shape, 21, 25, 4, 8, 5, 8, 1);
  // Target 2 (1D-only, width < 10 mm so excluded from 2D targets): large 60x6x10 unchanged
  drawBox(f0, shape, 10, 69, 50, 55, 5, 14, 1);
  drawBox(f1, shape, 10, 69, 50, 55, 5, 14, 1);

  const res = analyzeTumorKinetics([f0, f1], shape, EYE_AFFINE, {
    timepoints: [0, 60],
    targetLabels: '1',
    maxTargets: 2,
  });
  assert.equal(res.response.baselineTargets.length, 2);
  assert.equal(res.response.baselineTargets.filter((t) => t.is2dMeasurable).length, 1);
  assert.equal(res.response.visits[1].rano2dCategory, 'PD');
});

test('non-target switching coalescence partner from 1D-only target to 2D target stays SD in RANO 2D', () => {
  const shape = [80, 60, 20];
  const nVol = shape[0] * shape[1] * shape[2];
  const f0 = new Uint8Array(nVol);
  const f1 = new Uint8Array(nVol);
  const f2 = new Uint8Array(nVol);
  const drawThree = (buf) => {
    // 2D-measurable target: 16x16x10 (x=4..19, y=4..19, z=5..14)
    drawBox(buf, shape, 4, 19, 4, 19, 5, 14, 1);
    // Non-target (maxTargets=2): 14x14x10 (x=21..34, y=6..19, z=5..14)
    drawBox(buf, shape, 21, 34, 6, 19, 5, 14, 1);
    // 1D-only target (width 6 < 10 mm): 50x6x10 (x=21..70, y=21..26, z=5..14)
    drawBox(buf, shape, 21, 70, 21, 26, 5, 14, 1);
  };
  drawThree(f0);
  drawThree(f1);
  drawThree(f2);
  // V1: single voxel bridges NT (y=19) to 1D-only target (y=21) at (25, 20, 10)
  drawBox(f1, shape, 25, 25, 20, 20, 10, 10, 1);
  // V2: single voxel bridges NT (x=21) to 2D target (x=19) at (20, 10, 10)
  drawBox(f2, shape, 20, 20, 10, 10, 10, 10, 1);

  const res = analyzeTumorKinetics([f0, f1, f2], shape, EYE_AFFINE, {
    timepoints: [0, 30, 60],
    targetLabels: '1',
    maxTargets: 2,
  });
  assert.equal(res.response.baselineTargets.length, 2);
  assert.equal(res.response.baselineTargets.filter((t) => t.is2dMeasurable).length, 1);
  assert.equal(res.response.visits[1].rano2dCategory, 'SD');
  assert.equal(res.response.visits[2].rano2dCategory, 'SD');
  assert.equal(res.response.visits[2].recistCategory, 'SD');
  assert.equal(res.response.visits[2].volTargetCategory, 'SD');
  assert.equal(res.response.visits[2].volTotalCategory, 'SD');
  assert.ok(
    res.warnings.some((w) => /Skipped prior visit 2 in the 2D combined-nadir comparison/i.test(w)),
  );

  // Real 2D progression against the remaining comparable visit (visit 1) is still detected as PD
  const f2Grow = new Uint8Array(nVol);
  drawBox(f2Grow, shape, 4, 33, 4, 33, 5, 14, 1); // 2D target grows 16x16x10 -> 30x30x10 swallowing NT
  drawBox(f2Grow, shape, 21, 70, 36, 41, 5, 14, 1); // 1D-only target remains separate & unchanged
  const resGrow = analyzeTumorKinetics([f0, f1, f2Grow], shape, EYE_AFFINE, {
    timepoints: [0, 30, 60],
    targetLabels: '1',
    maxTargets: 2,
  });
  assert.equal(resGrow.response.visits[1].rano2dCategory, 'SD');
  assert.equal(resGrow.response.visits[2].rano2dCategory, 'PD');
  assert.ok(
    resGrow.warnings.some((w) => /Skipped prior visit 2 in the 2D combined-nadir comparison/i.test(w)),
  );
});

test('modest growth of one among several non-targets warns without flipping SD to PD when total volume is below +73%', () => {
  const shape = [90, 70, 30];
  const nVol = shape[0] * shape[1] * shape[2];
  const f0 = new Uint8Array(nVol);
  const f1 = new Uint8Array(nVol);
  // Stable target (20x20x10 mm)
  drawBox(f0, shape, 4, 23, 4, 23, 5, 14, 1);
  drawBox(f1, shape, 4, 23, 4, 23, 5, 14, 1);
  // Two non-targets (maxTargets=1): NT1 stable 18x18x15 mm (4.86 mL), NT2 grows 10x10x8 -> 15x15x8 mm (+1.0 mL; total NT +17.7% < 73%)
  drawBox(f0, shape, 30, 47, 4, 21, 5, 19, 1);
  drawBox(f1, shape, 30, 47, 4, 21, 5, 19, 1);
  drawBox(f0, shape, 55, 64, 30, 39, 5, 12, 1);
  drawBox(f1, shape, 55, 69, 30, 44, 5, 12, 1);

  const res = analyzeTumorKinetics([f0, f1], shape, EYE_AFFINE, {
    timepoints: [0, 60],
    targetLabels: '1',
    maxTargets: 1,
  });
  assert.equal(res.response.visits[1].recistCategory, 'SD');
  assert.equal(res.response.visits[1].rano2dCategory, 'SD');
  assert.equal(res.response.visits[1].volTargetCategory, 'SD');
  assert.equal(res.response.visits[1].nonTargetProgression.count, 0);
  assert.ok(
    res.warnings.some((w) =>
      /Non-target lesion grew from \d+\.\d+ to \d+\.\d+ mm; RECIST 1\.1 needs unequivocal progression, a reader must decide\./.test(w),
    ),
  );
});

test('new measurable lesion after a tumour-free or non-measurable baseline yields PD instead of NE', () => {
  const shape = [40, 40, 12];
  const nVol = shape[0] * shape[1] * shape[2];
  const f0 = new Uint8Array(nVol); // post-resection tumour-free baseline
  const f1 = new Uint8Array(nVol); // still tumour-free
  const f2 = new Uint8Array(nVol); // measurable recurrence (15x15x6 mm)
  drawBox(f2, shape, 10, 24, 10, 24, 3, 8, 1);

  const res = analyzeTumorKinetics([f0, f1, f2], shape, EYE_AFFINE, {
    timepoints: [0, 41, 144],
    targetLabels: '1',
  });
  assert.equal(res.response.baselineMeasurable.recist1d, false);
  assert.equal(res.response.visits[0].recistCategory, 'NE');
  assert.equal(res.response.visits[1].recistCategory, 'NE');
  assert.equal(res.response.visits[2].newLesions.count, 1);
  assert.equal(res.response.visits[2].recistCategory, 'PD');
  assert.equal(res.response.visits[2].rano2dCategory, 'PD');
  assert.equal(res.response.visits[2].volTargetCategory, 'PD');
  assert.equal(res.response.visits[2].volTotalCategory, 'PD');
  assert.equal(res.response.visits[2].pdReason1d, 'new_lesion');
  assert.equal(res.response.visits[2].pdReason2d, 'new_lesion');
  assert.equal(res.response.visits[2].pdReasonVol, 'new_lesion');
  assert.equal(res.response.summary.recist1d.finalResponse, 'PD');
  assert.equal(res.response.summary.rano2d.finalResponse, 'PD');
  assert.equal(res.response.summary.volumetricTarget.finalResponse, 'PD');
  assert.equal(res.response.summary.volumetricTotal.finalResponse, 'PD');
});

test('hollow ring cross-section measures outer envelope and reports hollowCenter flag', () => {
  const shape = [40, 40, 6];
  const mask = new Uint8Array(shape[0] * shape[1] * shape[2]);
  const cx = 20;
  const cy = 20;
  for (let k = 1; k <= 4; k += 1) {
    for (let j = 0; j < 40; j += 1) {
      for (let i = 0; i < 40; i += 1) {
        const r = Math.hypot(i - cx, j - cy);
        if (r >= 10 && r <= 12) mask[i + 40 * j + 1600 * k] = 1;
      }
    }
  }
  const geom = analyzeGridGeometry(shape, EYE_AFFINE);
  const comps = extractComponents3D(mask, geom);
  assert.equal(comps.length, 1);
  const morph = measureComponentMorphometry(comps[0], geom);
  assert.equal(morph.recistHollowCenter, true);
  assert.ok(morph.recistL >= 23.5 && morph.recistL <= 24.5);
  assert.ok(morph.ranoW >= 23.5 && morph.ranoW <= 24.5);
});

test('growth rates reconstruct the PROTEAS P17a and P08 visit volumes', () => {
  const { p17a, p08 } = FIXTURE.cases;
  for (const [subject, model] of [[p17a, 'logistic'], [p08, 'exponential']]) {
    const { visits } = subject;
    const days = visits.map((v) => v.day);
    const volumes = visits.map((v) => v.totalMaskVolumeMl);
    const result = analyzeGrowthKinetics(days, volumes);
    assert.equal(result.modelSelection.selectedModel, model);
    assert.equal(result.nonMonotonic, true);

    // P17a grows overall and P08 shrinks, so the doubling time must keep its sign.
    const doublings = Math.log2(volumes.at(-1) / volumes[0]);
    const elapsed = days.at(-1) - days[0];
    assert.ok(Math.abs(result.endpoint.vdtDays - elapsed / doublings) < 1e-9);
    assert.equal(result.intervals.length, visits.length - 1);
    for (const [i, interval] of result.intervals.entries()) {
      const predicted = volumes[i] * Math.exp(interval.sgrPerDay * (days[i + 1] - days[i]));
      assert.ok(Math.abs(predicted - volumes[i + 1]) < 1e-10, `visit ${i + 1} (${model})`);
    }
    if (model === 'logistic') {
      // The reference validator checks these fitted parameters against SciPy.
      const fit = result.models.logistic.params;
      const reference = subject.kinetics.models.logistic.params;
      assert.ok(Math.abs(fit.carryingCapacityMl - reference.carryingCapacityMl) < 0.01);
      assert.ok(Math.abs(fit.ratePerDay - reference.ratePerDay) < 1e-5);
    }
  }
});
