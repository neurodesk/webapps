import assert from 'node:assert/strict';
import test from 'node:test';
import {
  registerAffineGreedy,
  registerMultichannelAffineGreedy,
  registerMultichannelCompositiveGreedy,
  registerMultichannelSvfGreedy,
  registerRigidGreedy,
  resliceAffineGreedy,
  resliceChainGreedy,
} from '../src/index.js';
import { loadGreedySingleThread } from '../src/single.js';

const N = 32;

// A 2 mm float32 NIfTI-1 volume built from a voxel function.
function makeVolume(fn) {
  const bytes = new Uint8Array(352 + 4 * N ** 3);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  for (const [i, n] of [3, N, N, N, 1, 1, 1, 1].entries()) view.setInt16(40 + 2 * i, n, true);
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  for (const [i, value] of [1, 2, 2, 2, 1, 1, 1, 1].entries()) view.setFloat32(76 + 4 * i, value, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setInt16(254, 1, true);
  [[2, 0, 0, -32], [0, 2, 0, -32], [0, 0, 2, -32]].forEach((row, r) => row.forEach((value, c) => view.setFloat32(280 + 16 * r + 4 * c, value, true)));
  bytes.set([0x6e, 0x2b, 0x31, 0x00], 344);
  let offset = 352;
  for (let z = 0; z < N; z++) {
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        view.setFloat32(offset, fn(x, y, z), true);
        offset += 4;
      }
    }
  }
  return bytes;
}

function phantom() {
  const c = N / 2;
  return makeVolume((x, y, z) => {
    const r = Math.hypot((x - c) / 9, (y - c) / 7, (z - c) / 6);
    return 100 / (1 + Math.exp((r - 1) * 8)) + 10 * Math.sin(x / 2) * Math.cos(y / 3);
  });
}

function binaryMask() {
  const c = N / 2;
  return makeVolume((x, y, z) => (Math.hypot((x - c) / 10, (y - c) / 8, (z - c) / 7) < 1.1 ? 1 : 0));
}

test('the single-threaded build runs without a thread pool', async () => {
  const api = await loadGreedySingleThread();
  assert.equal(api.initThreadPool, undefined);
  assert.ok(api.memoryBytes() > 0);
  // Fixed to moving +4 mm in x: each output voxel takes the moving voxel two along.
  const moving = phantom();
  const resliced = api.reslice_affine_options(moving, moving, '1 0 0 4\n0 1 0 0\n0 0 1 0\n0 0 0 1\n', false, 0);
  const at = (bytes, x, y, z) => new DataView(bytes.buffer, bytes.byteOffset).getFloat32(352 + 4 * (x + N * (y + N * z)), true);
  for (const [x, y, z] of [[10, 16, 16], [16, 12, 20], [5, 20, 9]]) {
    assert.ok(Math.abs(at(resliced, x, y, z) - at(moving, x + 2, y, z)) < 1e-4, `voxel ${x}, ${y}, ${z}`);
  }
  // A sheared sform (gantry tilt) without a qform is refused, as ITK does, not read as a bare diagonal grid.
  const sheared = phantom();
  new DataView(sheared.buffer).setFloat32(280 + 32 + 4, 0.3, true);
  assert.throws(() => api.reslice_affine_options(sheared, sheared, '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n', false, 0), /not orthonormal/);
});

test('the rigid export recovers a translation with an orthonormal matrix', async () => {
  const api = await loadGreedySingleThread();
  const fixed = phantom();
  // The moving image is the fixed one 4 mm along x: fixed point p maps to moving point p - 4 x.
  const moving = api.reslice_affine_options(fixed, fixed, '1 0 0 4\n0 1 0 0\n0 0 1 0\n0 0 0 1\n', false, 0);
  const rows = api.register_rigid_masked_wasm(fixed, moving, null, 'NMI', '100x50x10', false, null).trim().split('\n').map((line) => line.split(' ').map(Number));
  const rotation = rows.slice(0, 3).map((row) => row.slice(0, 3));
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const dot = rotation.reduce((sum, row) => sum + row[i] * row[j], 0);
      assert.ok(Math.abs(dot - (i === j ? 1 : 0)) < 1e-9, `columns ${i}, ${j}`);
    }
  }
  assert.ok(Math.abs(rows[0][3] + 4) < 0.5, `x translation ${rows[0][3]}`);
});

test('single-threaded WASM supports multichannel registration, inverse warps, and B-spline/Gaussian reslicing', async () => {
  const api = await loadGreedySingleThread();
  const fixed = phantom();
  const shiftMat = '1 0 0 4\n0 1 0 0\n0 0 1 0\n0 0 0 1\n';
  const moving = resliceAffineGreedy({ api, fixed, moving: fixed, matrix: shiftMat, interpolation: 'bspline 4', fill: 0 });
  const gaussian = resliceAffineGreedy({ api, fixed, moving: fixed, matrix: shiftMat, interpolation: 'gaussian 1 2', fill: 0 });
  const at = (bytes, x, y, z) => new DataView(bytes.buffer, bytes.byteOffset).getFloat32(352 + 4 * (x + N * (y + N * z)), true);
  // Exact 2-voxel integer shift: B-spline reproduces the shifted interior value closely, Gaussian smooths slightly.
  assert.ok(Math.abs(at(moving, 14, 16, 16) - at(fixed, 16, 16, 16)) < 1e-3);
  assert.ok(Math.abs(at(gaussian, 14, 16, 16) - at(fixed, 16, 16, 16)) < 10.0);

  // Two-channel affine NCC + deformable SVF returning both forward and inverse warps with -wp 0.
  const matrix = registerMultichannelAffineGreedy({
    api,
    channels: [
      { weight: 1, fixed, moving },
      { weight: 1, fixed, moving },
    ],
    metric: 'NCC 2x2x2',
    iterations: '20x10x5',
  });
  const rows = matrix.trim().split('\n').map((line) => line.split(' ').map(Number));
  assert.ok(Math.abs(rows[0][3] + 4) < 0.8, `x translation ${rows[0][3]}`);

  const { warp, inverseWarp } = registerMultichannelSvfGreedy({
    api,
    channels: [
      { weight: 1, fixed, moving },
      { weight: 2, fixed, moving },
    ],
    matrix,
    metric: 'NCC 2x2x2',
    iterations: '0x0x2',
    warpPrecision: 0,
  });
  assert.ok(warp.byteLength > 352);
  assert.ok(inverseWarp.byteLength > 352);

  // Reslice back through affine,-1 and inverseWarp with BSPLINE 4.
  const roundTrip = resliceChainGreedy({
    api,
    fixed: moving,
    moving: fixed,
    transforms: [{ affine: matrix, invert: true }, { warp: inverseWarp }],
    interpolation: 'bspline 4',
    fill: 0,
  });
  assert.ok(Math.abs(at(roundTrip, 14, 16, 16) - at(moving, 14, 16, 16)) < 5.0);

  // Single-channel affine and rigid NCC with a binary fixed mask (issue #1044).
  const mask = binaryMask();
  const affNcc = registerAffineGreedy({ api, fixed, moving, mask, metric: 'NCC 2x2x2', iterations: '20x10x5' });
  const affRows = affNcc.trim().split('\n').map((line) => line.split(' ').map(Number));
  assert.ok(Math.abs(affRows[0][3] + 4) < 0.8, `affine NCC x translation ${affRows[0][3]}`);

  const rigNcc = registerRigidGreedy({ api, fixed, moving, mask, metric: 'NCC 2x2x2', iterations: '20x10x5' });
  const rigRows = rigNcc.trim().split('\n').map((line) => line.split(' ').map(Number));
  assert.ok(Math.abs(rigRows[0][3] + 4) < 0.8, `rigid NCC x translation ${rigRows[0][3]}`);

  // Empty fixed mask and 0x0x0 NCC radius fail explicitly rather than returning a perturbed matrix.
  const emptyMask = makeVolume(() => 0);
  assert.throws(
    () => registerAffineGreedy({ api, fixed, moving, mask: emptyMask, metric: 'NCC 2x2x2', iterations: '1x1x1' }),
    /no foreground voxels/,
  );
  assert.throws(
    () => registerAffineGreedy({ api, fixed, moving, metric: 'NCC 0x0x0', iterations: '1x1x1' }),
    /non-zero/,
  );
});

test('single-threaded WASM restricts SVF deformation to weighted voxel axes', async () => {
  const api = await loadGreedySingleThread();
  const fixed = phantom();
  const moving = resliceAffineGreedy({
    api,
    fixed,
    moving: fixed,
    matrix: '1 0 0 4\n0 1 0 4\n0 0 1 0\n0 0 0 1\n',
  });
  const { warp, inverseWarp } = registerMultichannelSvfGreedy({
    api,
    channels: [{ fixed, moving }],
    metric: 'NCC 2x2x2',
    iterations: '0x10x10',
    warpPrecision: 0,
    restrictDeformation: [0, 1, 0],
  });
  const voxels = N ** 3;
  for (const [label, field] of [['forward', warp], ['inverse', inverseWarp]]) {
    const view = new DataView(field.buffer, field.byteOffset);
    let maxY = 0;
    for (let i = 0; i < voxels; i++) {
      const dx = view.getFloat32(352 + 4 * i, true);
      const dy = view.getFloat32(352 + 4 * (voxels + i), true);
      const dz = view.getFloat32(352 + 4 * (2 * voxels + i), true);
      assert.equal(Math.abs(dx), 0, `${label} warp moved along x at voxel ${i}: ${dx}`);
      assert.equal(Math.abs(dz), 0, `${label} warp moved along z at voxel ${i}: ${dz}`);
      if (Math.abs(dy) > maxY) maxY = Math.abs(dy);
    }
    assert.ok(maxY > 0.3, `${label} warp did not move along y: max |dy| = ${maxY}`);
  }
  const session = new api.RegistrationChannels();
  try {
    for (const bad of [[0, 0, 0], [1, 1], [1, -1, 1], [1e300, 1, 1], [1e-50, 0, 0]]) {
      assert.throws(() => session.set_restrict_deformation(Float64Array.from(bad)));
    }
  } finally {
    session.free();
  }
});

test('single-threaded WASM supports compositive deformable registration and per-voxel inversion', async () => {
  const api = await loadGreedySingleThread();
  const fixed = phantom();
  const moving = resliceAffineGreedy({
    api,
    fixed,
    moving: fixed,
    matrix: '1 0 0 4\n0 1 0 0\n0 0 1 0\n0 0 0 1\n',
  });
  const common = {
    api,
    channels: [{ fixed, moving }],
    metric: 'NCC 2x2x2',
    iterations: '0x0x3',
    warpPrecision: 0,
  };
  const svf = registerMultichannelSvfGreedy(common);
  const comp = registerMultichannelCompositiveGreedy(common);
  const dxAt = (field, x, y, z) => new DataView(field.buffer, field.byteOffset).getFloat32(352 + 4 * (x + N * (y + N * z)), true);
  // Moving is shifted 4 mm along x; compositive moves further than -sv in 3 steps, and its inverse inverts it.
  const svfDx = dxAt(svf.warp, 16, 16, 16);
  const compDx = dxAt(comp.warp, 16, 16, 16);
  const invDx = dxAt(comp.inverseWarp, 16, 16, 16);
  assert.ok(Math.abs(compDx) > Math.abs(svfDx) * 1.4, `compositive dx ${compDx} vs svf dx ${svfDx}`);
  assert.ok(Math.sign(compDx) === -Math.sign(invDx) && Math.abs(invDx) > 0.5, `forward ${compDx} vs inverse ${invDx}`);
  const roundTrip = resliceChainGreedy({
    api,
    fixed,
    moving: fixed,
    transforms: [{ warp: comp.warp }, { warp: comp.inverseWarp }],
    interpolation: 'linear',
    fill: 0,
  });
  const at = (bytes, x, y, z) => new DataView(bytes.buffer, bytes.byteOffset).getFloat32(352 + 4 * (x + N * (y + N * z)), true);
  assert.ok(Math.abs(at(roundTrip, 16, 16, 16) - at(fixed, 16, 16, 16)) < 0.5);
});
