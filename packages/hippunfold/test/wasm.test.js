import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import initWasm, {
  build_crop_ref,
  decode_nifti_f32,
  encode_nifti_u8,
  prep_laynii_rim,
  shape_inject,
  version,
} from '../wasm/hippunfold_wasm.js';

let initialized = false;
async function ensureWasm() {
  if (!initialized) {
    const wasmBytes = await readFile(new URL('../wasm/hippunfold_wasm_bg.wasm', import.meta.url));
    await initWasm({ module_or_path: wasmBytes });
    initialized = true;
  }
}

test('hippunfold_wasm initializes and round-trips NIfTI, LayNii rim, and crop_ref', async () => {
  await ensureWasm();
  assert.match(version(), /^\d+\.\d+\.\d+/);

  const dims = new Uint32Array([12, 12, 12]);
  const affine = new Float64Array([
    0.5, 0, 0, -3,
    0, 0.5, 0, -3,
    0, 0, 0.5, -3,
    0, 0, 0, 1,
  ]);
  const data = new Uint8Array(12 * 12 * 12);
  for (let z = 3; z <= 8; z++) {
    for (let y = 3; y <= 8; y++) {
      for (let x = 3; x <= 8; x++) {
        const idx = x + 12 * (y + 12 * z);
        if (x === 3) data[idx] = 2; // SRLM (src)
        else if (x === 8) data[idx] = 0; // outer (sink)
        else data[idx] = 1; // GM
      }
    }
  }

  const nii = encode_nifti_u8(dims, affine, data, true);
  assert.ok(nii.byteLength > 50);

  const decoded = decode_nifti_f32(nii);
  assert.deepEqual(Array.from(decoded.dims), [12, 12, 12]);
  assert.equal(decoded.data[4 + 12 * (4 + 12 * 4)], 1);

  const rimBytes = prep_laynii_rim(nii, false);
  const rim = decode_nifti_f32(rimBytes);
  // GM (1) -> 3, src (2) -> 2, sink (0) -> 1
  assert.equal(rim.data[4 + 12 * (4 + 12 * 4)], 3);
  assert.equal(rim.data[3 + 12 * (4 + 12 * 4)], 2);
  assert.equal(rim.data[0], 1);

  const cropRefBytes = build_crop_ref(nii);
  const cropRef = decode_nifti_f32(cropRefBytes);
  assert.deepEqual(Array.from(cropRef.dims), [256, 256, 256]);
});

test('hippunfold_wasm shape_inject isolates malformed dentate template bytes into dentate_warning', async () => {
  await ensureWasm();
  const dims = new Uint32Array([12, 12, 12]);
  const affine = new Float64Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);
  const data = new Uint8Array(12 * 12 * 12);
  for (let z = 4; z < 8; z++) {
    for (let y = 4; y < 8; y++) {
      for (let x = 4; x < 8; x++) {
        data[x + 12 * (y + 12 * z)] = 1;
      }
    }
  }
  data[5 + 12 * (5 + 12 * 5)] = 2;
  const nii = encode_nifti_u8(dims, affine, data, true);
  const corruptDentate = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

  const out = shape_inject(nii, nii, corruptDentate, 1.0, true);
  assert.ok(out.hipp_dseg && out.hipp_dseg.byteLength > 50, 'expected hippocampal output despite corrupt dentate template');
  assert.equal(out.dentate_dseg, null);
  assert.match(out.dentate_warning || '', /Dentate template decode failed/);
});
