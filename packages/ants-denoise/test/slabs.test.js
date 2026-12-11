import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { loadDenoise } from '../src/node.js';
import { cutSlab, denoiseInSlabs, haloSlices, niftiLayout, planSlabs } from '../src/slabs.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const [NX, NY, NZ] = [12, 14, 80];

// A float32 NIfTI-1 volume with a sform and a qform (1.5 mm z spacing, origin off zero).
function nifti(values, { datatype = 16, dims = [NX, NY, NZ] } = {}) {
  const bytesPer = datatype === 16 ? 4 : 1;
  const bytes = new Uint8Array(352 + values.length * bytesPer);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  for (const [i, n] of [3, ...dims, 1, 1, 1, 1].entries()) view.setInt16(40 + 2 * i, n, true);
  view.setInt16(70, datatype, true);
  view.setInt16(72, bytesPer * 8, true);
  for (const [i, p] of [1, 1, 1, 1.5, 1, 1, 1, 1].entries()) view.setFloat32(76 + 4 * i, p, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setInt16(252, 1, true);
  view.setInt16(254, 1, true);
  for (const [i, o] of [-10, -20, -30].entries()) view.setFloat32(268 + 4 * i, o, true);
  for (const [row, diagonal, origin] of [[0, 1, -10], [1, 1, -20], [2, 1.5, -30]]) {
    view.setFloat32(280 + 16 * row + 4 * row, diagonal, true);
    view.setFloat32(280 + 16 * row + 12, origin, true);
  }
  bytes.set([0x6e, 0x2b, 0x31, 0x00], 344);
  for (const [i, v] of values.entries()) {
    if (datatype === 16) view.setFloat32(352 + 4 * i, v, true);
    else bytes[352 + i] = v;
  }
  return bytes;
}

// Two bright blobs on a dark background with seeded noise; the maximum sits near slice 5 only.
function phantom() {
  let state = 2024;
  const random = () => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32;
  const values = [];
  for (let z = 0; z < NZ; z++) for (let y = 0; y < NY; y++) for (let x = 0; x < NX; x++) {
    const blob = (x - 6) ** 2 + (y - 7) ** 2 + ((z % 40) - 20) ** 2 < 30;
    values.push((blob ? 120 : 30) + 25 * random());
  }
  values[5 * NX * NY + 3] = 400;
  return nifti(values);
}

test('slabs cover every slice once, with a halo of up to haloSlices() of their neighbours', () => {
  assert.equal(haloSlices(), 16);
  assert.equal(haloSlices({ spacingZ: 1.5 }), 14);
  assert.equal(haloSlices({ patchRadius: 2, searchRadius: 3 }), 22);
  for (const [slices, parts, halo] of [[256, 22, 16], [256, 8, 16], [97, 4, 16], [80, 2, 14], [40, 8, 16]]) {
    const slabs = planSlabs(slices, parts, halo);
    assert.equal(slabs[0].start, 0);
    assert.equal(slabs.at(-1).end, slices);
    slabs.forEach((slab, k) => {
      if (k) assert.equal(slab.start, slabs[k - 1].end);
      assert.equal(slab.from, Math.max(0, slab.start - halo));
      assert.equal(slab.to, Math.min(slices, slab.end + halo));
    });
  }
  assert.equal(planSlabs(256, 22, 16).length, 8);
  assert.equal(planSlabs(40, 8, 16).length, 1);
});

test('a slab keeps its voxels in place: dim[3], the sform and the qform move with it', () => {
  const image = phantom();
  const layout = niftiLayout(image);
  const slab = cutSlab(image, layout, 10, 30);
  const view = new DataView(slab.buffer);
  assert.equal(view.getInt16(46, true), 20);
  assert.equal(view.getFloat32(280 + 32 + 12, true), -30 + 10 * 1.5);
  assert.equal(view.getFloat32(268 + 8, true), -30 + 10 * 1.5);
  assert.equal(view.getFloat32(280 + 12, true), -10);
  assert.deepEqual(slab.subarray(352), image.subarray(352 + 10 * NX * NY * 4, 352 + 30 * NX * NY * 4));
  assert.equal(niftiLayout(new Uint8Array(100)), null);
});

test('slab denoising gives the bytes of one call, Gaussian and Rician, with and without a mask', async () => {
  const image = phantom();
  const maskValues = Array.from({ length: NX * NY * NZ }, (_, i) => (i % NX > 2 ? 1 : 0));
  const mask = nifti(maskValues, { datatype: 2 });
  let running = 0;
  let most = 0;
  const calls = [];
  for (const settings of [{ noiseModel: 'Gaussian' }, { noiseModel: 'Rician' }]) {
    for (const withMask of [false, true]) {
      const single = await (await loadDenoise()).denoise({ image, ...(withMask ? { mask } : {}), ...settings });
      const denoise = async ({ image: part, mask: partMask }) => {
        calls.push(niftiLayout(part).nz);
        most = Math.max(most, ++running);
        try {
          return await (await loadDenoise()).denoise({ image: part, ...(partMask ? { mask: partMask } : {}), ...settings });
        } finally {
          running--;
        }
      };
      const slabs = await denoiseInSlabs({ image: gzipSync(image), mask: withMask ? mask : null, parts: 2, settings, denoise });
      assert.equal(sha256(slabs), sha256(single), `${settings.noiseModel}${withMask ? ' in a mask' : ''}`);
    }
  }
  assert.ok(calls.every((nz) => nz < NZ), 'every call got a slab');
  assert.equal(most, 2, 'the two slabs ran at once');
});

test('what the slabs cannot split goes to one call unchanged', async () => {
  const image = phantom();
  const seen = [];
  const denoise = async ({ image: part }) => { seen.push(part); return part; };
  await denoiseInSlabs({ image, parts: 2, settings: { shrinkFactor: 2 }, denoise });
  await denoiseInSlabs({ image, parts: 1, denoise });
  const thin = nifti(Array.from({ length: NX * NY * 20 }, () => 1), { dims: [NX, NY, 20] });
  await denoiseInSlabs({ image: thin, parts: 4, denoise });
  assert.equal(seen.length, 3);
  assert.equal(seen[0], image);
  assert.equal(seen[1], image);
  assert.equal(seen[2], thin);
});
