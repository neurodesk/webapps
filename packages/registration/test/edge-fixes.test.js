import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { loadRegistration } from '../src/node.js';

// Build an uncompressed float32 NIfTI-1 volume with configurable dims, sform/qform, and voxel generator.
function makeNifti({
  dims = [16, 16, 16],
  frames = 1,
  sformCode = 1,
  qformCode = 1,
  sformOffset = [-16, -16, -16],
  qformOffset = [-16, -16, -16],
  shearXY = 0,
  value = (x, y, z) => 100 * Math.exp(-((x - 7) ** 2 + (y - 7) ** 2 + (z - 7) ** 2) / 14),
} = {}) {
  const [nx, ny, nz] = dims;
  const voxels = nx * ny * nz * frames;
  const bytes = new Uint8Array(352 + voxels * 4);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  view.setInt16(40, frames > 1 ? 4 : 3, true);
  view.setInt16(42, nx, true);
  view.setInt16(44, ny, true);
  view.setInt16(46, nz, true);
  view.setInt16(48, frames, true);
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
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
          view.setFloat32(off, value(x, y, z, t), true);
          off += 4;
        }
      }
    }
  }
  return bytes;
}

function readSformOffset(niftiBytes) {
  const raw = niftiBytes[0] === 0x1f && niftiBytes[1] === 0x8b ? gunzipSync(niftiBytes) : niftiBytes;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  return [view.getFloat32(292, true), view.getFloat32(308, true), view.getFloat32(324, true)];
}

test('n-reg-01: 4D moving or fixed volumes are refused while 3D controls succeed', async () => {
  const ants = await loadRegistration();
  const fixed3d = makeNifti();
  const moving4d = makeNifti({ frames: 4 });
  assert.throws(() => ants.register({ fixed: fixed3d, moving: moving4d }), /4 volumes \(4D\)/);
  assert.throws(() => ants.register({ fixed: moving4d, moving: fixed3d }), /4 volumes \(4D\)/);

  const ok = ants.registerWithArgs({
    fixed: fixed3d,
    moving: fixed3d,
    buildArgs: (f, m, prefix, out) => [
      '--dimensionality', '3', '--float', '1', '--random-seed', '42',
      '-r', `[${f},${m},1]`,
      '--metric', `mattes[${f},${m},1,32,regular,0.2]`,
      '--transform', 'Affine[0.25]',
      '--convergence', '10', '--smoothing-sigmas', '0', '--shrink-factors', '1',
      '-u', '0', '-z', '1', '--output', `[${prefix},${out}]`,
    ],
  });
  assert.ok(ok.warped.byteLength > 352);
});

test('n-reg-02: conflicting sform_code=2 and qform_code=1 preserves the sform grid in ANTs output', async () => {
  const ants = await loadRegistration();
  const expectedOffset = [-40, -52, -30];
  const fixed = makeNifti({ sformCode: 2, qformCode: 1, sformOffset: expectedOffset, qformOffset: [0, 0, 0] });
  const moving = makeNifti({ sformCode: 2, qformCode: 1, sformOffset: expectedOffset, qformOffset: [0, 0, 0] });
  const result = ants.registerWithArgs({
    fixed,
    moving,
    buildArgs: (f, m, prefix, out) => [
      '--dimensionality', '3', '--float', '1', '--random-seed', '42',
      '-r', `[${f},${m},1]`,
      '--metric', `mattes[${f},${m},1,32,regular,0.2]`,
      '--transform', 'Affine[0.25]',
      '--convergence', '10', '--smoothing-sigmas', '0', '--shrink-factors', '1',
      '-u', '0', '-z', '1', '--output', `[${prefix},${out}]`,
    ],
  });
  const gotOffset = readSformOffset(result.warped);
  for (let axis = 0; axis < 3; axis += 1) {
    assert.ok(
      Math.abs(gotOffset[axis] - expectedOffset[axis]) < 1e-3,
      `axis ${axis}: expected ${expectedOffset[axis]}, got ${gotOffset[axis]}`,
    );
  }
});

test('n-reg-04: ITK C++ exceptions become readable Error messages instead of bare pointer numbers', async () => {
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

  // Constant/empty image is also refused with a clear message instead of a pointer number.
  const empty = makeNifti({ value: () => 0 });
  assert.throws(() => ants.register({ fixed: img, moving: empty }), /no intensity variation/i);
});

test('n-reg-05: sheared sform without qform is refused with an actionable message', async () => {
  const ants = await loadRegistration();
  const normal = makeNifti();
  const sheared = makeNifti({ sformCode: 1, qformCode: 0, shearXY: 0.3 });
  assert.throws(() => ants.register({ fixed: normal, moving: sheared }), /not orthonormal \(sheared\)/);
  assert.throws(
    () => ants.applyTransforms({ fixed: sheared, moving: normal, transforms: [{ name: 'a.mat', bytes: new Uint8Array(4) }] }),
    /not orthonormal \(sheared\)/,
  );
});
