import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { loadRegistration } from '../src/node.js';

// Build an uncompressed NIfTI-1 volume with configurable dims, datatype, sform/qform, and voxel generator.
function makeNifti({
  dims = [16, 16, 16],
  frames = 1,
  datatype = 16,
  sformCode = 1,
  qformCode = 1,
  sformOffset = [-16, -16, -16],
  qformOffset = [-16, -16, -16],
  shearXY = 0,
  value = (x, y, z) => 100 * Math.exp(-((x - 7) ** 2 + (y - 7) ** 2 + (z - 7) ** 2) / 14),
} = {}) {
  const [nx, ny, nz] = dims;
  const voxels = nx * ny * nz * frames;
  const bytesPerVoxel = datatype === 1024 ? 8 : 4;
  const bytes = new Uint8Array(352 + voxels * bytesPerVoxel);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  view.setInt16(40, frames > 1 ? 4 : 3, true);
  view.setInt16(42, nx, true);
  view.setInt16(44, ny, true);
  view.setInt16(46, nz, true);
  view.setInt16(48, frames, true);
  view.setInt16(70, datatype, true);
  view.setInt16(72, bytesPerVoxel * 8, true);
  view.setFloat32(76, 1, true);
  view.setFloat32(80, 2, true);
  view.setFloat32(84, 2, true);
  view.setFloat32(88, 2, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setUint8(123, 2);
  view.setInt16(252, qformCode, true);
  view.setInt16(254, sformCode, true);
  view.setFloat32(268, qformOffset[0], true);
  view.setFloat32(272, qformOffset[1], true);
  view.setFloat32(276, qformOffset[2], true);
  view.setFloat32(280, 2, true);
  view.setFloat32(284, shearXY, true);
  view.setFloat32(292, sformOffset[0], true);
  view.setFloat32(300, 2, true);
  view.setFloat32(308, sformOffset[1], true);
  view.setFloat32(320, 2, true);
  view.setFloat32(324, sformOffset[2], true);
  bytes.set([0x6e, 0x2b, 0x31, 0x00], 344);
  let off = 352;
  for (let t = 0; t < frames; t += 1) {
    for (let z = 0; z < nz; z += 1) {
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          const v = value(x, y, z, t);
          if (datatype === 1024) view.setBigInt64(off, BigInt(Math.round(v)), true);
          else view.setFloat32(off, v, true);
          off += bytesPerVoxel;
        }
      }
    }
  }
  return bytes;
}

function fastAffineArgs(f, m, prefix, out) {
  return [
    '--dimensionality', '3', '--float', '1', '--random-seed', '42',
    '-r', `[${f},${m},1]`,
    '--metric', `mattes[${f},${m},1,32,regular,0.2]`,
    '--transform', 'Affine[0.25]',
    '--convergence', '10', '--smoothing-sigmas', '0', '--shrink-factors', '1',
    '-u', '0', '-z', '1', '--output', `[${prefix},${out}]`,
  ];
}

function readSformOffset(niftiBytes) {
  const raw = niftiBytes[0] === 0x1f && niftiBytes[1] === 0x8b ? gunzipSync(niftiBytes) : niftiBytes;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  return [view.getFloat32(292, true), view.getFloat32(308, true), view.getFloat32(324, true)];
}

test('4D moving or fixed volumes are refused while 3D and int64 controls succeed', async () => {
  const ants = await loadRegistration();
  const fixed3d = makeNifti();
  const moving4d = makeNifti({ frames: 4 });
  assert.throws(() => ants.register({ fixed: fixed3d, moving: moving4d }), /4 volumes \(4D\)/);
  assert.throws(() => ants.register({ fixed: moving4d, moving: fixed3d }), /4 volumes \(4D\)/);

  const ok = ants.registerWithArgs({ fixed: fixed3d, moving: fixed3d, buildArgs: fastAffineArgs });
  assert.ok(ok.warped.byteLength > 352);

  // int64 (datatype 1024) control registers cleanly.
  const movingInt64 = makeNifti({ datatype: 1024 });
  const okInt64 = ants.registerWithArgs({ fixed: fixed3d, moving: movingInt64, buildArgs: fastAffineArgs });
  assert.ok(okInt64.warped.byteLength > 352);
});

test('conflicting sform_code=2 and qform_code=1 preserves the sform grid and warns about native ANTs transforms', async () => {
  const ants = await loadRegistration();
  const expectedOffset = [-40, -52, -30];
  const fixed = Buffer.from(makeNifti({ sformCode: 2, qformCode: 1, sformOffset: expectedOffset, qformOffset: [0, 0, 0] }));
  const moving = Buffer.from(makeNifti({ sformCode: 2, qformCode: 1, sformOffset: expectedOffset, qformOffset: [0, 0, 0] }));
  const fixedSnapshot = Uint8Array.from(fixed);
  const movingSnapshot = Uint8Array.from(moving);
  const result = ants.registerWithArgs({ fixed, moving, buildArgs: fastAffineArgs });
  assert.deepEqual(new Uint8Array(fixed), fixedSnapshot, 'harmonizing fixed Buffer must not mutate caller bytes');
  assert.deepEqual(new Uint8Array(moving), movingSnapshot, 'harmonizing moving Buffer must not mutate caller bytes');
  const gotOffset = readSformOffset(result.warped);
  for (let axis = 0; axis < 3; axis += 1) {
    assert.ok(
      Math.abs(gotOffset[axis] - expectedOffset[axis]) < 1e-3,
      `axis ${axis}: expected ${expectedOffset[axis]}, got ${gotOffset[axis]}`,
    );
  }
  assert.ok(
    result.notices.some((n) => /rewritten to match sform/i.test(n) && /native ANTs/i.test(n)),
    `expected sform/qform rewrite notice mentioning native ANTs, got ${JSON.stringify(result.notices)}`,
  );
});

test('NaN-background brain images are sanitized to 0 with a notice while all-NaN and constant images are refused', async () => {
  const ants = await loadRegistration();
  const brainZero = makeNifti({
    value: (x, y, z) => (Math.hypot(x - 7, y - 7, z - 7) < 5 ? 100 + x * 4 + y * 3 : 0),
  });
  const brainNan = makeNifti({
    value: (x, y, z) => (Math.hypot(x - 7, y - 7, z - 7) < 5 ? 100 + x * 4 + y * 3 : Number.NaN),
  });
  const allNan = makeNifti({ value: () => Number.NaN });
  const empty = makeNifti({ value: () => 0 });

  assert.throws(() => ants.register({ fixed: brainZero, moving: empty }), /no finite intensity variation/i);
  assert.throws(() => ants.register({ fixed: brainZero, moving: allNan }), /no finite intensity variation/i);

  const nanResult = ants.registerWithArgs({ fixed: brainZero, moving: brainNan, buildArgs: fastAffineArgs });
  assert.ok(nanResult.warped.byteLength > 352);
  assert.ok(
    nanResult.notices.some((n) => /Replaced \d+ non-finite voxels? with 0/i.test(n)),
    `expected NaN replacement notice, got ${JSON.stringify(nanResult.notices)}`,
  );
  const zeroResult = ants.registerWithArgs({ fixed: brainZero, moving: brainZero, buildArgs: fastAffineArgs });
  assert.equal(zeroResult.notices.length, 0);
  assert.deepEqual(readSformOffset(nanResult.warped), readSformOffset(zeroResult.warped));

  // CT image with finite minimum < -500 fills NaN with -1000 (not 0 HU water) and names it in the notice.
  const ctNan = makeNifti({
    value: (x, y, z) => (x === 0 && y === 0 ? Number.NaN : (Math.hypot(x - 7, y - 7, z - 7) < 5 ? 1000 : -1000)),
  });
  const ctResult = ants.registerWithArgs({ fixed: brainZero, moving: ctNan, buildArgs: fastAffineArgs });
  assert.ok(
    ctResult.notices.some((n) => /Replaced 16 non-finite voxels with -1000/i.test(n)),
    `expected CT NaN fill notice with -1000, got ${JSON.stringify(ctResult.notices)}`,
  );
});

test('ITK C++ exceptions become readable Error messages instead of bare pointer numbers', async () => {
  const ants = await loadRegistration();
  const img = makeNifti();
  const flirtMat = new TextEncoder().encode('1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n');
  let caught;
  try {
    ants.applyTransforms({
      fixed: img,
      moving: img,
      transforms: [{ name: 'flirt.mat', bytes: flirtMat }],
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error, `expected Error, got ${typeof caught}: ${caught}`);
  assert.doesNotMatch(caught.message, /^\d+$/);
  assert.match(caught.message, /failed to read|MatlabTransformIO|transform/i);
});

test('sheared sform without qform is refused while sheared sform with qform warns and proceeds', async () => {
  const ants = await loadRegistration();
  const normal = makeNifti();
  const shearedNoQform = makeNifti({ sformCode: 1, qformCode: 0, shearXY: 0.3 });
  assert.throws(() => ants.register({ fixed: normal, moving: shearedNoQform }), /not orthonormal \(sheared\)/);
  assert.throws(
    () => ants.applyTransforms({ fixed: shearedNoQform, moving: normal, transforms: [{ name: 'a.mat', bytes: new Uint8Array(4) }] }),
    /not orthonormal \(sheared\)/,
  );

  // Control: sheared sform with a qform warns instead of silently using qform.
  const shearedWithQform = makeNifti({ sformCode: 1, qformCode: 1, shearXY: 0.3 });
  const res = ants.registerWithArgs({ fixed: normal, moving: shearedWithQform, buildArgs: fastAffineArgs });
  assert.ok(res.warped.byteLength > 352);
  assert.ok(
    res.notices.some((n) => /sheared sform.*orthogonal qform/i.test(n)),
    `expected sheared-with-qform warning notice, got ${JSON.stringify(res.notices)}`,
  );
});
