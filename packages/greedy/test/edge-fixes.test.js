import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeRegistrationOverlap,
  MIN_REGISTRATION_OVERLAP,
  registerGreedy,
  registerRigidGreedy,
  resliceAffineGreedy,
  resliceChainGreedy,
} from '../src/index.js';
import { loadGreedySingleThread } from '../src/single.js';

const N = 24;

function makeNifti({
  dims = [N, N, N],
  datatype = 16,
  sformCode = 1,
  qformCode = 1,
  sformOffset = [-24, -24, -24],
  qformOffset = [-24, -24, -24],
  shearXY = 0,
  value = (x, y, z) => {
    const r = Math.hypot((x - 12) / 6, (y - 12) / 5, (z - 12) / 4);
    return r < 1 ? 100 + 10 * Math.sin(x / 2) : 0;
  },
} = {}) {
  const [nx, ny, nz] = dims;
  const bytesPerVoxel = datatype === 1024 ? 8 : 4;
  const bytes = new Uint8Array(352 + bytesPerVoxel * nx * ny * nz);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  for (const [i, d] of [3, nx, ny, nz, 1, 1, 1, 1].entries()) view.setInt16(40 + 2 * i, d, true);
  view.setInt16(70, datatype, true);
  view.setInt16(72, bytesPerVoxel * 8, true);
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
  view.setFloat32(284, shearXY, true);
  view.setFloat32(292, sformOffset[0], true);
  view.setFloat32(300, 2, true);
  view.setFloat32(308, sformOffset[1], true);
  view.setFloat32(320, 2, true);
  view.setFloat32(324, sformOffset[2], true);
  bytes.set([0x6e, 0x2b, 0x31, 0x00], 344);
  let off = 352;
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const v = value(x, y, z);
        if (datatype === 1024) view.setBigInt64(off, BigInt(Math.round(v)), true);
        else view.setFloat32(off, v, true);
        off += bytesPerVoxel;
      }
    }
  }
  return bytes;
}

test('registerRigidGreedy honors initMode:"centers" for off-origin scans and rejects unknown options', async () => {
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
  const overlap = computeRegistrationOverlap(fixed, resliced, moving);
  assert.ok(overlap.overlapFraction > 0.9, `expected >0.9 overlap with initMode:"centers", got ${overlap.overlapFraction}`);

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

test('Greedy preserves sform offset on disagreeing headers and warns on sheared sform with qform', async () => {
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
  assert.ok(result.notices.some((n) => /harmonized to match sform/i.test(n)));

  const shearedWithQform = makeNifti({ sformCode: 1, qformCode: 1, shearXY: 0.3 });
  const shearRes = registerGreedy({ api, fixed: moving, moving: shearedWithQform, mode: 'affine', iterations: '10x5x0' });
  assert.ok(shearRes.notices.some((n) => /sheared sform.*orthogonal qform/i.test(n)));
});

test('Greedy sanitizes NaN voxels with a notice, accepts int64, refuses constant/all-NaN, and measures foreground overlap accurately', async () => {
  const api = await loadGreedySingleThread();
  const fixed = makeNifti();
  const empty = makeNifti({ value: () => 0 });
  const allNan = makeNifti({ value: () => Number.NaN });
  const nanBg = makeNifti({
    value: (x, y, z) => {
      const r = Math.hypot((x - 12) / 6, (y - 12) / 5, (z - 12) / 4);
      return r < 1 ? 100 + 10 * Math.sin(x / 2) : Number.NaN;
    },
  });
  const int64Img = makeNifti({ datatype: 1024 });

  assert.throws(() => registerGreedy({ api, fixed, moving: empty }), /no finite intensity variation/i);
  assert.throws(() => registerGreedy({ api, fixed: empty, moving: fixed }), /no finite intensity variation/i);
  assert.throws(() => registerGreedy({ api, fixed, moving: allNan }), /no finite intensity variation/i);

  const nanRes = registerGreedy({ api, fixed, moving: nanBg, mode: 'affine', iterations: '10x5x0' });
  assert.ok(nanRes.notices.some((n) => /Replaced \d+ non-finite voxels? with 0/i.test(n)));
  assert.ok(nanRes.image.byteLength > 352);

  // CT image with finite minimum < -500 replaces NaN with -1000 instead of 0 HU water.
  const ctNan = makeNifti({
    value: (x, y, z) => (x === 0 && y === 0 ? Number.NaN : (Math.hypot(x - 12, y - 12, z - 12) < 6 ? 1200 : -1000)),
  });
  const ctNanRes = registerGreedy({ api, fixed, moving: ctNan, mode: 'affine', iterations: '10x5x0' });
  assert.ok(ctNanRes.notices.some((n) => /Replaced 24 non-finite voxels with -1000/i.test(n)));

  const int64Res = registerGreedy({ api, fixed, moving: int64Img, mode: 'affine', iterations: '10x5x0' });
  assert.ok(int64Res.image.byteLength > 352);

  // Small accurate slab (~12% of full foreground) does not trigger false low-overlap warning.
  const slabMoving = makeNifti({
    dims: [N, N, 3],
    value: (x, y) => (Math.hypot((x - 12) / 6, (y - 12) / 5) < 1 ? 100 + 10 * Math.sin(x / 2) : 0),
  });
  const slabResliced = makeNifti({
    value: (x, y, z) => (z >= 11 && z <= 13 && Math.hypot((x - 12) / 6, (y - 12) / 5) < 1 ? 100 + 10 * Math.sin(x / 2) : 0),
  });
  const slabOverlap = computeRegistrationOverlap(fixed, slabResliced, slabMoving);
  assert.equal(slabOverlap.outputConstant, false);
  assert.ok(slabOverlap.overlapFraction > 0.8, `expected > 0.8 overlap for accurate slab, got ${slabOverlap.overlapFraction}`);

  // CT-air-only output (-1000 air and 0 fill) is flagged as constant/empty overlap instead of 1.0.
  const ctMoving = makeNifti({
    value: (x, y, z) => (Math.hypot(x - 12, y - 12, z - 12) < 6 ? 1500 : -1000),
  });
  const ctAirOnly = makeNifti({
    value: (x, y, z) => (z > 4 && z < 20 ? -1000 : 0),
  });
  const ctOverlap = computeRegistrationOverlap(fixed, ctAirOnly, ctMoving);
  assert.equal(ctOverlap.outputConstant, true);
  assert.ok(ctOverlap.overlapFraction < MIN_REGISTRATION_OVERLAP);

  // CT padding (-1024, -2000, -3024), air noise (-950), and metal (3071, 30000):
  // fixed -500 HU threshold keeps air-only failures at 0 while good CT-CT and CT-MR stay clean.
  for (const pad of [-1024, -2000, -3024]) {
    for (const metal of [3071, 30000]) {
      const ctPadded = makeNifti({
        value: (x, y, z) => {
          if (x < 3 || x > 20) return pad;
          const r = Math.hypot(x - 12, y - 12, z - 12);
          if (r < 2) return metal;
          if (r < 7) return 40;
          return (x + y + z) % 2 === 0 ? -950 : -1000;
        },
      });
      const airOnly = makeNifti({
        value: (x, y, z) => (z > 4 && z < 20 ? ((x + y) % 2 === 0 ? -950 : -1000) : 0),
      });
      const fail = computeRegistrationOverlap(ctPadded, airOnly, ctPadded);
      assert.equal(fail.outputConstant, true, `pad=${pad} metal=${metal} air-only must be constant/empty`);
      assert.ok(fail.overlapFraction < MIN_REGISTRATION_OVERLAP);

      const goodCtCt = computeRegistrationOverlap(ctPadded, ctPadded, ctPadded);
      assert.equal(goodCtCt.outputConstant, false);
      assert.ok(goodCtCt.overlapFraction > 0.9);

      const goodMrCt = computeRegistrationOverlap(fixed, ctPadded, ctPadded);
      assert.equal(goodMrCt.outputConstant, false);
      assert.ok(goodMrCt.overlapFraction > 0.9);

      const goodCtMr = computeRegistrationOverlap(ctPadded, fixed, fixed);
      assert.equal(goodCtMr.outputConstant, false);
      assert.ok(goodCtMr.overlapFraction > 0.9);
    }
  }
});

test('resliceAffineGreedy and resliceChainGreedy support harmonizeSform:false for qform-space transforms without mutating Node Buffers', async () => {
  const api = await loadGreedySingleThread();
  const identity = '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n';
  const fixed = Buffer.from(makeNifti({ sformCode: 2, qformCode: 1, sformOffset: [-24, -24, -24], qformOffset: [-24, -24, -24] }));
  const moving = Buffer.from(makeNifti({ sformCode: 2, qformCode: 1, sformOffset: [86, -24, -24], qformOffset: [-24, -24, -24] }));
  const movingSnapshot = Uint8Array.from(moving);

  // Default harmonized reslice follows sform (0 overlap for a legacy qform-space identity transform).
  const defaultResliced = resliceAffineGreedy({ api, fixed, moving, matrix: identity });
  assert.deepEqual(new Uint8Array(moving), movingSnapshot, 'harmonization must not mutate caller Node Buffer');
  assert.equal(computeRegistrationOverlap(fixed, defaultResliced, moving).overlapFraction, 0);

  // Passing harmonizeSform:false preserves qform-space transforms in both affine and chain reslice.
  const qformAffine = resliceAffineGreedy({ api, fixed, moving, matrix: identity, harmonizeSform: false });
  assert.ok(computeRegistrationOverlap(fixed, qformAffine, moving).overlapFraction > 0.95);

  const qformChain = resliceChainGreedy({
    api,
    fixed,
    moving,
    transforms: [{ affine: identity }],
    harmonizeSform: false,
  });
  assert.ok(computeRegistrationOverlap(fixed, qformChain, moving).overlapFraction > 0.95);

  // Default harmonized chain still matches a transform computed in the same harmonized run.
  const regMatrix = registerRigidGreedy({ api, fixed, moving, metric: 'NMI', iterations: '40x10x0', initMode: 'centers' });
  const harmonizedChain = resliceChainGreedy({ api, fixed, moving, transforms: [{ affine: regMatrix }] });
  assert.ok(computeRegistrationOverlap(fixed, harmonizedChain, moving).overlapFraction > 0.9);
  assert.deepEqual(new Uint8Array(moving), movingSnapshot, 'registration must not mutate caller Node Buffer');
});
