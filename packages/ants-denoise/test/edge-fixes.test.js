import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectAndHarmonizeNifti } from '../src/nifti.js';
import { loadDenoise } from '../src/node.js';

function makeNifti({
  n = 12,
  sformCode = 1,
  qformCode = 1,
  sformOffset = [-12, -12, -12],
  qformOffset = [-12, -12, -12],
  shearXY = 0,
} = {}) {
  const voxels = n ** 3;
  const bytes = new Uint8Array(352 + voxels * 4);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  for (const [i, d] of [3, n, n, n, 1, 1, 1, 1].entries()) view.setInt16(40 + 2 * i, d, true);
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
  view.setFloat32(284, shearXY, true);
  view.setFloat32(292, sformOffset[0], true);
  view.setFloat32(300, 2, true);
  view.setFloat32(308, sformOffset[1], true);
  view.setFloat32(320, 2, true);
  view.setFloat32(324, sformOffset[2], true);
  bytes.set([0x6e, 0x2b, 0x31, 0x00], 344);
  for (let i = 0; i < voxels; i += 1) {
    view.setFloat32(352 + 4 * i, 100 + (i % 7) * 5, true);
  }
  return bytes;
}

test('ants-denoise preserves sform offset when sform_code=2 and qform_code=1 disagree by 40 mm', async () => {
  const denoiser = await loadDenoise();
  const expectedOffset = [-40, -52, -30];
  const conflicting = Buffer.from(makeNifti({ sformCode: 2, qformCode: 1, sformOffset: expectedOffset, qformOffset: [0, -52, -30] }));
  const conflictingSnapshot = Uint8Array.from(conflicting);
  const inspected = inspectAndHarmonizeNifti(conflicting, 'conflicting.nii');
  assert.equal(inspected.harmonized, true);
  assert.deepEqual(new Uint8Array(conflicting), conflictingSnapshot, 'harmonizing Buffer must not mutate caller bytes');
  assert.ok(inspected.notices.some((n) => /harmonized to match sform/i.test(n)));

  const denoised = await denoiser.denoise({ image: conflicting, patchRadius: 1, searchRadius: 1 });
  const view = new DataView(denoised.buffer, denoised.byteOffset, denoised.byteLength);
  const gotOffset = [view.getFloat32(292, true), view.getFloat32(308, true), view.getFloat32(324, true)];
  for (let axis = 0; axis < 3; axis += 1) {
    assert.ok(
      Math.abs(gotOffset[axis] - expectedOffset[axis]) < 1e-3,
      `axis ${axis}: expected ${expectedOffset[axis]}, got ${gotOffset[axis]}`,
    );
  }
});

test('sheared sform without qform is refused cleanly while sheared sform with qform warns', async () => {
  const denoiser = await loadDenoise();
  const sheared = makeNifti({ sformCode: 1, qformCode: 0, shearXY: 0.3 });
  await assert.rejects(denoiser.denoise({ image: sheared }), /not orthonormal \(sheared\)/);

  // Sheared sform with qform warns rather than failing silently.
  const shearedWithQform = makeNifti({ sformCode: 1, qformCode: 1, shearXY: 0.3 });
  const inspected = inspectAndHarmonizeNifti(shearedWithQform, 'tilted.nii');
  assert.equal(inspected.shearedWithQform, true);
  assert.ok(inspected.notices.some((n) => /sheared sform.*orthogonal qform/i.test(n)));

  // Because validation ran before callMain, the denoiser stays usable for a normal control image.
  const normal = makeNifti();
  const output = await denoiser.denoise({ image: normal, patchRadius: 1, searchRadius: 1 });
  assert.ok(output.byteLength > 352);
});

test('ITK abort errors report a decoded message rather than exception <pointer>', async () => {
  const denoiser = await loadDenoise();
  let caught;
  try {
    await denoiser.denoise({ image: new Uint8Array(400) });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /DenoiseImage aborted/);
  assert.doesNotMatch(caught.message, /exception \d+/);
});
