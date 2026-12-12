import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeNiftiVolume,
  generatePeriapicalCbctPhantom,
  sha256Hex,
} from '@neurodesk/dental-core';
import { isVerifiedPeriapicalT1, validatePeriapicalOptions, VERIFIED_PHANTOM } from '../src/config.js';
import {
  analyzePeriapicalCbct,
  buildPeriapicalCsv,
  buildPeriapicalReportJson,
  classifyCbctpai,
} from '../src/core/periapicalCbct.js';

test('Periapical CBCT segments T1/T2 lesions accurately, detaches root canal, scores CBCTPAI 4 -> 3 and healing %', async () => {
  const phantom = await generatePeriapicalCbctPhantom();
  const t1Sha = await sha256Hex(phantom.t1NiftiGzBytes);
  const t2Sha = await sha256Hex(phantom.t2NiftiGzBytes);
  assert.equal(t1Sha, VERIFIED_PHANTOM.t1Sha256);
  assert.equal(t2Sha, VERIFIED_PHANTOM.t2Sha256);
  assert.equal(isVerifiedPeriapicalT1({ name: phantom.t1Filename, sha256: t1Sha }), true);
  assert.equal(isVerifiedPeriapicalT1({ name: 'other.nii.gz', sha256: t1Sha }), false);

  const t1Vol = await decodeNiftiVolume(phantom.t1NiftiGzBytes);
  const t2Vol = await decodeNiftiVolume(phantom.t2NiftiGzBytes);

  const res = analyzePeriapicalCbct(t1Vol, phantom.seedRasMm, {
    t2Vol,
    lowerHu: -850,
    upperHu: 200,
    maxRadiusMm: 16,
    detachCanal: true,
  });

  // T1 ground truth: 6.0 x 5.0 x 5.0 mm -> CBCTPAI 4 (>4-8 mm), vol ~78.5 mm^3
  assert.equal(res.t1.cbctpai.score, 4);
  assert.ok(Math.abs(res.t1.maxDiameterMm - 6.0) <= 1.0, `T1 maxDiameter ${res.t1.maxDiameterMm} mm`);
  assert.ok(Math.abs(res.t1.volumeMm3 - phantom.groundTruth.t1VolumeMm3) <= 18, `T1 vol ${res.t1.volumeMm3} vs ${phantom.groundTruth.t1VolumeMm3}`);
  assert.equal(res.t1.cortical.destruction, false);

  // T2 ground truth: 3.0 x 2.6 x 2.6 mm -> CBCTPAI 3 (>2-4 mm), vol ~10.6 mm^3
  assert.equal(res.t2.cbctpai.score, 3);
  assert.ok(Math.abs(res.t2.maxDiameterMm - 3.0) <= 0.8, `T2 maxDiameter ${res.t2.maxDiameterMm} mm`);
  assert.ok(res.comparison.healingReductionPct >= 75 && res.comparison.healingReductionPct <= 95, `healing ${res.comparison.healingReductionPct}%`);
  assert.equal(res.comparison.cbctpaiDelta, -1);

  const json = JSON.parse(buildPeriapicalReportJson(res));
  assert.equal(json.baselineT1.cbctpai.score, 4);
  assert.equal(json.followupT2.cbctpai.score, 3);
  const csv = buildPeriapicalCsv(res);
  assert.match(csv, /T1_to_T2,healing_reduction_pct/);
});

test('CBCTPAI thresholds, cortical destruction detection, and validation bounds work accurately', async () => {
  assert.equal(classifyCbctpai(0).score, 0);
  assert.equal(classifyCbctpai(0.8).score, 1);
  assert.equal(classifyCbctpai(1.6).score, 2);
  assert.equal(classifyCbctpai(3.2).score, 3);
  assert.equal(classifyCbctpai(6.5).score, 4);
  assert.equal(classifyCbctpai(9.4, { destruction: true }).label, '5+D');

  assert.throws(() => validatePeriapicalOptions({ lowerHu: 100, upperHu: 50 }), /lowerHu/);
  assert.throws(() => validatePeriapicalOptions({ maxRadiusMm: 2 }), /maxRadiusMm/);

  // Simulate cortical perforation: carve a tunnel from lesion to buccal air (j < 14 is -1000 HU)
  const phantom = await generatePeriapicalCbctPhantom();
  const perfVol = await decodeNiftiVolume(phantom.t1NiftiGzBytes);
  const [nx, ny] = perfVol.dims;
  for (let j = 14; j <= 32; j++) {
    for (let k = 21; k <= 24; k++) {
      for (let i = 30; i <= 33; i++) {
        perfVol.data[i + j * nx + k * nx * ny] = -180;
      }
    }
  }
  const perfRes = analyzePeriapicalCbct(perfVol, phantom.seedRasMm, { detachCanal: true });
  assert.equal(perfRes.t1.cortical.destruction, true);
  assert.match(perfRes.t1.cbctpai.label, /\+D$/);
});
