import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { loadSynthsr } from '../src/wasm.js';

const wasmUrl = new URL('../src/synthsr.wasm', import.meta.url);
const fixture = (name) => readFileSync(new URL(`../../../apps/synthsr/test/fixtures/${name}`, import.meta.url));
const spatialCases = JSON.parse(fixture('spatial.json').toString('utf8'));

test('synthsr.wasm matches pinned spatial fixtures and roundtrips NIfTI output', async () => {
  const { Synthesizer } = await loadSynthsr(readFileSync(wasmUrl));
  for (const spec of spatialCases) {
    const raw = fixture(`${spec.name}.nii.gz`);
    const expectedInputBytes = fixture(`${spec.name}-input.bin`);
    const expectedInput = new Float32Array(
      expectedInputBytes.buffer,
      expectedInputBytes.byteOffset,
      expectedInputBytes.byteLength / 4,
    );
    const synth = new Synthesizer(raw, { ct: spec.ct });
    try {
      assert.deepEqual(synth.geometry.paddedShape, spec.paddedDims, `${spec.name} paddedShape`);
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 4; c++) {
          assert.ok(
            Math.abs(synth.geometry.outputAffine[r][c] - spec.affine[r][c]) < 1e-12,
            `${spec.name} affine[${r}][${c}]`,
          );
        }
      }

      const wasmInput = synth.input();
      assert.equal(wasmInput.length, expectedInput.length, `${spec.name} input len`);
      let maxInputDiff = 0;
      for (let i = 0; i < wasmInput.length; i++) {
        maxInputDiff = Math.max(maxInputDiff, Math.abs(wasmInput[i] - expectedInput[i]));
      }
      assert.ok(maxInputDiff <= 1e-6, `${spec.name} input max diff ${maxInputDiff}`);

      // Flipping twice along x returns the original input bits.
      const flipped = synth.flippedInput();
      assert.equal(flipped.length, wasmInput.length);
      const [nx, ny, nz] = synth.geometry.paddedShape;
      for (let z = 0; z < nz; z++) {
        for (let y = 0; y < ny; y++) {
          for (let x = 0; x < nx; x++) {
            const a = (x * ny + y) * nz + z;
            const b = ((nx - 1 - x) * ny + y) * nz + z;
            assert.equal(flipped[a], wasmInput[b], `${spec.name} flip (${x},${y},${z})`);
          }
        }
      }

      // Deterministic synthetic prediction produces valid NIfTI-1 headers (plain and gzipped).
      const pred = new Float32Array(wasmInput.length);
      for (let i = 0; i < pred.length; i++) pred[i] = wasmInput[i] * 128.0;

      const { buffer: plain } = synth.finish(pred, { sharpen: true, gzip: false });
      const { buffer: gzipped } = synth.finish(pred, { sharpen: true, gzip: true });
      assert.equal(gzipped[0], 0x1f);
      assert.equal(gzipped[1], 0x8b);
      const inflated = gunzipSync(gzipped);
      assert.deepEqual(new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength), plain);

      const header = new DataView(plain.buffer, plain.byteOffset, 352);
      assert.equal(header.getInt32(0, true), 348);
      assert.deepEqual(
        [header.getInt16(42, true), header.getInt16(44, true), header.getInt16(46, true)],
        synth.geometry.outputShape,
      );
      assert.equal(header.getInt16(70, true), 2);
      assert.equal(plain.length, 352 + synth.geometry.outputShape.reduce((a, b) => a * b, 1));
    } finally {
      synth.free();
    }
  }
});

test('synthsr.wasm surfaces invalid NIfTI errors', async () => {
  const { Synthesizer } = await loadSynthsr(readFileSync(wasmUrl));
  assert.throws(() => new Synthesizer(new Uint8Array(16)), /Choose a NIfTI image/);
});
