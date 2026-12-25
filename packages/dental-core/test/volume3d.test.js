import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertNiftiFileSize,
  buildCurvedMpr,
  canonicalizeVolumeToRas,
  decodeNiftiVolume,
  deriveOrthoOrientationLabels,
  encodeNiftiGz,
  encodeNiftiVolume,
  extractAnatomicalSlice,
  extractObliqueSlice,
  extractOrthoSlice,
  gunzipBounded,
  gzipBytes,
  invertAffine4x4,
  maskToBinaryStl,
  regionGrow3d,
  resampleArchSpline3d,
  resolveAnatomicalAxes,
  sampleVolumeWorld,
  selectSingleConvertedVolume,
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
  assert.equal(axial.depth, vol.dims[2]);

  const coronal = extractOrthoSlice(vol, 'coronal', 44);
  assert.equal(coronal.width, 96);
  assert.equal(coronal.height, vol.dims[2]);
  assert.equal(coronal.depth, 88);

  const sagittal = extractOrthoSlice(vol, 'sagittal', 48);
  assert.equal(sagittal.width, 88);
  assert.equal(sagittal.height, vol.dims[2]);
  assert.equal(sagittal.depth, 96);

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

test('NIfTI-1 decoder honors scl_slope=0 ignoring scl_inter, rejects vox_offset<352, bitpix mismatch, and Float32 overflow', async () => {
  const base = encodeNiftiVolume({
    dims: [2, 2, 2],
    affine: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    data: new Float32Array([123, 0, 0, 0, 0, 0, 0, 0]),
    datatype: 'INT16',
  });
  // scl_slope=0, scl_inter=500 -> per NIfTI-1 spec must NOT add scl_inter
  const slopeZero = new Uint8Array(base);
  const dv0 = new DataView(slopeZero.buffer);
  dv0.setFloat32(112, 0, true);
  dv0.setFloat32(116, 500, true);
  const decoded0 = await decodeNiftiVolume(slopeZero);
  assert.equal(decoded0.data[0], 123);

  // vox_offset < 352 (348, 0, -4) on single-file n+1 must be rejected
  for (const invalidOff of [348, 0, -4]) {
    const badOffset = new Uint8Array(base);
    new DataView(badOffset.buffer).setFloat32(108, invalidOff, true);
    await assert.rejects(() => decodeNiftiVolume(badOffset), /vox_offset/);
  }

  // mismatched bitpix must be rejected
  const badBitpix = new Uint8Array(base);
  new DataView(badBitpix.buffer).setInt16(72, 32, true);
  await assert.rejects(() => decodeNiftiVolume(badBitpix), /bitpix/);

  // Float32 overflow from scl_slope must be rejected
  const overflow = new Uint8Array(base);
  new DataView(overflow.buffer).setFloat32(112, 1e38, true);
  await assert.rejects(() => decodeNiftiVolume(overflow), /Float32/);
});

test('Oblique 45-deg curved MPR spans all 8 corners and reversed arch keeps outward buccal normals', async () => {
  const s = Math.SQRT1_2;
  const affine = [
    s, 0, -s, 0,
    0, 1, 0, 0,
    s, 0, s, 0,
    0, 0, 0, 1,
  ];
  const raw = encodeNiftiVolume({
    dims: [3, 3, 3],
    affine,
    data: new Float32Array(27).fill(500),
    datatype: 'FLOAT32',
  });
  const vol = await decodeNiftiVolume(raw);
  const pano = buildCurvedMpr(vol, [[0, 0, 0], [0, 2, 0]], { stepMm: 0.5, slabThicknessMm: 0 });
  assert.ok(pano.zMaxMm - pano.zMinMm > 2.5, `Expected full oblique Z span, got [${pano.zMinMm}, ${pano.zMaxMm}]`);

  // Reversed arch control points must keep outward buccal normals pointing away from arch centroid
  const fwd = [[-20, 0, 0], [-15, 18, 0], [0, 25, 0], [15, 18, 0], [20, 0, 0]];
  const rev = [...fwd].reverse();
  const sFwd = resampleArchSpline3d(fwd, 2.0).samples;
  const sRev = resampleArchSpline3d(rev, 2.0).samples;
  // At apex (0, 25, 0), outward buccal normal must point in +Y for both orderings
  const midFwd = sFwd[Math.floor(sFwd.length / 2)];
  const midRev = sRev[Math.floor(sRev.length / 2)];
  assert.ok(midFwd.normal[1] > 0.9, `Forward apex normal should point +Y, got ${midFwd.normal}`);
  assert.ok(midRev.normal[1] > 0.9, `Reversed apex normal should point +Y, got ${midRev.normal}`);
});

test('tubeToBinaryStl produces outward-wound sidewalls with positive signed volume (+pi*r^2*L)', () => {
  const r = 1.5;
  const L = 20;
  const { stlBytes, triangleCount } = tubeToBinaryStl([[0, 0, 0], [0, 0, L]], r, { radialSegments: 32 });
  const dv = new DataView(stlBytes.buffer, stlBytes.byteOffset, stlBytes.byteLength);
  let signedVol6 = 0;
  for (let t = 0; t < triangleCount; t++) {
    const o = 84 + t * 50;
    const ax = dv.getFloat32(o + 12, true);
    const ay = dv.getFloat32(o + 16, true);
    const az = dv.getFloat32(o + 20, true);
    const bx = dv.getFloat32(o + 24, true);
    const by = dv.getFloat32(o + 28, true);
    const bz = dv.getFloat32(o + 32, true);
    const cx = dv.getFloat32(o + 36, true);
    const cy = dv.getFloat32(o + 40, true);
    const cz = dv.getFloat32(o + 44, true);
    signedVol6 += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  const signedVol = signedVol6 / 6;
  const analytic = Math.PI * r * r * L;
  assert.ok(signedVol > 0, `Expected positive signed volume (outward winding), got ${signedVol}`);
  assert.ok(Math.abs(signedVol - analytic) / analytic < 0.02, `Expected ~${analytic.toFixed(2)}, got ${signedVol.toFixed(2)}`);
});

test('regionGrow3d detects k=0/k=nz-1 leaks and enforces rotated worldZBounds; Dijkstra enforces maxExpanded & reachedTarget', async () => {
  // Rotated 5x5x5 where world Z = i (0..4)
  const affine = [
    0, 0, 1, 0,
    0, 1, 0, 0,
    1, 0, 0, 0,
    0, 0, 0, 1,
  ];
  const raw = encodeNiftiVolume({
    dims: [5, 5, 5],
    affine,
    data: new Float32Array(125).fill(-900),
    datatype: 'INT16',
  });
  const vol = await decodeNiftiVolume(raw);
  // Restrict world Z to [1.9, 2.1] -> only i=2 plane (25 voxels)
  const grown = regionGrow3d(vol, [2, 2, 2], { minVal: -1000, maxVal: -400, worldZBounds: [1.9, 2.1] });
  assert.equal(grown.voxelCount, 25);
  assert.equal(grown.touchedBoundary, true);

  // Separate k=0 leak check on non-touching i,j interior column
  const raw2 = encodeNiftiVolume({
    dims: [5, 5, 5],
    affine: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    data: new Float32Array(125).fill(500),
    datatype: 'INT16',
  });
  const vol2 = await decodeNiftiVolume(raw2);
  vol2.data[2 + 2 * 5 + 0 * 25] = -900;
  vol2.data[2 + 2 * 5 + 1 * 25] = -900;
  const leakK0 = regionGrow3d(vol2, [2, 2, 1], { minVal: -1000, maxVal: -400 });
  assert.equal(leakK0.touchedBoundary, true);

  // Dijkstra exact maxExpanded=1 and reachedTarget=false
  const dRes = traceTubularCenterline(vol2, [0, 0, 0], [4, 4, 4], { maxExpanded: 1 });
  assert.equal(dRes.expandedVoxels, 1);
  assert.equal(dRes.reachedTarget, false);
});

test('gunzipBounded rejects cleanly without hanging on mid-stream abort', async () => {
  const payload = new Uint8Array(512 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
  const gz = await gzipBytes(payload);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => gunzipBounded(gz, 1024 * 1024, ac.signal), /cancelled/i);
});

test('decodeNiftiVolume replaces NaN background voxels with volume minimum and warns while still rejecting Infinity and all-NaN volumes', async () => {
  const affine = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const withNan = new Float32Array([Number.NaN, -1000, 400, Number.NaN, 1200, -500, Number.NaN, 0]);
  const rawNan = encodeNiftiVolume({ dims: [2, 2, 2], affine, data: withNan, datatype: 'FLOAT32' });
  const vol = await decodeNiftiVolume(rawNan);
  assert.equal(vol.data[0], -1000);
  assert.equal(vol.data[3], -1000);
  assert.equal(vol.data[6], -1000);
  assert.equal(vol.data[2], 400);
  assert.equal(vol.data[4], 1200);
  assert.equal(vol.minVal, -1000);
  assert.equal(vol.maxVal, 1200);
  assert.ok(vol.warnings.some((w) => /3 NaN voxel/i.test(w) && /-1000/.test(w)));

  const withInf = new Float32Array([0, Number.POSITIVE_INFINITY, 1, 2, 3, 4, 5, 6]);
  const rawInf = encodeNiftiVolume({ dims: [2, 2, 2], affine, data: withInf, datatype: 'FLOAT32' });
  await assert.rejects(() => decodeNiftiVolume(rawInf), /Float32/);

  const allNan = new Float32Array(8).fill(Number.NaN);
  const rawAllNan = encodeNiftiVolume({ dims: [2, 2, 2], affine, data: allNan, datatype: 'FLOAT32' });
  await assert.rejects(() => decodeNiftiVolume(rawAllNan), /only NaN/i);
});

test('deriveOrthoOrientationLabels and extractAnatomicalSlice stay consistent across RAS, LAS, LPS, and ASR storages', () => {
  // RAS, LAS, LPS axial edge labels
  assert.deepEqual(
    deriveOrthoOrientationLabels([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 'axial'),
    { left: 'L', right: 'R', top: 'A', bottom: 'P' },
  );
  assert.deepEqual(
    deriveOrthoOrientationLabels([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 'axial'),
    { left: 'R', right: 'L', top: 'A', bottom: 'P' },
  );
  assert.deepEqual(
    deriveOrthoOrientationLabels([-1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 'axial'),
    { left: 'R', right: 'L', top: 'P', bottom: 'A' },
  );

  // Build one asymmetric 3D phantom in RAS (dims 4x5x6) and store it as RAS, LAS, LPS, and ASR
  const [nx, ny, nz] = [4, 5, 6];
  const rasData = new Float32Array(nx * ny * nz);
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        rasData[i + j * nx + k * nx * ny] = 100 * i + 10 * j + k;
      }
    }
  }
  const makeVol = (dims, affine, data) => ({
    dims,
    spacing: spacingFromAffine(affine),
    affine,
    invAffine: invertAffine4x4(affine),
    data,
  });
  const rasVol = makeVol([nx, ny, nz], [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], rasData);

  const lasData = new Float32Array(nx * ny * nz);
  const lpsData = new Float32Array(nx * ny * nz);
  const asrData = new Float32Array(ny * nz * nx);
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const val = rasData[i + j * nx + k * nx * ny];
        lasData[(nx - 1 - i) + j * nx + k * nx * ny] = val;
        lpsData[(nx - 1 - i) + (ny - 1 - j) * nx + k * nx * ny] = val;
        // ASR: axis 0 = +A (j), axis 1 = +S (k), axis 2 = +R (i)
        asrData[j + k * ny + i * ny * nz] = val;
      }
    }
  }
  const lasVol = makeVol([nx, ny, nz], [-1, 0, 0, nx - 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], lasData);
  const lpsVol = makeVol([nx, ny, nz], [-1, 0, 0, nx - 1, 0, -1, 0, ny - 1, 0, 0, 1, 0, 0, 0, 0, 1], lpsData);
  const asrVol = makeVol([ny, nz, nx], [0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1], asrData);

  assert.deepEqual(resolveAnatomicalAxes(asrVol.affine), {
    r: { axis: 2, sign: 1 },
    a: { axis: 0, sign: 1 },
    s: { axis: 1, sign: 1 },
  });

  for (const [plane, idx] of [['axial', 3], ['coronal', 2], ['sagittal', 1]]) {
    const ref = extractAnatomicalSlice(rasVol, plane, idx);
    for (const altVol of [lasVol, lpsVol, asrVol]) {
      const got = extractAnatomicalSlice(altVol, plane, idx);
      assert.equal(got.width, ref.width);
      assert.equal(got.height, ref.height);
      assert.equal(got.depth, ref.depth);
      assert.deepEqual(got.labels, ref.labels);
      assert.deepEqual(Array.from(got.data), Array.from(ref.data));
    }
  }
});

test('traceTubularCenterline traces a 42 mm canal at 0.25 mm spacing with default scaled budget and A* heuristic', () => {
  const [nx, ny, nz] = [200, 64, 64];
  const sp = 0.25;
  const affine = [sp, 0, 0, 0, 0, sp, 0, 0, 0, 0, sp, 0, 0, 0, 0, 1];
  const data = new Float32Array(nx * ny * nz).fill(450);
  const xy = nx * ny;
  // Carve a 42 mm dark canal lumen (radius 1.4 mm, -200 HU) along X from x=4 to x=46 mm
  for (let k = 0; k < nz; k++) {
    const z = k * sp;
    if (Math.abs(z - 8.0) > 2.0) continue;
    for (let j = 0; j < ny; j++) {
      const y = j * sp;
      if (Math.abs(y - 8.0) > 2.0) continue;
      for (let i = 16; i <= 184; i++) {
        if (Math.hypot(y - 8.0, z - 8.0) <= 1.4) {
          data[i + j * nx + k * xy] = -200;
        }
      }
    }
  }
  const vol = {
    dims: [nx, ny, nz],
    spacing: [sp, sp, sp],
    voxelVolumeMm3: sp ** 3,
    affine,
    invAffine: invertAffine4x4(affine),
    data,
  };
  const res = traceTubularCenterline(vol, [16, 32, 32], [184, 32, 32], { targetIntensity: -200 });
  assert.equal(res.reachedTarget, true);
  assert.ok(res.maxExpanded > 400_000, `expected scaled default budget > 400k at 0.25 mm, got ${res.maxExpanded}`);
  assert.ok(res.pointsMm.length > 100);
  const mid = res.pointsMm[Math.floor(res.pointsMm.length / 2)];
  assert.ok(sampleVolumeWorld(vol, mid[0], mid[1], mid[2]) < 0);
});

test('deriveOrthoOrientationLabels and resolveAnatomicalAxes accept Float32Array and Float64Array affines', () => {
  const las = [-0.5, 0, 0, 10, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1];
  const asr = [0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1];
  assert.deepEqual(
    deriveOrthoOrientationLabels(Float64Array.from(las), 'axial'),
    deriveOrthoOrientationLabels(las, 'axial'),
  );
  assert.deepEqual(
    deriveOrthoOrientationLabels(Float32Array.from(las), 'coronal'),
    deriveOrthoOrientationLabels(las, 'coronal'),
  );
  assert.deepEqual(
    resolveAnatomicalAxes(Float64Array.from(asr)),
    resolveAnatomicalAxes(asr),
  );
});

test('traceTubularCenterline stops early when target region is separated by solid cortical bone', () => {
  const [nx, ny, nz] = [140, 70, 70];
  const sp = 0.2;
  const affine = [sp, 0, 0, 0, 0, sp, 0, 0, 0, 0, sp, 0, 0, 0, 0, 1];
  const data = new Float32Array(nx * ny * nz).fill(1500);
  const vol = {
    dims: [nx, ny, nz],
    spacing: [sp, sp, sp],
    voxelVolumeMm3: sp ** 3,
    affine,
    invAffine: invertAffine4x4(affine),
    data,
  };
  const t0 = performance.now();
  const res = traceTubularCenterline(vol, [10, 35, 35], [130, 35, 35], { targetIntensity: -50 });
  const elapsedMs = performance.now() - t0;
  assert.equal(res.reachedTarget, false);
  assert.equal(res.expandedVoxels, 0);
  assert.ok(elapsedMs < 2000, `expected early abort in < 2 s, took ${elapsedMs.toFixed(0)} ms`);
});

test('selectSingleConvertedVolume ignores scout/localizer slices with notice while still refusing two 3D volumes', async () => {
  const one = { name: 'series_1.nii.gz' };
  const single = await selectSingleConvertedVolume([one]);
  assert.equal(single.file, one);
  assert.equal(single.warning, null);
  assert.deepEqual(single.ignored, []);

  await assert.rejects(() => selectSingleConvertedVolume([]), /did not produce/i);

  const makeNiiFile = async (dims, name, gz = false) => {
    const data = new Float32Array(dims[0] * dims[1] * dims[2]).fill(-1000);
    const affine = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const bytes = gz
      ? await encodeNiftiGz({ dims, affine, data, datatype: 'INT16' })
      : encodeNiftiVolume({ dims, affine, data, datatype: 'INT16' });
    return new File([bytes], name);
  };

  const cbct = await makeNiiFile([16, 16, 20], 'jaw_cbct.nii');
  const cbctB = await makeNiiFile([16, 16, 18], 'sharp_cbct.nii');
  const scout1 = await makeNiiFile([16, 16, 1], 'Scout_localizer.nii');
  const scoutGz = await makeNiiFile([16, 16, 3], 'localizer_3slice.nii.gz', true);

  // Scout before or after a single 3D CBCT loads the 3D CBCT and names the ignored scout
  for (const pair of [[scout1, cbct], [cbct, scout1], [scoutGz, cbct]]) {
    const picked = await selectSingleConvertedVolume(pair);
    assert.equal(picked.file, cbct);
    assert.equal(picked.ignored.length, 1);
    assert.match(picked.warning, new RegExp(picked.ignored[0].name.replace('.', '\\.')));
    assert.match(picked.warning, /jaw_cbct\.nii/);
  }

  // Control: two real 3D volumes (or unreadable mock entries) must still be refused
  await assert.rejects(
    () => selectSingleConvertedVolume([cbct, cbctB]),
    /2 volumes.*jaw_cbct\.nii.*sharp_cbct\.nii/i,
  );
  await assert.rejects(
    () => selectSingleConvertedVolume([{ name: 'right_half.nii' }, { name: 'left_half.nii' }]),
    /2 volumes.*right_half\.nii.*left_half\.nii/i,
  );
});

test('canonicalizeVolumeToRas reorders all 48 axis orders to RAS+ without resampling and preserves world coordinates', () => {
  const [nx, ny, nz] = [4, 5, 6];
  const baseAff = [0.7, 0, 0, -10, 0, 0.8, 0, -15, 0, 0, 1.1, -20, 0, 0, 0, 1];
  const baseData = new Float32Array(nx * ny * nz);
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        baseData[i + j * nx + k * nx * ny] = i * 100 + j * 10 + k;
      }
    }
  }
  const rasVol = {
    dims: [nx, ny, nz],
    affine: baseAff,
    invAffine: invertAffine4x4(baseAff),
    spacing: spacingFromAffine(baseAff),
    data: baseData,
  };
  // Already RAS+ returns the same volume reference with zero allocation
  assert.equal(canonicalizeVolumeToRas(rasVol), rasVol);

  const perms = [
    [0, 1, 2], [0, 2, 1], [1, 0, 2],
    [1, 2, 0], [2, 0, 1], [2, 1, 0],
  ];
  const baseDims = [nx, ny, nz];
  const baseStrides = [1, nx, nx * ny];
  for (const perm of perms) {
    for (let mask = 0; mask < 8; mask++) {
      const flips = [(mask & 1) !== 0, (mask & 2) !== 0, (mask & 4) !== 0];
      const pDims = [baseDims[perm[0]], baseDims[perm[1]], baseDims[perm[2]]];
      const pAff = [0, 0, 0, baseAff[3], 0, 0, 0, baseAff[7], 0, 0, 0, baseAff[11], 0, 0, 0, 1];
      for (let c = 0; c < 3; c++) {
        const src = perm[c];
        const sign = flips[c] ? -1 : 1;
        for (let r = 0; r < 3; r++) {
          pAff[r * 4 + c] = sign * baseAff[r * 4 + src];
          if (flips[c]) pAff[r * 4 + 3] += (baseDims[src] - 1) * baseAff[r * 4 + src];
        }
      }
      const pData = new Float32Array(baseData.length);
      const [px, py, pz] = pDims;
      for (let k = 0; k < pz; k++) {
        const srcK = flips[2] ? pz - 1 - k : k;
        for (let j = 0; j < py; j++) {
          const srcJ = flips[1] ? py - 1 - j : j;
          for (let i = 0; i < px; i++) {
            const srcI = flips[0] ? px - 1 - i : i;
            pData[i + j * px + k * px * py] = baseData[
              srcI * baseStrides[perm[0]] + srcJ * baseStrides[perm[1]] + srcK * baseStrides[perm[2]]
            ];
          }
        }
      }
      const canon = canonicalizeVolumeToRas({
        dims: pDims,
        affine: pAff,
        invAffine: invertAffine4x4(pAff),
        spacing: spacingFromAffine(pAff),
        data: pData,
      });
      assert.deepEqual(canon.dims, [nx, ny, nz]);
      assert.deepEqual(resolveAnatomicalAxes(canon.affine), {
        r: { axis: 0, sign: 1 },
        a: { axis: 1, sign: 1 },
        s: { axis: 2, sign: 1 },
      });
      for (let idx = 0; idx < baseData.length; idx++) {
        assert.equal(canon.data[idx], baseData[idx]);
      }
      for (let m = 0; m < 16; m++) {
        assert.ok(Math.abs(canon.affine[m] - baseAff[m]) < 1e-6);
      }
    }
  }
});
