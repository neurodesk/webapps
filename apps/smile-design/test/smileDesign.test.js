import assert from 'node:assert/strict';
import test from 'node:test';
import { generateSmileDesignPhantom, sha256Hex } from '@neurodesk/dental-core';
import { isVerifiedSmilePhantom, validateMmPerPx, VERIFIED_PHANTOM } from '../src/config.js';
import {
  buildSmileDesignCsv,
  buildSmileDesignReportJson,
  computeSmileDesign,
} from '../src/core/smileDesign.js';

function rotateScaleLandmarks(lms, angleDeg, scale, tx, ty) {
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const out = {};
  for (const [k, p] of Object.entries(lms)) {
    out[k] = {
      x: (p.x * c - p.y * s) * scale + tx,
      y: (p.x * s + p.y * c) * scale + ty,
    };
  }
  return out;
}

test('Smile Design recovers exact Ward RED, W/H, cant, midline shift, and is strictly rotation & scale invariant', async () => {
  const phantom = generateSmileDesignPhantom();
  const sha = await sha256Hex(phantom.pngBytes);
  assert.equal(sha, VERIFIED_PHANTOM.sha256);
  assert.equal(isVerifiedSmilePhantom({ name: phantom.filename, sha256: sha }), true);
  assert.equal(isVerifiedSmilePhantom({ name: 'other.png', sha256: sha }), false);

  const res = computeSmileDesign(phantom.landmarks, { mmPerPx: phantom.mmPerPx });
  assert.equal(res.calibrated, true);
  assert.ok(Math.abs(res.proportions.centralWhRatioPct - 80.95) < 0.05);
  assert.ok(Math.abs(res.proportions.redLateralCentralPct - 70.59) < 0.05);
  assert.ok(Math.abs(res.proportions.redCanineLateralPct - 70.0) < 0.05);
  assert.ok(Math.abs(res.cant.commissureCantDeg - (-1.97)) < 0.05);
  assert.ok(Math.abs(res.midline.shiftMm - 1.2) < 0.05);
  assert.ok(Math.abs(res.buccalCorridor.ratioPct - phantom.groundTruth.buccalCorridorPct) < 0.1);
  assert.equal(res.smileArc.classification, 'Consonant (convex incisal arc)');

  // Rotate by +23 deg, scale by 1.75x, translate by (80, -40): all dimensionless ratios & angles MUST be identical!
  const transformed = rotateScaleLandmarks(phantom.landmarks, 23, 1.75, 80, -40);
  const resRot = computeSmileDesign(transformed, { mmPerPx: null });
  assert.equal(resRot.calibrated, false);
  assert.equal(resRot.midline.shiftMm, null);
  assert.equal(resRot.gingival.zenithAsymmetryMm, null);
  assert.ok(Math.abs(resRot.proportions.centralWhRatioPct - res.proportions.centralWhRatioPct) < 0.05);
  assert.ok(Math.abs(resRot.proportions.redLateralCentralPct - res.proportions.redLateralCentralPct) < 0.05);
  assert.ok(Math.abs(resRot.proportions.redCanineLateralPct - res.proportions.redCanineLateralPct) < 0.05);
  assert.ok(Math.abs(resRot.cant.commissureCantDeg - res.cant.commissureCantDeg) < 0.05);
  assert.ok(Math.abs(resRot.buccalCorridor.ratioPct - res.buccalCorridor.ratioPct) < 0.05);
  assert.ok(Math.abs(resRot.midline.shiftPctCentralWidth - res.midline.shiftPctCentralWidth) < 0.1);

  const json = JSON.parse(buildSmileDesignReportJson(res));
  assert.equal(json.proportions.centralWhRatioPct, 80.95);
  const csv = buildSmileDesignCsv(res);
  assert.match(csv, /red_lateral_central_pct,70\.59/);
});

test('Unplaced user photos report null (Not measured) and mmPerPx bounds are enforced', () => {
  const empty = computeSmileDesign({}, { mmPerPx: null });
  assert.equal(empty.placedCount, 0);
  assert.equal(empty.proportions.centralWhRatioPct, null);
  assert.equal(empty.cant.commissureCantDeg, null);
  assert.equal(empty.midline.shiftMm, null);
  assert.equal(empty.buccalCorridor.ratioPct, null);
  assert.throws(() => validateMmPerPx(0), /mmPerPx/);
  assert.throws(() => validateMmPerPx(20), /mmPerPx/);
});
