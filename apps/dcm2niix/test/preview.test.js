import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'fflate';
import { decodeNiftiPreview, renderOrthogonalMosaic } from '../src/preview.js';

function syntheticNifti({ dims = [10, 10, 6], frames = 1, gzip = false, fill } = {}) {
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz * frames;
  const bytes = new Uint8Array(352 + total * 4);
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
  view.setFloat32(80, 1, true);
  view.setFloat32(84, 1, true);
  view.setFloat32(88, 1.5, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  bytes.set(new TextEncoder().encode('n+1\0'), 344);
  let idx = 0;
  for (let t = 0; t < frames; t += 1) {
    for (let z = 0; z < nz; z += 1) {
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          const val = fill ? fill(x, y, z, t) : (t === 0 ? 50 + z * 40 + x * 4 + y * 2 : 99999);
          view.setFloat32(352 + idx * 4, val, true);
          idx += 1;
        }
      }
    }
  }
  return gzip ? gzipSync(bytes) : bytes;
}

test('decodeNiftiPreview reads volume 0 of gzipped 4D NIfTIs and scrubs axial slices cleanly', () => {
  const gz = syntheticNifti({
    dims: [8, 8, 6],
    frames: 4,
    gzip: true,
    fill: (x, y, z, t) => (t > 0 ? 80000 : (z === 0 ? 10 : 100 + z * 80 + x * 5 + y)),
  });
  const volume = decodeNiftiPreview(gz);
  assert.deepEqual(volume.dims, [8, 8, 6]);
  assert.equal(volume.frames, 4);
  assert.ok(volume.window[1] < 1000, `volume 0 window must ignore later frames: ${volume.window}`);

  const lowSlice = renderOrthogonalMosaic(volume, { axialSlice: 0, maxPanelSize: 64, gap: 2 });
  const highSlice = renderOrthogonalMosaic(volume, { axialSlice: 5, maxPanelSize: 64, gap: 2 });
  assert.deepEqual(lowSlice.planes, ['Axial', 'Coronal', 'Sagittal']);
  assert.equal(lowSlice.axialSlice, 0);
  assert.equal(highSlice.axialSlice, 5);

  const panelPixelSum = (mosaic) => {
    let sum = 0;
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 64; x += 1) sum += mosaic.rgba[(y * mosaic.width + x) * 4];
    }
    return sum;
  };
  assert.ok(panelPixelSum(highSlice) > panelPixelSum(lowSlice), 'higher axial slice should render brighter');
});

test('renderOrthogonalMosaic falls back to single Axial plane for 2D slices and rejects truncated buffers', () => {
  const volume = decodeNiftiPreview(syntheticNifti({ dims: [12, 12, 1], frames: 1, gzip: false }));
  const mosaic = renderOrthogonalMosaic(volume, { maxPanelSize: 64 });
  assert.deepEqual(mosaic.planes, ['Axial']);
  assert.equal(mosaic.width, 64);
  assert.equal(mosaic.height, 64);
  assert.throws(() => decodeNiftiPreview(new Uint8Array(64)));
});
