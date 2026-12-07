import assert from 'node:assert/strict';
import test from 'node:test';
import { formatAffineText, loadNodeNiftyReg, parseAffineText } from '../src/node.js';

function makeSyntheticNifti(dims, spacing, fillFn) {
  const [nx, ny, nz] = dims;
  const voxels = nx * ny * nz;
  const headerSize = 352;
  const buf = new ArrayBuffer(headerSize + voxels * 4);
  const view = new DataView(buf);
  view.setInt32(0, 348, true);
  view.setInt16(40, 3, true);
  view.setInt16(42, nx, true);
  view.setInt16(44, ny, true);
  view.setInt16(46, nz, true);
  view.setInt16(48, 1, true);
  view.setInt16(70, 16, true); // float32
  view.setInt16(72, 32, true);
  view.setFloat32(76, 1, true);
  view.setFloat32(80, spacing[0], true);
  view.setFloat32(84, spacing[1], true);
  view.setFloat32(88, spacing[2], true);
  view.setFloat32(108, headerSize, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  view.setUint8(123, 2); // mm
  view.setInt16(252, 1, true); // qform
  view.setInt16(254, 1, true); // sform
  view.setFloat32(280, spacing[0], true);
  view.setFloat32(300, spacing[1], true);
  view.setFloat32(320, spacing[2], true);
  // magic "n+1\0"
  view.setUint8(344, 0x6e);
  view.setUint8(345, 0x2b);
  view.setUint8(346, 0x31);
  view.setUint8(347, 0x00);

  const data = new Float32Array(buf, headerSize, voxels);
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        data[x + nx * (y + ny * z)] = fillFn(x, y, z);
      }
    }
  }
  return new Uint8Array(buf);
}

test('parseAffineText and formatAffineText round-trip 4x4 matrices', () => {
  const m = Float64Array.from([
    1, 0, 0, 2.5,
    0, 1, 0, -1.25,
    0, 0, 1, 0.5,
    0, 0, 0, 1,
  ]);
  const text = formatAffineText(m);
  const parsed = parseAffineText(text);
  for (let i = 0; i < 16; i++) {
    assert.ok(Math.abs(parsed[i] - m[i]) < 1e-7);
  }
});

test('reg_aladin rigid recovers a 2 mm synthetic translation and reg_resample runs', async () => {
  const dims = [32, 32, 32];
  const spacing = [1, 1, 1];
  const blob = (cx, cy, cz) => (x, y, z) => {
    const dx = (x - cx) / 5.5;
    const dy = (y - cy) / 4.0;
    const dz = (z - cz) / 6.5;
    return 100 * Math.exp(-(dx * dx + dy * dy + dz * dz));
  };
  const ref = makeSyntheticNifti(dims, spacing, blob(16, 16, 16));
  const flo = makeSyntheticNifti(dims, spacing, blob(18, 15, 16));

  const runner = await loadNodeNiftyReg();
  const res = await runner.runAladin({
    floating: flo,
    reference: ref,
    rigidOnly: true,
    returnResampled: true,
    extraArgs: ['-ln', '2', '-lp', '2'],
  });
  // NiftyReg affine maps ref physical -> flo physical: ref(16,16,16) -> flo(18,15,16) => tx ~ +2, ty ~ -1
  assert.ok(Math.abs(res.affine[3] - 2.0) < 0.35, `expected tx~2, got ${res.affine[3]}`);
  assert.ok(Math.abs(res.affine[7] - -1.0) < 0.35, `expected ty~-1, got ${res.affine[7]}`);
  assert.ok(Math.abs(res.affine[11]) < 0.35, `expected tz~0, got ${res.affine[11]}`);
  assert.ok(res.resampled && res.resampled.byteLength > 352);

  const resampled = await runner.runResample({
    floating: flo,
    reference: ref,
    affineText: res.affineText,
    interpolation: 1,
  });
  assert.ok(resampled.byteLength > 352);

  const f3d = await runner.runF3d({
    floating: flo,
    reference: ref,
    affineText: res.affineText,
    returnResampled: true,
    extraArgs: ['-ln', '1', '-lp', '1', '-maxit', '10'],
  });
  assert.ok(f3d.cpp && f3d.cpp.byteLength > 100);
  assert.ok(f3d.resampled && f3d.resampled.byteLength > 100);
});
