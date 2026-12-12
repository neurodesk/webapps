import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeNiftiVolume,
  generatePeriapicalCbctPhantom,
  invertAffine4x4,
  sha256Hex,
} from '@neurodesk/dental-core';
import { isVerifiedPeriapicalT1, validatePeriapicalOptions, VERIFIED_PHANTOM } from '../src/config.js';
import {
  analyzePeriapicalCbct,
  buildPeriapicalCsv,
  buildPeriapicalReportJson,
  classifyCbctpai,
  segmentPeriapicalLesion,
} from '../src/core/periapicalCbct.js';

function makeSyntheticVolume(dims, affine, fill = 700) {
  const data = new Int16Array(dims[0] * dims[1] * dims[2]).fill(fill);
  const invAffine = invertAffine4x4(affine);
  const sx = Math.hypot(affine[0], affine[4], affine[8]);
  const sy = Math.hypot(affine[1], affine[5], affine[9]);
  const sz = Math.hypot(affine[2], affine[6], affine[10]);
  return { dims, affine, invAffine, data, voxelVolumeMm3: sx * sy * sz };
}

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
    t2SeedRasMm: phantom.seedRasMm,
    lowerHu: -850,
    upperHu: 200,
    maxRadiusMm: 16,
    detachCanal: true,
  });

  // T1: 6.0 x 5.0 x 5.0 mm -> CBCTPAI 4 (>4-8 mm), vol ~78.5 mm^3
  assert.equal(res.t1.cbctpai.score, 4);
  assert.ok(res.t1.maxDiameterMm >= 5.5 && res.t1.maxDiameterMm <= 7.2, `T1 maxDiameter ${res.t1.maxDiameterMm} mm`);
  assert.ok(Math.abs(res.t1.volumeMm3 - phantom.groundTruth.t1VolumeMm3) <= 18, `T1 vol ${res.t1.volumeMm3}`);
  assert.equal(res.t1.cortical.destruction, null);
  assert.equal(res.t1.cortical.expansion, null);
  assert.equal(res.t1.cortical.exteriorAirContactVoxels, 0);

  // T2: 3.0 x 2.6 x 2.6 mm -> CBCTPAI 3 (>2-4 mm), vol ~10.6 mm^3
  assert.equal(res.t2.cbctpai.score, 3);
  assert.equal(res.comparison.blocked, false);
  assert.ok(res.comparison.healingReductionPct >= 75 && res.comparison.healingReductionPct <= 95);
  assert.equal(res.comparison.cbctpaiDelta, -1);

  const json = JSON.parse(buildPeriapicalReportJson(res));
  assert.equal(json.baselineT1.cbctpai.score, 4);
  assert.equal(json.followupT2.cbctpai.score, 3);
  const csv = buildPeriapicalCsv(res);
  assert.match(csv, /T1_to_T2,healing_reduction_pct/);
});

test('Periapical CBCT Feret diameter is strictly rotation-invariant and exact on voxel unions; canal opening preserves 3x3x3 cubes', () => {
  // 1. Exact 2x2x2 cube of 0.6 mm voxels -> true voxel union diagonal = 1.2 * sqrt(3) = 2.0785 mm (CBCTPAI 3)
  const cubeVol = makeSyntheticVolume([10, 10, 10], [0.6, 0, 0, 0, 0, 0.6, 0, 0, 0, 0, 0.6, 0, 0, 0, 0, 1]);
  for (let k = 4; k <= 5; k++) {
    for (let j = 4; j <= 5; j++) {
      for (let i = 4; i <= 5; i++) cubeVol.data[i + j * 10 + k * 100] = -180;
    }
  }
  const cubeRes = segmentPeriapicalLesion(cubeVol, [2.4, 2.4, 2.4], { detachCanal: false });
  assert.ok(Math.abs(cubeRes.maxDiameterMm - 2.08) <= 0.01, `cube Feret ${cubeRes.maxDiameterMm}`);
  assert.equal(cubeRes.cbctpai.score, 3);

  // 2. Anisotropic 3-voxel line [1.5, 0.5, 0.5] before vs after 90 deg yaw rotation: MUST be identical!
  const aff0 = [1.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1];
  const aff90 = [0, -0.5, 0, 0, 1.5, 0, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1];
  const v0 = makeSyntheticVolume([10, 10, 10], aff0);
  const v90 = makeSyntheticVolume([10, 10, 10], aff90);
  for (let i = 3; i <= 5; i++) {
    v0.data[i + 5 * 10 + 5 * 100] = -180;
    v90.data[i + 5 * 10 + 5 * 100] = -180;
  }
  const r0 = segmentPeriapicalLesion(v0, [4 * 1.5, 5 * 0.5, 5 * 0.5], { detachCanal: false });
  const r90 = segmentPeriapicalLesion(v90, [-5 * 0.5, 4 * 1.5, 5 * 0.5], { detachCanal: false });
  assert.equal(r0.maxDiameterMm, r90.maxDiameterMm);
  assert.equal(r0.cbctpai.score, r90.cbctpai.score);

  // 3. Canal-free 3x3x3 lesion MUST keep all 27/27 voxels under default detachCanal: true (0% loss!)
  const boxVol = makeSyntheticVolume([12, 12, 12], [0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1]);
  for (let k = 4; k <= 6; k++) {
    for (let j = 4; j <= 6; j++) {
      for (let i = 4; i <= 6; i++) boxVol.data[i + j * 12 + k * 144] = -180;
    }
  }
  const openRes = segmentPeriapicalLesion(boxVol, [2.5, 2.5, 2.5], { detachCanal: true });
  assert.equal(openRes.voxelCount, 27);

  // 4. Isolated internal air voxel inside intact 1200 HU bone does NOT trigger exterior air contact or +D
  const intactVol = makeSyntheticVolume([12, 12, 12], [0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1], 1200);
  for (let k = 4; k <= 6; k++) {
    for (let j = 4; j <= 6; j++) {
      for (let i = 4; i <= 6; i++) intactVol.data[i + j * 12 + k * 144] = -180;
    }
  }
  intactVol.data[5 + 5 * 12 + 5 * 144] = -1000; // isolated internal air voxel
  const intactRes = segmentPeriapicalLesion(intactVol, [2.0, 2.0, 2.0], { detachCanal: false });
  assert.equal(intactRes.cortical.exteriorAirContactVoxels, 0);
  assert.equal(intactRes.cortical.destruction, null);
  assert.ok(!intactRes.cbctpai.label.includes('+D'));
});

test('Unregistered T2 without explicit seed or shifted T2 seed NEVER falsely reports Complete resolution', async () => {
  const phantom = await generatePeriapicalCbctPhantom();
  const t1Vol = await decodeNiftiVolume(phantom.t1NiftiGzBytes);
  const t2Vol = await decodeNiftiVolume(phantom.t1NiftiGzBytes);

  // Missing t2SeedRasMm blocks comparison
  const noSeed = analyzePeriapicalCbct(t1Vol, phantom.seedRasMm, { t2Vol });
  assert.equal(noSeed.comparison.blocked, true);
  assert.equal(noSeed.comparison.healingReductionPct, null);
  assert.ok(!/Complete resolution/i.test(noSeed.comparison.healingCategory));

  // Shifted T2 seed landing on dense bone (680 HU) blocks healing percentage instead of claiming 100% healed
  const missedSeed = analyzePeriapicalCbct(t1Vol, phantom.seedRasMm, {
    t2Vol,
    t2SeedRasMm: [6, 6, -4.5],
  });
  assert.equal(missedSeed.t2.seedOutsideRange, true);
  assert.equal(missedSeed.comparison.blocked, true);
  assert.equal(missedSeed.comparison.healingReductionPct, null);
  assert.ok(!/Complete resolution/i.test(missedSeed.comparison.healingCategory));

  assert.equal(classifyCbctpai(0).score, 0);
  assert.equal(classifyCbctpai(0.8).score, 1);
  assert.equal(classifyCbctpai(1.6).score, 2);
  assert.equal(classifyCbctpai(3.2).score, 3);
  assert.equal(classifyCbctpai(6.5).score, 4);
  assert.equal(classifyCbctpai(9.4).score, 5);
  assert.throws(() => validatePeriapicalOptions({ lowerHu: 100, upperHu: 50 }), /lowerHu/);
  assert.throws(() => validatePeriapicalOptions({ maxRadiusMm: 2 }), /maxRadiusMm/);
});
