import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'fflate';
import { decodeNiftiPreview, MAX_PREVIEW_BYTES, renderOrthogonalMosaic } from '../src/preview.js';

function syntheticNifti({
  dims = [10, 10, 6],
  ndim,
  frames = 1,
  pixDims = [1, 1, 1.5],
  datatype = 16,
  bitpix = 32,
  voxOffset = 352,
  sizeofHdr = 348,
  magic = 'n+1\0',
  sform = null,
  gzip = false,
  fill,
} = {}) {
  const [nx, ny, nz] = dims;
  const voxelCount = Math.max(0, nx) * Math.max(0, ny) * Math.max(1, nz) * Math.max(1, frames);
  const bytes = new Uint8Array(Math.max(352, voxOffset) + voxelCount * 4);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, sizeofHdr, true);
  view.setInt16(40, ndim ?? (frames > 1 ? 4 : 3), true);
  view.setInt16(42, nx, true);
  view.setInt16(44, ny, true);
  view.setInt16(46, nz, true);
  view.setInt16(48, frames, true);
  view.setInt16(70, datatype, true);
  view.setInt16(72, bitpix, true);
  view.setFloat32(76, 1, true);
  view.setFloat32(80, pixDims[0], true);
  view.setFloat32(84, pixDims[1], true);
  view.setFloat32(88, pixDims[2], true);
  view.setFloat32(108, voxOffset, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  if (sform) {
    view.setInt16(254, 1, true);
    for (let c = 0; c < 4; c += 1) {
      view.setFloat32(280 + c * 4, sform[0][c], true);
      view.setFloat32(296 + c * 4, sform[1][c], true);
      view.setFloat32(312 + c * 4, sform[2][c], true);
    }
  }
  if (magic !== null) {
    bytes.set(new TextEncoder().encode(magic), 344);
  }
  if (voxelCount > 0 && voxOffset >= 348 && voxOffset + voxelCount * 4 <= bytes.byteLength) {
    let idx = 0;
    for (let t = 0; t < frames; t += 1) {
      for (let z = 0; z < nz; z += 1) {
        for (let y = 0; y < ny; y += 1) {
          for (let x = 0; x < nx; x += 1) {
            const val = fill ? fill(x, y, z, t) : (t === 0 ? 50 + z * 40 + x * 4 + y * 2 : 99999);
            view.setFloat32(voxOffset + idx * 4, val, true);
            idx += 1;
          }
        }
      }
    }
  }
  return gzip ? gzipSync(bytes) : bytes;
}

function panelRectSum(mosaic, panelIndex, panelSize, gap, x0, x1, y0, y1) {
  const base = panelIndex * (panelSize + gap);
  let sum = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      sum += mosaic.rgba[(y * mosaic.width + base + x) * 4];
    }
  }
  return sum;
}

test('decodeNiftiPreview reads volume 0 of gzipped 4D NIfTIs and scrubs axial slices cleanly', () => {
  const gz = syntheticNifti({
    dims: [8, 8, 6],
    frames: 4,
    gzip: true,
    sform: [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1.5, 0],
    ],
    fill: (x, y, z, t) => (t > 0 ? 80000 : (z === 0 ? 10 : 100 + z * 80 + x * 5 + y)),
  });
  const volume = decodeNiftiPreview(gz);
  assert.equal(volume.orientationKnown, true);
  assert.deepEqual(volume.dims, [8, 8, 6]);
  assert.equal(volume.frames, 4);
  assert.ok(volume.window[1] < 1000, `volume 0 window must ignore later frames: ${volume.window}`);

  const lowSlice = renderOrthogonalMosaic(volume, { axialSlice: 0, maxPanelSize: 64, gap: 2 });
  const highSlice = renderOrthogonalMosaic(volume, { axialSlice: 5, maxPanelSize: 64, gap: 2 });
  assert.deepEqual(lowSlice.planes, ['Axial', 'Coronal', 'Sagittal']);
  assert.deepEqual(lowSlice.markers, [{ left: 'R', right: 'L' }, { left: 'R', right: 'L' }, null]);
  assert.equal(lowSlice.axialSlice, 0);
  assert.equal(highSlice.axialSlice, 5);

  assert.ok(
    panelRectSum(highSlice, 0, 64, 2, 0, 64, 0, 64) > panelRectSum(lowSlice, 0, 64, 2, 0, 64, 0, 64),
    'higher axial slice should render brighter',
  );
});

test('decodeNiftiPreview reorients asymmetric sagittal sform into RAS before axial scrubbing', () => {
  // Raw voxel axis 0 (length 4) maps to world +Z (Superior, 1.5 mm),
  // raw axis 1 (length 6) maps to world +Y (Anterior, 1 mm),
  // raw axis 2 (length 8) maps to world +X (Right, 2 mm).
  const sagittal = syntheticNifti({
    dims: [4, 6, 8],
    pixDims: [1.5, 1, 2],
    sform: [
      [0, 0, 2, 0],
      [0, 1, 0, 0],
      [1.5, 0, 0, 0],
    ],
    fill: (i) => 100 + i * 250,
  });
  const volume = decodeNiftiPreview(sagittal);
  assert.deepEqual(volume.dims, [8, 6, 4], 'RAS dims must follow affine permutation, not raw [4, 6, 8]');
  assert.deepEqual(volume.voxelSize, [2, 1, 1.5]);

  const inferiorAxial = renderOrthogonalMosaic(volume, { axialSlice: 0, maxPanelSize: 64, gap: 2 });
  const superiorAxial = renderOrthogonalMosaic(volume, { axialSlice: 3, maxPanelSize: 64, gap: 2 });
  assert.equal(inferiorAxial.axialSlice, 0);
  assert.equal(superiorAxial.axialSlice, 3);
  assert.ok(
    panelRectSum(superiorAxial, 0, 64, 2, 0, 64, 0, 64) > panelRectSum(inferiorAxial, 0, 64, 2, 0, 64, 0, 64),
    'axial slider must scrub along RAS superior-inferior axis (raw axis 0)',
  );

  // In Sagittal pane (index 2), superior (top half) must be brighter than inferior (bottom half).
  const sagTop = panelRectSum(superiorAxial, 2, 64, 2, 0, 64, 0, 32);
  const sagBottom = panelRectSum(superiorAxial, 2, 64, 2, 0, 64, 32, 64);
  assert.ok(sagTop > sagBottom, `expected sagittal superior top (${sagTop}) brighter than inferior bottom (${sagBottom})`);
});

test('X-flipped affine flips radiological left/right placement on Axial and Coronal panes', () => {
  const fill = (x) => (x >= 6 ? 1000 : 100);
  const ras = decodeNiftiPreview(syntheticNifti({
    dims: [8, 8, 6],
    pixDims: [1, 1, 1],
    sform: [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
    ],
    fill,
  }));
  const las = decodeNiftiPreview(syntheticNifti({
    dims: [8, 8, 6],
    pixDims: [1, 1, 1],
    sform: [
      [-1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
    ],
    fill,
  }));

  const rasMosaic = renderOrthogonalMosaic(ras, { axialSlice: 3, maxPanelSize: 64, gap: 2 });
  const lasMosaic = renderOrthogonalMosaic(las, { axialSlice: 3, maxPanelSize: 64, gap: 2 });

  for (const panelIndex of [0, 1]) {
    const rasLeft = panelRectSum(rasMosaic, panelIndex, 64, 2, 0, 32, 0, 64);
    const rasRight = panelRectSum(rasMosaic, panelIndex, 64, 2, 32, 64, 0, 64);
    assert.ok(rasLeft > rasRight, `RAS panel ${panelIndex}: patient Right (+X) must appear on radiological left (R)`);

    const lasLeft = panelRectSum(lasMosaic, panelIndex, 64, 2, 0, 32, 0, 64);
    const lasRight = panelRectSum(lasMosaic, panelIndex, 64, 2, 32, 64, 0, 64);
    assert.ok(lasRight > lasLeft, `LAS panel ${panelIndex}: negative-X landmark must appear on radiological right (L)`);
  }
});

test('unknown, singular, or nonfinite NIfTI orientation suppresses anatomical plane labels and R/L markers', () => {
  const cases = [
    { name: 'absent qform and sform', bytes: syntheticNifti({ dims: [8, 8, 6] }) },
    {
      name: 'singular sform',
      bytes: syntheticNifti({
        dims: [8, 8, 6],
        sform: [
          [1, 0, 0, 0],
          [1, 0, 0, 0],
          [0, 0, 1, 0],
        ],
      }),
    },
    {
      name: 'nonfinite sform',
      bytes: syntheticNifti({
        dims: [8, 8, 6],
        sform: [
          [Number.NaN, 0, 0, 0],
          [0, 1, 0, 0],
          [0, 0, 1, 0],
        ],
      }),
    },
  ];
  for (const { name, bytes } of cases) {
    const volume = decodeNiftiPreview(bytes);
    assert.equal(volume.orientationKnown, false, `${name}: orientationKnown must be false`);
    const mosaic = renderOrthogonalMosaic(volume, { maxPanelSize: 64, gap: 2 });
    assert.deepEqual(mosaic.planes, ['Slice K', 'Slice J', 'Slice I'], `${name}: expected neutral slice labels`);
    assert.deepEqual(mosaic.markers, [null, null, null], `${name}: R/L markers must be suppressed`);
  }
});

test('renderOrthogonalMosaic falls back to single Axial plane for 2D slices and validates headers strictly', () => {
  const volume = decodeNiftiPreview(syntheticNifti({
    dims: [12, 12, 1],
    frames: 1,
    gzip: false,
    sform: [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1.5, 0],
    ],
  }));
  const mosaic = renderOrthogonalMosaic(volume, { maxPanelSize: 64 });
  assert.deepEqual(mosaic.planes, ['Axial']);
  assert.deepEqual(mosaic.markers, [{ left: 'R', right: 'L' }]);
  assert.equal(mosaic.width, 64);
  assert.equal(mosaic.height, 64);

  // Truncated and malformed headers must be rejected strictly.
  assert.throws(() => decodeNiftiPreview(new Uint8Array(64)), /NIfTI/);
  assert.throws(() => decodeNiftiPreview(syntheticNifti({ magic: '\0\0\0\0' })), /n\+1/i);
  assert.throws(() => decodeNiftiPreview(syntheticNifti({ magic: 'ni1\0' })), /n\+1/i);
  assert.throws(() => decodeNiftiPreview(syntheticNifti({ sizeofHdr: 400 })), /NIfTI-1/);
  assert.throws(() => decodeNiftiPreview(syntheticNifti({ datatype: 16, bitpix: 16 })), /bitpix/i);
  assert.throws(() => decodeNiftiPreview(syntheticNifti({ dims: [8, 8, -4] })), /dimensions/i);
  assert.throws(() => decodeNiftiPreview(syntheticNifti({ dims: [8, 8, 0], ndim: 3 })), /dimensions/i);
  assert.throws(() => decodeNiftiPreview(syntheticNifti({ voxOffset: 300 })), /voxel offset/i);

  // Oversized vox_offset must be rejected before decompression allocates past MAX_PREVIEW_BYTES.
  const hugeOffsetHeader = syntheticNifti({ dims: [4, 4, 4] });
  new DataView(hugeOffsetHeader.buffer).setFloat32(108, MAX_PREVIEW_BYTES + 4096, true);
  assert.throws(() => decodeNiftiPreview(hugeOffsetHeader), /memory limit/i);
  assert.throws(() => decodeNiftiPreview(gzipSync(hugeOffsetHeader)), /memory limit/i);
});
