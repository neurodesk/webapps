import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeNiftiVolume,
  generateCbctQaPhantom,
  sha256Hex,
} from '@neurodesk/dental-core';
import { isVerifiedCbctQaPhantom, validateQaOptions, VERIFIED_PHANTOM } from '../src/config.js';
import {
  analyzeCbctQa,
  buildCbctQaCsv,
  buildCbctQaReportJson,
} from '../src/core/cbctQa.js';

test('CBCT QA accurately recovers analytic Gaussian MTF50/MTF10, HU linearity R^2, cupping, noise SD, and 20 mm 3D beads', async () => {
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

  // 1. Presampled MTF vs analytic Gaussian sigma = 0.65 mm (MTF50 = 0.288, MTF10 = 0.525 lp/mm)
  assert.ok(
    Math.abs(res.mtf.mtf50LpMm - phantom.groundTruth.analyticMtf50LpMm) <= 0.03,
    `MTF50 ${res.mtf.mtf50LpMm} vs analytic ${phantom.groundTruth.analyticMtf50LpMm}`,
  );
  assert.ok(
    Math.abs(res.mtf.mtf10LpMm - phantom.groundTruth.analyticMtf10LpMm) <= 0.06,
    `MTF10 ${res.mtf.mtf10LpMm} vs analytic ${phantom.groundTruth.analyticMtf10LpMm}`,
  );

  // 2. HU Linearity & CNR
  assert.ok(res.contrast.linearity.rSquared > 0.995, `R^2 ${res.contrast.linearity.rSquared}`);
  assert.equal(res.contrast.inserts.length, 4);
  const ptfe = res.contrast.inserts.find((i) => i.name === 'PTFE');
  assert.ok(ptfe.cnr > 30, `PTFE CNR ${ptfe.cnr}`);

  // 3. Uniformity, Noise SD (~18 HU) & positive Cupping (rim > center)
  assert.ok(Math.abs(res.uniformity.noiseSdHu - 18) <= 4.5, `Noise SD ${res.uniformity.noiseSdHu} HU`);
  assert.ok(res.uniformity.cuppingHu > 3 && res.uniformity.cuppingHu < 20, `Cupping ${res.uniformity.cuppingHu} HU`);

  // 4. 3D Geometric Accuracy: exact 20.0 mm orthogonal beads within 0.25 mm
  assert.ok(res.geometry.maxAbsErrorMm < 0.25, `max geom err ${res.geometry.maxAbsErrorMm} mm`);

  const json = JSON.parse(buildCbctQaReportJson(res));
  assert.equal(json.protocolName, VERIFIED_PHANTOM.protocol.name);
  const csv = buildCbctQaCsv(res);
  assert.match(csv, /spatial_resolution,mtf50,/);
});

test('CBCT QA withholds metrics when no phantom ROI protocol is supplied and validates bounds', async () => {
  const phantom = await generateCbctQaPhantom();
  const vol = await decodeNiftiVolume(phantom.niftiGzBytes);
  const noProto = analyzeCbctQa(vol, null);
  assert.equal(noProto.mtf, null);
  assert.equal(noProto.contrast, null);
  assert.equal(noProto.geometry, null);
  assert.ok(noProto.warnings.length > 0);

  assert.throws(() => validateQaOptions({ binWidthMm: 0.01 }), /binWidthMm/);
  assert.throws(() => validateQaOptions({ beadThresholdHu: 100 }), /beadThresholdHu/);
});
