import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { loadDenoise } from '../src/node.js';
import { cutSlab, denoiseInSlabs, haloSlices, niftiLayout, planSlabs } from '../src/slabs.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const [NX, NY, NZ] = [12, 14, 80];

// A float32 NIfTI-1 volume with a sform and a qform (default 1.5 mm z spacing, origin off zero).
function nifti(values, { datatype = 16, dims = [NX, NY, NZ], spacingZ = 1.5, xyztUnits = 2 } = {}) {
  const bytesPer = datatype === 16 ? 4 : 1;
  const bytes = new Uint8Array(352 + values.length * bytesPer);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  for (const [i, n] of [3, ...dims, 1, 1, 1, 1].entries()) view.setInt16(40 + 2 * i, n, true);
  view.setInt16(70, datatype, true);
  view.setInt16(72, bytesPer * 8, true);
  for (const [i, p] of [1, 1, 1, spacingZ, 1, 1, 1, 1].entries()) view.setFloat32(76 + 4 * i, p, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  bytes[123] = xyztUnits;
  view.setInt16(252, 1, true);
  view.setInt16(254, 1, true);
  for (const [i, o] of [-10, -20, -30].entries()) view.setFloat32(268 + 4 * i, o, true);
  for (const [row, diagonal, origin] of [[0, 1, -10], [1, 1, -20], [2, spacingZ, -30]]) {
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
function phantom({ dims = [NX, NY, NZ], spacingZ = 1.5, xyztUnits = 2 } = {}) {
  const [nx, ny, nz] = dims;
  let state = 2024;
  const random = () => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32;
  const values = [];
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const blob = (x - nx / 2) ** 2 + (y - ny / 2) ** 2 + ((z % 40) - 20) ** 2 < 30;
    values.push((blob ? 120 : 30) + 25 * random());
  }
  values[5 * nx * ny + 3] = 400;
  return nifti(values, { dims, spacingZ, xyztUnits });
}

const floatVoxels = (bytes) => new Float32Array(bytes.buffer.slice(bytes.byteOffset + 352, bytes.byteOffset + bytes.length));

test('slabs cover every slice once, with a halo of up to haloSlices() of their neighbours', () => {
  assert.equal(haloSlices(), 16);
  assert.equal(haloSlices({ noiseModel: 'Gaussian' }), 10);
  assert.equal(haloSlices({ spacingZ: 1.5 }), 14);
  assert.equal(haloSlices({ spacingZ: 1.5, noiseModel: 'Gaussian' }), 10);
  assert.equal(haloSlices({ spacingZ: 0.1 }), 42); // capped at ITK GaussianOperator half-width 32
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
  assert.equal(planSlabs(80, 2, 0).length, 2);
});

test('a slab keeps its voxels in place: dim[3], the sform and the qform (including near-180° quaternions) move with it', () => {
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

  // Near-180° quaternion (b = c = float32(sqrt(1/2)), d = 0): nifti1_io clamps a = 0 and normalizes (b,c,d).
  const flipped = image.slice();
  const fview = new DataView(flipped.buffer);
  const half = Math.fround(Math.SQRT1_2);
  fview.setFloat32(88, 1, true);
  fview.setFloat32(256, half, true);
  fview.setFloat32(260, half, true);
  fview.setFloat32(264, 0, true);
  fview.setFloat32(268, 0, true);
  fview.setFloat32(272, 0, true);
  fview.setFloat32(276, 0, true);
  const shifted = cutSlab(flipped, niftiLayout(flipped), 40, 80);
  const sview = new DataView(shifted.buffer);
  assert.equal(sview.getFloat32(268, true), 0);
  assert.equal(sview.getFloat32(272, true), 0);
  assert.equal(sview.getFloat32(276, true), -40);
});

test('niftiLayout rejects Analyze, bad vox_offset, invalid dims, and converts xyzt_units and sform spacing to mm', () => {
  const base = phantom();
  const badMagic = base.slice();
  badMagic.set([0x6e, 0x69, 0x31, 0x00], 344); // "ni1\0" (.hdr/.img pair)
  assert.equal(niftiLayout(badMagic), null);

  const zeroMagic = base.slice();
  zeroMagic.fill(0, 344, 348); // Analyze 7.5
  assert.equal(niftiLayout(zeroMagic), null);

  const lowOffset = base.slice();
  new DataView(lowOffset.buffer).setFloat32(108, 0, true);
  assert.equal(niftiLayout(lowOffset), null);

  const badDimCount = base.slice();
  new DataView(badDimCount.buffer).setInt16(40, 8, true);
  assert.equal(niftiLayout(badDimCount), null);

  const zeroDim = base.slice();
  new DataView(zeroDim.buffer).setInt16(42, 0, true);
  assert.equal(niftiLayout(zeroDim), null);

  const fourD = base.slice();
  new DataView(fourD.buffer).setInt16(40, 4, true);
  new DataView(fourD.buffer).setInt16(48, 2, true);
  assert.equal(niftiLayout(fourD), null);

  const oblique = base.slice();
  new DataView(oblique.buffer).setFloat32(88, 0, true); // missing pixdim[3], valid sform z-column = 1.5
  assert.equal(niftiLayout(oblique).spacingZ, 1.5);

  const finerSform = base.slice();
  new DataView(finerSform.buffer).setFloat32(312 + 8, 0.75, true);
  assert.equal(niftiLayout(finerSform).spacingZ, 0.75);

  const microns = phantom({ spacingZ: 100, xyztUnits: 3 }); // 100 µm = 0.1 mm
  assert.ok(Math.abs(niftiLayout(microns).spacingZ - 0.1) < 1e-9);

  const meters = phantom({ spacingZ: 0.002, xyztUnits: 1 }); // 0.002 m = 2 mm
  assert.ok(Math.abs(niftiLayout(meters).spacingZ - 2) < 1e-6);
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

test('thin Rician slices (0.125 mm and 100 µm) avoid seam error with the 32-slice Gaussian halo cap', async () => {
  const settings = { noiseModel: 'Rician' };
  for (const [label, opts, exact] of [
    ['0.125 mm', { dims: [8, 8, 168], spacingZ: 0.125, xyztUnits: 2 }, true],
    ['100 µm', { dims: [8, 8, 168], spacingZ: 100, xyztUnits: 3 }, false],
  ]) {
    const image = phantom(opts);
    const single = await (await loadDenoise()).denoise({ image, ...settings });
    let slabCalls = 0;
    const slabs = await denoiseInSlabs({
      image,
      parts: 2,
      settings,
      denoise: async ({ image: part }) => {
        slabCalls++;
        return (await loadDenoise()).denoise({ image: part, ...settings });
      },
    });
    assert.equal(slabCalls, 2, `${label} should split into 2 slabs`);
    if (exact) {
      assert.equal(sha256(slabs), sha256(single), label);
    } else {
      const a = floatVoxels(slabs);
      const b = floatVoxels(single);
      let maxDiff = 0;
      for (let i = 0; i < a.length; i++) maxDiff = Math.max(maxDiff, Math.abs(a[i] - b[i]));
      assert.ok(maxDiff < 1e-3, `${label}: maxDiff ${maxDiff} exceeded float32 resampling tolerance`);
    }
  }
});

test('non-dyadic spacing (1.2 mm) and oblique sform agree with one call within float32 resampling rounding', async () => {
  const settings = { noiseModel: 'Gaussian' };
  const nonDyadic = phantom({ dims: [10, 10, 80], spacingZ: 1.2 });
  const oblique = nonDyadic.slice();
  const oview = new DataView(oblique.buffer);
  const cos = Math.cos(0.3);
  const sin = Math.sin(0.3);
  oview.setFloat32(280 + 0, 1, true);
  oview.setFloat32(296 + 4, cos, true);
  oview.setFloat32(296 + 8, -sin * 1.2, true);
  oview.setFloat32(312 + 4, sin, true);
  oview.setFloat32(312 + 8, cos * 1.2, true);
  oview.setInt16(252, 0, true); // sform only

  for (const [label, image] of [['1.2 mm', nonDyadic], ['oblique 1.2 mm', oblique]]) {
    const single = floatVoxels(await (await loadDenoise()).denoise({ image, ...settings }));
    const slabs = floatVoxels(await denoiseInSlabs({
      image,
      parts: 2,
      settings,
      denoise: async ({ image: part }) => (await loadDenoise()).denoise({ image: part, ...settings }),
    }));
    assert.equal(slabs.length, single.length);
    let maxDiff = 0;
    for (let i = 0; i < single.length; i++) {
      maxDiff = Math.max(maxDiff, Math.abs(slabs[i] - single[i]));
    }
    assert.ok(maxDiff < 1e-3, `${label}: maxDiff ${maxDiff} exceeded float32 resampling tolerance`);
  }
});

test('slab denoising handles gzipped outputs and negative scl_slope identically to one call', async () => {
  const image = phantom();
  const settings = { noiseModel: 'Rician' };
  const single = await (await loadDenoise()).denoise({ image, ...settings });
  const fromGzip = await denoiseInSlabs({
    image,
    parts: 2,
    settings,
    denoise: async ({ image: part }) => gzipSync(await (await loadDenoise()).denoise({ image: part, ...settings })),
  });
  assert.equal(sha256(fromGzip), sha256(single));

  // Negative scl_slope flips which stored value maps to the maximum intensity.
  const scaled = image.slice();
  const view = new DataView(scaled.buffer);
  view.setFloat32(112, -1, true);
  view.setFloat32(116, 500, true); // scl_inter so intensities stay positive
  for (let i = 0; i < NX * NY * NZ; i++) {
    view.setFloat32(352 + 4 * i, 500 - view.getFloat32(352 + 4 * i, true), true);
  }
  const singleScaled = await (await loadDenoise()).denoise({ image: scaled, ...settings });
  const slabsScaled = await denoiseInSlabs({
    image: scaled,
    parts: 2,
    settings,
    denoise: async ({ image: part }) => (await loadDenoise()).denoise({ image: part, ...settings }),
  });
  assert.equal(sha256(slabsScaled), sha256(singleScaled));
});

test('what the slabs cannot split goes to one call unchanged, and bad slab outputs throw clearly', async () => {
  const image = phantom();
  const validMask = nifti(Array.from({ length: NX * NY * NZ }, () => 1), { datatype: 2 });
  const seen = [];
  const denoise = async ({ image: part }) => { seen.push(part); return part; };
  await denoiseInSlabs({ image, parts: 2, settings: { shrinkFactor: 2 }, denoise });
  await denoiseInSlabs({ image, parts: 1, denoise });
  const thin = nifti(Array.from({ length: NX * NY * 20 }, () => 1), { dims: [NX, NY, 20] });
  await denoiseInSlabs({ image: thin, parts: 4, denoise });
  const badMask = nifti(Array.from({ length: (NX - 1) * NY * NZ }, () => 1), { datatype: 2, dims: [NX - 1, NY, NZ] });
  await denoiseInSlabs({ image, mask: badMask, parts: 2, denoise });
  // Unsupported 4D image paired with a valid 3D mask must fall back without throwing TypeError.
  const fourD = image.slice();
  new DataView(fourD.buffer).setInt16(40, 4, true);
  new DataView(fourD.buffer).setInt16(48, 2, true);
  await denoiseInSlabs({ image: fourD, mask: validMask, parts: 2, denoise });
  // Non-finite float voxel (+Infinity) must fall back cleanly to one call.
  const infImage = image.slice();
  new DataView(infImage.buffer).setFloat32(352, Infinity, true);
  await denoiseInSlabs({ image: infImage, parts: 2, denoise });
  // Fractional radius must fall back cleanly so DenoiseImage validates it.
  await denoiseInSlabs({ image, parts: 2, settings: { patchRadius: 1.25 }, denoise });
  assert.equal(seen.length, 7);
  assert.equal(seen[0], image);
  assert.equal(seen[1], image);
  assert.equal(seen[2], thin);
  assert.equal(seen[3], image);
  assert.equal(seen[4], fourD);
  assert.equal(seen[5], infImage);
  assert.equal(seen[6], image);

  let call = 0;
  await assert.rejects(
    denoiseInSlabs({
      image,
      parts: 2,
      denoise: async ({ image: part }) => (call++ === 0 ? part : part.subarray(0, 400)),
    }),
    /slab 1 output does not match/,
  );
});
