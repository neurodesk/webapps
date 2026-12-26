import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeNiftiVolume,
  generateCbctQaPhantom,
  invertAffine4x4,
  sha256Hex,
} from '@neurodesk/dental-core';
import studies from '../examples.json' with { type: 'json' };
import { verifiedProtocol, isVerifiedCbctQaPhantom, validateQaOptions, VERIFIED_PHANTOM } from '../src/config.js';
import {
  analyzeCbctQa,
  buildCbctQaCsv,
  buildCbctQaReportJson,
  buildQaSliceOverlays,
  computeContrastLinearity,
  computeGeometricAccuracy,
  computePresampledMtf,
  resolveLabelRects,
  validateQaProtocol,
} from '../src/core/cbctQa.js';

function erfApprox(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}

test('CBCT QA accurately recovers analytic Gaussian MTF50/MTF10, Pauwels CNR, HU linearity R^2, cupping, noise SD, and 20 mm 3D beads', async () => {
  const phantom = await generateCbctQaPhantom();
  const sha = await sha256Hex(phantom.niftiGzBytes);
  assert.equal(sha, VERIFIED_PHANTOM.sha256);
  assert.equal(isVerifiedCbctQaPhantom({ name: phantom.filename, sha256: sha }), true);
  assert.equal(isVerifiedCbctQaPhantom({ name: 'clinical.nii.gz', sha256: sha }), false);

  const vol = await decodeNiftiVolume(phantom.niftiGzBytes);
  const res = analyzeCbctQa(vol, VERIFIED_PHANTOM.protocol, {
    binWidthMm: 0.1,
    beadThresholdHu: 1200,
  });

  // 1. Presampled MTF vs analytic Gaussian sigma = 0.65 mm
  assert.ok(
    Math.abs(res.mtf.mtf50LpMm - phantom.groundTruth.analyticMtf50LpMm) <= 0.03,
    `MTF50 ${res.mtf.mtf50LpMm} vs analytic ${phantom.groundTruth.analyticMtf50LpMm}`,
  );
  assert.ok(
    Math.abs(res.mtf.mtf10LpMm - phantom.groundTruth.analyticMtf10LpMm) <= 0.06,
    `MTF10 ${res.mtf.mtf10LpMm} vs analytic ${phantom.groundTruth.analyticMtf10LpMm}`,
  );

  // 2. HU Linearity & Pauwels average-SD CNR
  assert.ok(res.contrast.linearity.rSquared > 0.995, `R^2 ${res.contrast.linearity.rSquared}`);
  assert.equal(res.contrast.inserts.length, 4);
  const ptfe = res.contrast.inserts.find((i) => i.name === 'PTFE');
  assert.ok(ptfe.cnr > 30, `PTFE CNR ${ptfe.cnr}`);

  // 3. Uniformity, Noise SD (~18 HU) & positive Cupping
  assert.ok(Math.abs(res.uniformity.noiseSdHu - 18) <= 4.5, `Noise SD ${res.uniformity.noiseSdHu} HU`);
  assert.ok(res.uniformity.cuppingHu > 3 && res.uniformity.cuppingHu < 20, `Cupping ${res.uniformity.cuppingHu} HU`);

  // 4. 3D Geometric Accuracy
  assert.ok(res.geometry.maxAbsErrorMm < 0.25, `max geom err ${res.geometry.maxAbsErrorMm} mm`);

  const json = JSON.parse(buildCbctQaReportJson(res));
  assert.equal(json.protocolName, VERIFIED_PHANTOM.protocol.name);
  const csv = buildCbctQaCsv(res);
  assert.match(csv, /spatial_resolution,mtf50,/);
});

test('CBCT QA handles translated ROIs, broad sigma=2 mm MTF, 45-deg oblique affines, 0.2 mm fine beads, and Pauwels Eq.1 average-SD CNR', () => {
  // 1. Broad PSF sigma = 2.0 mm AND translated edge (+12 mm along X): adaptive Hann window must stay within 10% of analytic MTF!
  const dims = [64, 64, 6];
  const data = new Int16Array(64 * 64 * 6);
  const affine = [1, 0, 0, -20, 0, 1, 0, -32, 0, 0, 1, -2.5, 0, 0, 0, 1];
  const invAffine = invertAffine4x4(affine);
  const theta = (5 * Math.PI) / 180;
  const sigma = 2.0;
  for (let k = 0; k < 6; k++) {
    for (let j = 0; j < 64; j++) {
      const y = -32 + j;
      for (let i = 0; i < 64; i++) {
        const x = -20 + i;
        const d = (x - 12) * Math.cos(theta) + y * Math.sin(theta);
        data[i + j * 64 + k * 4096] = Math.round(600 * (1 + erfApprox(d / (Math.SQRT2 * sigma))));
      }
    }
  }
  const mtfBroad = computePresampledMtf(
    { dims, affine, invAffine, data },
    { xMin: -4, xMax: 28, yMin: -16, yMax: 16, zMin: -2, zMax: 2 },
    0.1,
  );
  const true50 = Math.sqrt(Math.LN2 / 2) / (Math.PI * sigma); // 0.0937 lp/mm
  const true10 = Math.sqrt(Math.LN10 / 2) / (Math.PI * sigma); // 0.1708 lp/mm
  assert.ok(Math.abs(mtfBroad.mtf50LpMm - true50) / true50 < 0.08, `broad MTF50 ${mtfBroad.mtf50LpMm} vs ${true50}`);
  assert.ok(Math.abs(mtfBroad.mtf10LpMm - true10) / true10 < 0.08, `broad MTF10 ${mtfBroad.mtf10LpMm} vs ${true10}`);

  // 2. Oblique 45-deg yaw cylinder ROI must sample full voxel count (no 2-corner truncation!)
  const s = 0.5;
  const c45 = Math.SQRT1_2 * s;
  const oblAff = [c45, -c45, 0, 0, c45, c45, 0, -20, 0, 0, s, -5, 0, 0, 0, 1];
  const oblData = new Int16Array(80 * 80 * 24).fill(100);
  const oblVol = { dims: [80, 80, 24], affine: oblAff, invAffine: invertAffine4x4(oblAff), data: oblData };
  const oblRes = computeContrastLinearity(
    oblVol,
    [{ name: 'Test', center: [0, 0, 0], radius: 6, nominalHu: 100 }],
    { center: [0, 0, 0], radius: 5, zHalfSpanMm: 3, nominalHu: null },
  );
  // Volume of cylinder r=5, h=6 at 0.5 mm isotropic = pi*25*6 / 0.125 = ~3770 voxels (must be > 3500, never 539!)
  assert.ok(oblRes.background.voxelCount > 3500, `oblique bg voxels ${oblRes.background.voxelCount}`);

  // 3. Fine-spacing 0.2 mm bead displaced by +0.4 mm to 20.4 mm MUST NOT be clipped by ±6 voxels!
  const bDims = [140, 140, 140];
  const bAff = [0.2, 0, 0, -4, 0, 0.2, 0, -4, 0, 0, 0.2, -4, 0, 0, 0, 1];
  const bInv = invertAffine4x4(bAff);
  const bData = new Int16Array(140 * 140 * 140).fill(0);
  const paintBead = (ctr) => {
    for (let k = 0; k < 140; k++) {
      const z = -4 + k * 0.2;
      if (Math.abs(z - ctr[2]) > 2.2) continue;
      for (let j = 0; j < 140; j++) {
        const y = -4 + j * 0.2;
        if (Math.abs(y - ctr[1]) > 2.2) continue;
        for (let i = 0; i < 140; i++) {
          const x = -4 + i * 0.2;
          if (Math.hypot(x - ctr[0], y - ctr[1], z - ctr[2]) <= 1.8) {
            bData[i + j * 140 + k * 140 * 140] = 2500;
          }
        }
      }
    }
  };
  paintBead([0, 0, 0]);
  paintBead([20.4, 0, 0]);
  paintBead([0, 20.0, 0]);
  paintBead([0, 0, 20.0]);
  const geom = computeGeometricAccuracy(
    { dims: bDims, affine: bAff, invAffine: bInv, data: bData },
    { origin: [0, 0, 0], plusX: [20, 0, 0], plusY: [0, 20, 0], minusZ: [0, 0, 20], nominalSpacingMm: 20.0 },
    1200,
  );
  assert.ok(Math.abs(geom.measuredXMm - 20.4) < 0.03, `fine bead X ${geom.measuredXMm} mm (expected ~20.40 mm)`);
});

test('CBCT QA withholds 0-deg axis-aligned and off-center truncated MTF, validates all optional protocol fields, and warns on empty ROIs', async () => {
  const phantom = await generateCbctQaPhantom();
  const vol = await decodeNiftiVolume(phantom.niftiGzBytes);
  const noProto = analyzeCbctQa(vol, null);
  assert.equal(noProto.mtf, null);
  assert.equal(noProto.contrast, null);
  assert.equal(noProto.geometry, null);
  assert.ok(noProto.warnings.length > 0);
  assert.equal(noProto.warnings.some((w) => /protocolJson/.test(w)), false);
  assert.ok(noProto.warnings.some((w) => /ROI protocol JSON file/i.test(w)));

  // 1. 0-degree axis-aligned sharp edge (sigma = 0.25 mm, 0.5 mm voxels, binWidth = 0.1 mm):
  // insufficient sub-voxel phase coverage MUST withhold MTF with warning instead of returning biased MTF50!
  const axDims = [40, 40, 4];
  const axAff = [0.5, 0, 0, -10, 0, 0.5, 0, -10, 0, 0, 0.5, -1, 0, 0, 0, 1];
  const axData = new Int16Array(40 * 40 * 4);
  for (let k = 0; k < 4; k++) {
    for (let j = 0; j < 40; j++) {
      for (let i = 0; i < 40; i++) {
        const x = -10 + i * 0.5;
        axData[i + j * 40 + k * 1600] = Math.round(600 * (1 + erfApprox(x / (Math.SQRT2 * 0.25))));
      }
    }
  }
  const axRes = analyzeCbctQa(
    { dims: axDims, affine: axAff, invAffine: invertAffine4x4(axAff), data: axData },
    { mtfRoi: { xMin: -8, xMax: 8, yMin: -8, yMax: 8, zMin: -1, zMax: 1 } },
    { binWidthMm: 0.1 },
  );
  assert.equal(axRes.mtf, null);
  assert.ok(axRes.warnings.some((w) => /phase coverage/i.test(w)));

  // 2. Off-center broad PSF (sigma = 2.0 mm, FWHM ~4.7 mm) with only 5 mm ROI clearance on left (< 2.5*FWHM):
  // MUST withhold MTF with boundary-truncation warning instead of returning +50% biased MTF!
  const offDims = [64, 64, 4];
  const offAff = [1, 0, 0, -20, 0, 1, 0, -32, 0, 0, 1, -1.5, 0, 0, 0, 1];
  const offData = new Int16Array(64 * 64 * 4);
  const th = (5 * Math.PI) / 180;
  for (let k = 0; k < 4; k++) {
    for (let j = 0; j < 64; j++) {
      const y = -32 + j;
      for (let i = 0; i < 64; i++) {
        const x = -20 + i;
        const d = (x - 12) * Math.cos(th) + y * Math.sin(th);
        offData[i + j * 64 + k * 4096] = Math.round(600 * (1 + erfApprox(d / (Math.SQRT2 * 2.0))));
      }
    }
  }
  const offRes = analyzeCbctQa(
    { dims: offDims, affine: offAff, invAffine: invertAffine4x4(offAff), data: offData },
    { mtfRoi: { xMin: 7, xMax: 30, yMin: -16, yMax: 16, zMin: -1, zMax: 1 } },
    { binWidthMm: 0.1 },
  );
  assert.equal(offRes.mtf, null);
  assert.ok(offRes.warnings.some((w) => /2\.5× FWHM|ROI boundary/i.test(w)));

  // 3. Strict protocol validation rejects empty protocols and invalid optional fields
  assert.throws(() => validateQaProtocol({}), /at least one QA section/);
  assert.throws(() => validateQaProtocol({ mtfRoi: { xMin: 5, xMax: 5 } }), /mtfRoi/);
  assert.throws(() => validateQaProtocol({ uniformityRoi: { z: 0, centerRadiusMm: 'broken' } }), /centerRadiusMm/);
  assert.throws(() => validateQaProtocol({ uniformityRoi: { z: 0, rimOffsetMm: -2 } }), /rimOffsetMm/);
  assert.throws(
    () => validateQaProtocol({
      inserts: [{ name: 'A', center: [0, 0, 0], radius: 4, nominalHu: 100 }],
      backgroundRoi: { center: [10, 0, 0], radius: 4, zHalfSpanMm: -1 },
    }),
    /zHalfSpanMm/,
  );
  assert.throws(
    () => validateQaProtocol({
      beads: { origin: [0, 0, 0], plusX: [20, 0, 0], plusY: [0, 20, 0], minusZ: [0, 0, -20], nominalSpacingMm: 0 },
    }),
    /nominalSpacingMm/,
  );
  assert.throws(() => validateQaProtocol({ beads: { origin: [0, 0] } }), /beads/);
  assert.throws(() => validateQaOptions({ binWidthMm: 0.01 }), /binWidthMm/);
  assert.throws(() => validateQaOptions({ beadThresholdHu: 100 }), /beadThresholdHu/);

  // 4. Protocol pointing outside volume bounds emits explicit warnings instead of silently returning all null
  const outOfBounds = analyzeCbctQa(vol, { uniformityRoi: { z: 999, centerXy: [999, 999] } });
  assert.equal(outOfBounds.uniformity, null);
  assert.ok(outOfBounds.warnings.length > 0);
});

test('the pinned CatPhan 604 protocol requires the exact acquisition and preserves immutability', () => {
  const [file] = studies[0].files;
  assert.equal(verifiedProtocol({ ...file, name: 'another.nii.gz' }), null);
  assert.equal(verifiedProtocol({ ...file, sha256: '0'.repeat(64) }), null);
  const protocol = validateQaProtocol(verifiedProtocol(file));
  assert.equal(protocol.intensityUnit, 'HU');
  assert.equal(protocol.inserts.length, 9);
  assert.ok(protocol.inserts.every(insert => Number.isFinite(insert.nominalHu)));
  assert.equal(protocol.backgroundRoi.nominalHu, null);
  assert.equal(protocol.beads, undefined);
  assert.ok(protocol.mtfRoi);
  protocol.inserts[0].nominalHu = 9999;
  assert.equal(verifiedProtocol(file).inserts[0].nominalHu, -1000);
  assert.throws(
    () => validateQaProtocol({
      intensityUnit: 'stored units',
      inserts: [{ name: 'Air', center: [0, 0, 0], radius: 4, nominalHu: -1000 }],
      backgroundRoi: { center: [10, 0, 0], radius: 4, zHalfSpanMm: 3, nominalHu: null },
    }),
    /without HU reference/,
  );
});

test('buildQaSliceOverlays projects inserts, background, and uniformity ROIs and resolveLabelRects separates overlaps', async () => {
  const phantom = await generateCbctQaPhantom();
  const vol = await decodeNiftiVolume(phantom.niftiGzBytes);
  const res = analyzeCbctQa(vol, VERIFIED_PHANTOM.protocol, { binWidthMm: 0.1, beadThresholdHu: 1200 });
  const midK = Math.floor(vol.dims[2] / 2);
  const overlays = buildQaSliceOverlays(vol, VERIFIED_PHANTOM.protocol, res, midK, vol.dims[1]);

  assert.equal(overlays.inserts.length, 4);
  assert.ok(overlays.inserts.every((ins) => ins.rxSlice > 2 && ins.innerRxSlice < ins.rxSlice));
  assert.ok(overlays.inserts.some((ins) => ins.name === 'PTFE' && ins.cnr > 30));
  assert.ok(overlays.background && overlays.background.rxSlice > 2);
  assert.ok(overlays.uniformity && overlays.uniformity.rims.length === 4);
  assert.ok(overlays.mtfRoi && overlays.mtfRoi.maxCol > overlays.mtfRoi.minCol);
  assert.equal(overlays.beads.length, 4);

  // Overlapping label boxes must be separated and kept strictly inside canvas bounds
  const boxes = [
    { x: 100, y: 100, w: 90, h: 18 },
    { x: 105, y: 102, w: 90, h: 18 },
    { x: 350, y: 10, w: 90, h: 18 },
  ];
  const resolved = resolveLabelRects(boxes, { minX: 8, minY: 26, maxX: 400, maxY: 300 });
  for (const b of resolved) {
    assert.ok(b.x >= 8 && b.x + b.w <= 400);
    assert.ok(b.y >= 26 && b.y + b.h <= 300);
  }
  const [a, b] = resolved;
  const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  assert.ok(overlapX <= 0 || overlapY <= 0, `Expected separated labels, got overlap (${overlapX}, ${overlapY})`);
});

test('analyzeCbctQa forwards decoded volume NaN warnings into both result and report JSON without duplicating across runs', async () => {
  const phantom = await generateCbctQaPhantom();
  const vol = await decodeNiftiVolume(phantom.niftiGzBytes);
  vol.warnings = ['Replaced 12 NaN voxel(s) with volume minimum (-1000).'];
  const res1 = analyzeCbctQa(vol, null);
  const res2 = analyzeCbctQa(vol, null);
  assert.equal(res1.warnings.filter((w) => /Replaced 12 NaN voxel/i.test(w)).length, 1);
  assert.equal(res2.warnings.filter((w) => /Replaced 12 NaN voxel/i.test(w)).length, 1);
  const json = JSON.parse(buildCbctQaReportJson(res2, { phantom: { name: 'nan.nii.gz' } }));
  assert.equal(json.warnings.filter((w) => /Replaced 12 NaN voxel/i.test(w)).length, 1);
});
