import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertNiftiFileSize,
  buildCurvedMpr,
  decodeNiftiVolume,
  encodeNiftiGz,
  encodeNiftiVolume,
  extractObliqueSlice,
  extractOrthoSlice,
  gunzipBounded,
  gzipBytes,
  invertAffine4x4,
  maskToBinaryStl,
  regionGrow3d,
  resampleArchSpline3d,
  sampleVolumeWorld,
  spacingFromAffine,
  traceTubularCenterline,
  tubeToBinaryStl,
  voxelToWorld,
  worldToVoxel,
} from '../src/volume3d.js';
import {
  generateAirwaySinusCbctPhantom,
  generateMandibleCbctPhantom,
  generateThirdMolarCbctPhantom,
  generateTmjCbctPhantom,
} from '../src/phantoms3d.js';
import { encodeRgbaToPng, sliceToRgba } from '../src/mprViewer.js';

test('NIfTI-1 encode/decode round-trip preserves anisotropic affine, datatype scaling, and values', async () => {
  const dims = [10, 12, 8];
  const affine = [
    0.4, 0, 0, -2.0,
    0, 0.6, 0, -3.6,
    0, 0, 1.2, -4.8,
    0, 0, 0, 1,
  ];
  const data = new Float32Array(10 * 12 * 8);
  for (let k = 0; k < 8; k++) {
    for (let j = 0; j < 12; j++) {
      for (let i = 0; i < 10; i++) {
        data[i + j * 10 + k * 120] = -1000 + i * 100 + j * 20 + k * 5;
      }
    }
  }
  const gz = await encodeNiftiGz({ dims, affine, data, datatype: 'INT16', descrip: 'Anisotropic test' });
  const vol = await decodeNiftiVolume(gz);

  assert.deepEqual(vol.dims, dims);
  assert.equal(vol.affineSource, 'sform');
  assert.equal(vol.datatype, 'INT16');
  assert.equal(vol.descrip, 'Anisotropic test');
  assert.ok(Math.abs(vol.spacing[0] - 0.4) < 1e-5);
  assert.ok(Math.abs(vol.spacing[1] - 0.6) < 1e-5);
  assert.ok(Math.abs(vol.spacing[2] - 1.2) < 1e-5);
  assert.ok(Math.abs(vol.voxelVolumeMm3 - 0.4 * 0.6 * 1.2) < 1e-5);

  // Round-trip affine inverse check
  const w = voxelToWorld(vol.affine, 4, 5, 3);
  const v = worldToVoxel(vol.invAffine, w[0], w[1], w[2]);
  assert.ok(Math.abs(v[0] - 4) < 1e-5);
  assert.ok(Math.abs(v[1] - 5) < 1e-5);
  assert.ok(Math.abs(v[2] - 3) < 1e-5);

  const sampled = sampleVolumeWorld(vol, w[0], w[1], w[2]);
  assert.equal(Math.round(sampled), -1000 + 400 + 100 + 15);
});

test('NIfTI-1 pre-allocation guards reject oversized files, gzip bombs, and excessive voxel counts', async () => {
  assert.throws(() => assertNiftiFileSize(200 * 1024 * 1024, 128 * 1024 * 1024), /exceeds/);
  assert.throws(() => assertNiftiFileSize(0), /empty/);

  // Compress 256 KiB of zeros and decode with a 64 KiB inflation budget
  const zeros = new Uint8Array(256 * 1024);
  const gzBomb = await gzipBytes(zeros);
  assert.ok(gzBomb.byteLength < 2048);
  await assert.rejects(() => gunzipBounded(gzBomb, 64 * 1024), /exceeds/);

  // Header claiming too many voxels fails before voxel buffer allocation
  const raw = encodeNiftiVolume({
    dims: [4, 4, 4],
    affine: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    data: new Float32Array(64),
    datatype: 'UINT8',
  });
  await assert.rejects(() => decodeNiftiVolume(raw, { maxVoxels: 32 }), /voxel limit/);
});

test('invertAffine4x4 handles singular matrix safely and computes exact spacing', () => {
  const singular = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  assert.equal(invertAffine4x4(singular), null);
  const rot = [0, -0.5, 0, 10, 0.5, 0, 0, -5, 0, 0, 0.8, 2, 0, 0, 0, 1];
  const sp = spacingFromAffine(rot);
  assert.ok(Math.abs(sp[0] - 0.5) < 1e-6);
  assert.ok(Math.abs(sp[1] - 0.5) < 1e-6);
  assert.ok(Math.abs(sp[2] - 0.8) < 1e-6);
});

test('Oblique MPR, curved MPR, ortho slice, and RGBA PNG renderer operate cleanly', async () => {
  const mandible = await generateMandibleCbctPhantom();
  const vol = await decodeNiftiVolume(mandible.niiGz);

  const axial = extractOrthoSlice(vol, 'axial', 32);
  assert.equal(axial.width, 96);
  assert.equal(axial.height, 88);

  const pano = buildCurvedMpr(vol, mandible.groundTruth.archControlPointsMm, {
    stepMm: 1.0,
    slabThicknessMm: 6.0,
    slabMode: 'raysum',
  });
  assert.ok(pano.width > 60);
  assert.ok(pano.height > 40);
  assert.ok(pano.totalLengthMm > 70);

  const arch = resampleArchSpline3d(mandible.groundTruth.archControlPointsMm, 1.0);
  const mid = arch.samples[Math.floor(arch.samples.length / 2)];
  const xsec = extractObliqueSlice(vol, {
    centerMm: mid.point,
    uAxisMm: mid.normal,
    vAxisMm: [0, 0, -1],
    widthPx: 48,
    heightPx: 48,
    stepMm: 0.8,
  });
  assert.equal(xsec.data.length, 48 * 48);

  const rgba = sliceToRgba(pano.data, pano.width, pano.height, { windowWidth: 16000, windowCenter: 6000 });
  const png = encodeRgbaToPng(rgba, pano.width, pano.height);
  assert.equal(png[0], 0x89);
  assert.equal(png[1], 0x50);
});

test('3D tubular centerline tracing follows dark mandibular canal inside bone and builds capped binary STL', async () => {
  const mandible = await generateMandibleCbctPhantom();
  const vol = await decodeNiftiVolume(mandible.niiGz);
  const sVox = worldToVoxel(vol.invAffine, ...mandible.groundTruth.rightCanalStartMm);
  const eVox = worldToVoxel(vol.invAffine, ...mandible.groundTruth.rightCanalEndMm);

  const traced = traceTubularCenterline(vol, sVox, eVox, {
    targetIntensity: -220,
    intensitySigma: 280,
    marginVoxels: 10,
  });
  assert.ok(traced.pointsMm.length >= 10);
  // Midpoint intensity along traced canal should stay near dark lumen (< 150 HU), well below cortical bone (~1200 HU)
  const midPt = traced.pointsMm[Math.floor(traced.pointsMm.length / 2)];
  const midHu = sampleVolumeWorld(vol, midPt[0], midPt[1], midPt[2]);
  assert.ok(midHu < 200, `Expected dark lumen midpoint intensity, got ${midHu}`);

  const { stlBytes, triangleCount } = tubeToBinaryStl(traced.pointsMm, 1.5, { radialSegments: 12 });
  assert.equal(stlBytes.byteLength, 84 + triangleCount * 50);
  const dv = new DataView(stlBytes.buffer, stlBytes.byteOffset, stlBytes.byteLength);
  assert.equal(dv.getUint32(80, true), triangleCount);
  assert.ok(triangleCount > 200);
});

test('3D region growing accurately recovers synthetic airway MCA and sinus volume without leaking and exports STL', async () => {
  const phantom = await generateAirwaySinusCbctPhantom();
  const vol = await decodeNiftiVolume(phantom.niiGz);

  // Airway region grow
  const seedAir = worldToVoxel(vol.invAffine, ...phantom.groundTruth.airwaySeedMm);
  const airRes = regionGrow3d(vol, seedAir, {
    minVal: -1050,
    maxVal: -450,
    boundsVox: { x0: 20, x1: 68, y0: 10, y1: 50, z0: 10, z1: 62 },
  });
  assert.equal(airRes.touchedBoundary, false);
  assert.ok(airRes.volumeMm3 > 6000 && airRes.volumeMm3 < 15000);

  // Measure axial cross-sectional area at MCA z=36 (k=36)
  const [nx, ny] = vol.dims;
  const xy = nx * ny;
  let mcaVox = 0;
  for (let i = 0; i < xy; i++) {
    if (airRes.mask[36 * xy + i]) mcaVox++;
  }
  const mcaMm2 = mcaVox * vol.spacing[0] * vol.spacing[1];
  assert.ok(
    Math.abs(mcaMm2 - phantom.groundTruth.expectedMcaMm2) < 12,
    `Expected MCA near ${phantom.groundTruth.expectedMcaMm2} mm^2, got ${mcaMm2}`,
  );

  // Right maxillary sinus region grow
  const seedSinus = worldToVoxel(vol.invAffine, ...phantom.groundTruth.rightSinusSeedMm);
  const sinusRes = regionGrow3d(vol, seedSinus, {
    minVal: -1050,
    maxVal: -450,
  });
  assert.equal(sinusRes.touchedBoundary, false);
  const sinusCm3 = sinusRes.volumeMm3 / 1000;
  assert.ok(
    Math.abs(sinusCm3 - phantom.groundTruth.expectedSinusVolumeCm3) < 0.6,
    `Expected sinus volume near ${phantom.groundTruth.expectedSinusVolumeCm3} cm^3, got ${sinusCm3}`,
  );

  // Export binary STL of sinus mask and verify header + byte length
  const { stlBytes, triangleCount } = maskToBinaryStl(sinusRes.mask, vol);
  assert.equal(stlBytes.byteLength, 84 + triangleCount * 50);
  assert.ok(triangleCount > 1000);
});

test('All four Wave 2 synthetic CBCT phantoms generate deterministically with valid NIfTI-1 headers', async () => {
  const [m1, m2, tmj, m3] = await Promise.all([
    generateMandibleCbctPhantom(),
    generateMandibleCbctPhantom(),
    generateTmjCbctPhantom(),
    generateThirdMolarCbctPhantom(),
  ]);
  assert.deepEqual(m1.niiGz, m2.niiGz);

  const tmjVol = await decodeNiftiVolume(tmj.niiGz);
  assert.deepEqual(tmjVol.dims, [168, 64, 52]);
  const m3Vol = await decodeNiftiVolume(m3.niiGz);
  assert.deepEqual(m3Vol.dims, [80, 80, 64]);
});
