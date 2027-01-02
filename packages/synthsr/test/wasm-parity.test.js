import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadSynthsr } from '../src/wasm.js';
import { finish, flipInput, prepare, readVolume, writeVolume } from '../src/volume.js';

const wasmUrl = new URL('../src/synthsr.wasm', import.meta.url);
const fixture = (name) => readFileSync(new URL(`../../../apps/synthsr/test/fixtures/${name}`, import.meta.url));

test('synthsr.wasm matches JS volume.js pre/post across fixtures', async () => {
  const { Synthesizer } = await loadSynthsr(readFileSync(wasmUrl));
  for (const [name, ct] of [['anisotropic', false], ['permuted', false], ['ct', true], ['validation', false]]) {
    const raw = fixture(`${name}.nii.gz`);
    const vol = readVolume(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    const jsPrep = prepare(vol, { ct });

    const synth = new Synthesizer(raw, { ct });
    try {
      assert.deepEqual(synth.geometry.inputShape, vol.dims, `${name} inputShape`);
      assert.deepEqual(synth.geometry.paddedShape, jsPrep.paddedDims, `${name} paddedShape`);
      assert.deepEqual(synth.geometry.outputShape, jsPrep.dims, `${name} outputShape`);
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 4; c++) {
          assert.ok(
            Math.abs(synth.geometry.outputAffine[r][c] - jsPrep.affine[r][c]) < 1e-12,
            `${name} affine[${r}][${c}]`,
          );
        }
      }

      const wasmInput = synth.input();
      assert.equal(wasmInput.length, jsPrep.input.length, `${name} input len`);
      let maxInputDiff = 0;
      for (let i = 0; i < wasmInput.length; i++) {
        maxInputDiff = Math.max(maxInputDiff, Math.abs(wasmInput[i] - jsPrep.input[i]));
      }
      assert.ok(maxInputDiff <= 1e-6, `${name} input max diff ${maxInputDiff}`);

      const wasmFlip = synth.flippedInput();
      const jsFlip = flipInput(wasmInput, jsPrep.paddedDims);
      assert.deepEqual(wasmFlip, jsFlip, `${name} flippedInput bit-identical`);

      const pred = new Float32Array(wasmInput.length);
      for (let i = 0; i < pred.length; i++) pred[i] = wasmInput[i] * 128.0;

      for (const sharpen of [true, false]) {
        const jsOut = new Uint8Array(writeVolume(finish(pred, jsPrep, { sharpen })));
        const { buffer: wasmOut } = synth.finish(pred, { sharpen, gzip: false });
        assert.equal(wasmOut.length, jsOut.length, `${name} sharpen=${sharpen} length`);
        assert.deepEqual(wasmOut.subarray(0, 352), jsOut.subarray(0, 352), `${name} sharpen=${sharpen} NIfTI header`);
        let maxVoxelDiff = 0;
        for (let i = 352; i < wasmOut.length; i++) {
          maxVoxelDiff = Math.max(maxVoxelDiff, Math.abs(wasmOut[i] - jsOut[i]));
        }
        assert.ok(maxVoxelDiff <= 1, `${name} sharpen=${sharpen} max voxel diff ${maxVoxelDiff}`);
      }
    } finally {
      synth.free();
    }
  }
});
