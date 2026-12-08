import assert from 'node:assert/strict';
import test from 'node:test';
import { loadNodeAnts2D } from '../src/node.js';

function makeSynthetic2DNifti(nx, ny, fillFn) {
  const headerSize = 352;
  const buf = new ArrayBuffer(headerSize + nx * ny * 4);
  const view = new DataView(buf);
  view.setInt32(0, 348, true);
  view.setInt16(40, 2, true); // 2D
  view.setInt16(42, nx, true);
  view.setInt16(44, ny, true);
  view.setInt16(46, 1, true);
  view.setInt16(48, 1, true);
  view.setInt16(70, 16, true); // float32
  view.setInt16(72, 32, true);
  view.setFloat32(76, 1, true);
  view.setFloat32(80, 0.15625, true);
  view.setFloat32(84, 0.15625, true);
  view.setFloat32(88, 0.15625, true);
  view.setFloat32(108, headerSize, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  view.setUint8(123, 2); // mm
  view.setInt16(252, 1, true);
  view.setInt16(254, 1, true);
  view.setFloat32(280, 0.15625, true);
  view.setFloat32(300, -0.15625, true);
  view.setFloat32(320, -0.15625, true);
  view.setFloat32(292, -200.0, true);
  view.setFloat32(312, 0.0, true);
  view.setFloat32(332, 1.25, true);
  view.setUint8(344, 0x6e);
  view.setUint8(345, 0x2b);
  view.setUint8(346, 0x31);
  view.setUint8(347, 0x00);

  const data = new Float32Array(buf, headerSize, nx * ny);
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      data[x + nx * y] = fillFn(x, y);
    }
  }
  return new Uint8Array(buf);
}

test('ants2d WASM runs 2D SyN MI registration and produces forward and inverse warps', async () => {
  const nx = 32;
  const ny = 64;
  const blob = (cx, cy) => (x, y) => {
    const dx = (x - cx) / 5;
    const dy = (y - cy) / 9;
    return Math.exp(-(dx * dx + dy * dy)) * 3.0;
  };
  const fixed = makeSynthetic2DNifti(nx, ny, blob(16, 32));
  const moving = makeSynthetic2DNifti(nx, ny, blob(18, 30));

  const runner = await loadNodeAnts2D();
  const { warp, inverseWarp } = await runner.runUnfoldReg2D({
    fixedImages: [fixed],
    movingImages: [moving],
    convergence: '15x10',
    shrinkFactors: '2x1',
    smoothingSigmas: '1x0vox',
  });
  assert.ok(warp.byteLength > 200, `warp too small: ${warp.byteLength}`);
  assert.ok(inverseWarp.byteLength > 200, `invwarp too small: ${inverseWarp.byteLength}`);
});
