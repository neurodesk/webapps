import assert from 'node:assert/strict';
import test from 'node:test';
import { encode as encodePng } from 'fast-png';
import {
  decodePngRadiograph,
  generateSmileDesignPhantom,
  sha256Hex,
} from '@neurodesk/dental-core';
import {
  executeValidatedSmileRun,
  isVerifiedSmilePhantom,
  validateMmPerPx,
  VERIFIED_PHANTOM,
} from '../src/config.js';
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

test('Smile Design recovers exact Ward RED, W/H, cant, midline shift, is rotation/scale/mirror invariant, and withholds Sarver without lower-lip landmarks', async () => {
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
  // Without canine tips & lower-lip border, Sarver curvature classification MUST be null (not fabricated from display proxy)
  assert.equal(res.smileArc.sarverClassification, null);
  assert.ok(res.incisalDisplayProxy.dropRatioPct > 0);

  // Supplying canine tips + lower lip enables true Sarver curvature consonance classification
  const withLip = computeSmileDesign({
    ...phantom.landmarks,
    tooth13Incisal: { x: 243, y: 248 },
    tooth23Incisal: { x: 409, y: 248 },
    lowerLipMid: { x: 326, y: 262 },
  }, { mmPerPx: phantom.mmPerPx });
  assert.match(withLip.smileArc.sarverClassification, /Consonant/);

  // 25 deg rotation + 1.75x scale: all ratios & angles identical; uncalibrated mm withheld
  const transformed = rotateScaleLandmarks(phantom.landmarks, 23, 1.75, 80, -40);
  const resRot = computeSmileDesign(transformed, { mmPerPx: null });
  assert.equal(resRot.calibrated, false);
  assert.equal(resRot.midline.shiftMm, null);
  assert.equal(resRot.gingival.zenithAsymmetryMm, null);
  assert.equal(resRot.proportions.centralWhRatioPct, res.proportions.centralWhRatioPct);
  assert.equal(resRot.proportions.redLateralCentralPct, res.proportions.redLateralCentralPct);
  assert.equal(resRot.cant.commissureCantDeg, res.cant.commissureCantDeg);
  assert.equal(resRot.buccalCorridor.ratioPct, res.buccalCorridor.ratioPct);

  // Horizontally mirrored selfie (x -> 640 - x): vertical axis MUST stay inferior (cant & display proxy signs preserved!)
  const mirrored = {};
  for (const [k, p] of Object.entries(phantom.landmarks)) {
    mirrored[k] = { x: 640 - p.x, y: p.y };
  }
  const resMir = computeSmileDesign(mirrored, { mmPerPx: phantom.mmPerPx });
  assert.equal(resMir.cant.commissureCantDeg, res.cant.commissureCantDeg);
  assert.equal(resMir.incisalDisplayProxy.dropRatioPct, res.incisalDisplayProxy.dropRatioPct);

  const json = JSON.parse(buildSmileDesignReportJson(res));
  assert.equal(json.proportions.centralWhRatioPct, 80.95);
  const csv = buildSmileDesignCsv(res);
  assert.match(csv, /red_lateral_central_pct,70\.59/);
});

test('Shared bounded color PNG decoder expands palette PNGs, preserves grayscale-alpha, and blocks empty landmarks', async () => {
  // 2x1 palette PNG with Red & Green entries -> exact [255,0,0,255, 0,255,0,255]
  const indexedBytes = encodePng({
    width: 2,
    height: 1,
    data: new Uint8Array([0, 1]),
    depth: 8,
    channels: 1,
    palette: [[255, 0, 0], [0, 255, 0]],
  });
  const decPal = await decodePngRadiograph(indexedBytes);
  assert.deepEqual(Array.from(decPal.rgba), [255, 0, 0, 255, 0, 255, 0, 255]);

  // 2x1 grayscale+alpha PNG preserves alpha 0 and 128
  const gaBytes = encodePng({
    width: 2,
    height: 1,
    data: new Uint8Array([200, 0, 100, 128]),
    depth: 8,
    channels: 2,
  });
  const decGa = await decodePngRadiograph(gaBytes);
  assert.deepEqual(Array.from(decGa.rgba), [200, 200, 200, 0, 100, 100, 100, 128]);

  const empty = computeSmileDesign({}, { mmPerPx: null });
  assert.equal(empty.placedCount, 0);
  assert.equal(empty.proportions.centralWhRatioPct, null);
  assert.throws(() => validateMmPerPx(0), /mmPerPx/);
});

test('executeValidatedSmileRun clears stale results and reports out-of-range mmPerPx to onError', () => {
  const errors = [];
  let clears = 0;
  for (const bad of ['-1', '0', '1e9']) {
    assert.throws(
      () =>
        executeValidatedSmileRun({
          hasPhoto: true,
          rawScale: bad,
          clearResults: () => {
            clears++;
          },
          beginProgress: () => {},
          run: () => {
            throw new Error('must not run compute on invalid scale');
          },
          onError: (err) => errors.push(err.message),
        }),
      /mmPerPx must be between 0\.005 and 5 mm\/px/,
    );
  }
  assert.equal(errors.length, 3);
  assert.ok(clears >= 6);
  for (const msg of errors) {
    assert.match(msg, /mmPerPx must be between 0\.005 and 5 mm\/px/);
  }
});
