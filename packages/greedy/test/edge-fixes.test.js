import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeRegistrationOverlap,
  MIN_REGISTRATION_OVERLAP,
  registerGreedy,
  registerRigidGreedy,
  resliceAffineGreedy,
} from '../src/index.js';
import { loadGreedySingleThread } from '../src/single.js';

const N = 24;

function makeNifti({
  sformCode = 1,
  qformCode = 1,
  sformOffset = [-24, -24, -24],
  qformOffset = [-24, -24, -24],
  value = (x, y, z) => {
    const r = Math.hypot((x - 12) / 6, (y - 12) / 5, (z - 12) / 4);
    return r < 1 ? 100 + 10 * Math.sin(x / 2) : 0;
  },
} = {}) {
  const bytes = new Uint8Array(352 + 4 * N ** 3);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  for (const [i, d] of [3, N, N, N, 1, 1, 1, 1].entries()) view.setInt16(40 + 2 * i, d, true);
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  for (const [i, p] of [1, 2, 2, 2, 1, 1, 1, 1].entries()) view.setFloat32(76 + 4 * i, p, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setUint8(123, 2);
  view.setInt16(252, qformCode, true);
  view.setInt16(254, sformCode, true);
  view.setFloat32(268, qformOffset[0], true);
  view.setFloat32(272, qformOffset[1], true);
  view.setFloat32(276, qformOffset[2], true);
  view.setFloat32(280, 2, true);
  view.setFloat32(292, sformOffset[0], true);
  view.setFloat32(300, 2, true);
  view.setFloat32(308, sformOffset[1], true);
  view.setFloat32(320, 2, true);
  view.setFloat32(324, sformOffset[2], true);
  bytes.set([0x6e, 0x2b, 0x31, 0x00], 344);
  let off = 352;
  for (let z = 0; z < N; z += 1) {
    for (let y = 0; y < N; y += 1) {
      for (let x = 0; x < N; x += 1) {
        view.setFloat32(off, value(x, y, z), true);
        off += 4;
      }
    }
  }
  return bytes;
}

test('n-seg-1-05: registerRigidGreedy honors initMode:"centers" for off-origin scans and rejects unknown options', async () => {
  const api = await loadGreedySingleThread();
  const fixed = makeNifti({ sformOffset: [-24, -24, -24], qformOffset: [-24, -24, -24] });
  // Same phantom shifted 120 mm off origin (no initial overlap without image-center start).
  const moving = makeNifti({ sformOffset: [96, 96, 96], qformOffset: [96, 96, 96] });

  const matrix = registerRigidGreedy({
    api,
    fixed,
    moving,
    metric: 'NMI',
    iterations: '50x20x0',
    initMode: 'centers',
  });
  const resliced = resliceAffineGreedy({ api, fixed, moving, matrix, interpolation: 'linear' });
  const overlap = computeRegistrationOverlap(fixed, resliced);
  assert.ok(overlap.overlapFraction > 0.9, `expected >0.9 overlap with initMode:"centers", got ${overlap.overlapFraction}`);

  // Unknown options and conflicting options must be rejected loudly.
  assert.throws(
    () => registerRigidGreedy({ api, fixed, moving, bogusOption: true }),
    /Unknown registerRigidGreedy option: bogusOption/,
  );
  assert.throws(
    () => registerRigidGreedy({ api, fixed, moving, initMode: 'bogus' }),
    /initMode must be/,
  );
  assert.throws(
    () => registerRigidGreedy({ api, fixed, moving, initMode: 'centers', initial: '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n' }),
    /Cannot combine/,
  );
});

test('n-reg-02: Greedy preserves sform offset when sform_code=2 and qform_code=2 disagree (like MNI152)', async () => {
  const api = await loadGreedySingleThread();
  const expectedOffset = [-75.8, -110.8, -71.8];
  const fixed = makeNifti({ sformCode: 2, qformCode: 2, sformOffset: expectedOffset, qformOffset: [0, 0, 0] });
  const moving = makeNifti({ sformCode: 1, qformCode: 1, sformOffset: [-24, -24, -24], qformOffset: [-24, -24, -24] });
  const result = registerGreedy({ api, fixed, moving, mode: 'affine', iterations: '20x10x0' });
  const view = new DataView(result.image.buffer, result.image.byteOffset, result.image.byteLength);
  const gotOffset = [view.getFloat32(292, true), view.getFloat32(308, true), view.getFloat32(324, true)];
  for (let axis = 0; axis < 3; axis += 1) {
    assert.ok(
      Math.abs(gotOffset[axis] - expectedOffset[axis]) < 1e-2,
      `axis ${axis}: expected ${expectedOffset[axis]}, got ${gotOffset[axis]}`,
    );
  }
});

test('n-reg-06: Greedy refuses constant images and flags empty or low-overlap registrations', async () => {
  const api = await loadGreedySingleThread();
  const fixed = makeNifti();
  const empty = makeNifti({ value: () => 0 });
  assert.throws(() => registerGreedy({ api, fixed, moving: empty }), /no intensity variation/i);
  assert.throws(() => registerGreedy({ api, fixed: empty, moving: fixed }), /no intensity variation/i);

  const emptyOverlap = computeRegistrationOverlap(fixed, empty);
  assert.equal(emptyOverlap.outputConstant, true);
  assert.equal(emptyOverlap.overlapFraction, 0);
  assert.ok(emptyOverlap.overlapFraction < MIN_REGISTRATION_OVERLAP);

  const alignedOverlap = computeRegistrationOverlap(fixed, fixed);
  assert.equal(alignedOverlap.outputConstant, false);
  assert.equal(alignedOverlap.overlapFraction, 1);
});
