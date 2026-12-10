// Regression: default mode on a full-size T1 grows the heap past 2 GiB, and wasm32 exports return
// i32, so pointers up there arrive as negative numbers. Fake exports place every buffer above 2 GiB
// in a real (lazily committed) WebAssembly.Memory and return pointers signed, as the module does,
// from a frozen object, as WebAssembly exports are.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bindSynthseg } from '../src/wasm.js';

const PAGE = 65536;
const TWO_GIB = 2 ** 31;

function fakeExports() {
  const memory = new WebAssembly.Memory({ initial: TWO_GIB / PAGE + 64 });
  let next = TWO_GIB + PAGE;
  const place = (bytes) => {
    const ptr = next;
    next += Math.ceil(bytes / 8) * 8;
    return ptr;
  };
  const signed = (ptr) => ptr | 0;
  const voxels = 8;
  const dims = place(12);
  new Uint32Array(memory.buffer, dims, 3).set([2, 2, 2]);
  const affine = place(96);
  new Float64Array(memory.buffer, affine, 12).set([1, 0, 0, 10, 0, 1, 0, 20, 0, 0, 1, 30]);
  const input = place(4 * voxels);
  new Float32Array(memory.buffer, input, voxels).set([1, 2, 3, 4, 5, 6, 7, 8]);
  const flipped = place(4 * voxels);
  new Float32Array(memory.buffer, flipped, voxels).set([8, 7, 6, 5, 4, 3, 2, 1]);
  const scratch = place(4 * 2 * voxels);
  const labels = place(4);
  new Uint8Array(memory.buffer, labels, 4).set([1, 2, 3, 4]);
  const volumes = place(8 * 33);
  new Float64Array(memory.buffer, volumes, 33).fill(1.5);
  const tissue = place(3);
  new Uint8Array(memory.buffer, tissue, 3).set([7, 8, 9]);
  const seg = place(8);
  // Frozen like a real module's exports.
  return Object.freeze({
    memory,
    scratch,
    alloc: (len) => signed(place(len)),
    dealloc: () => {},
    seg_error_ptr: () => 0,
    seg_error_len: () => 0,
    seg_new_at_resolution: () => signed(seg),
    seg_padded: () => signed(dims),
    seg_input_dims: () => signed(dims),
    seg_output_dims: () => signed(dims),
    seg_affine: () => signed(affine),
    seg_input: () => signed(input),
    seg_flipped_input: () => signed(flipped),
    seg_scratch: () => signed(scratch),
    seg_accumulate: () => {},
    seg_labels: () => signed(labels),
    seg_labels_len: () => 4,
    seg_volumes: () => signed(volumes),
    seg_tissue: () => signed(tissue),
    seg_tissue_len: () => 3,
    seg_free: () => {},
  });
}

test('reads pointers above 2 GiB as unsigned', () => {
  const exports = fakeExports();
  const { Segmenter } = bindSynthseg(exports);
  const segmenter = new Segmenter(new Uint8Array([1, 2, 3]));
  assert.deepEqual(segmenter.padded, [2, 2, 2]);
  assert.deepEqual(segmenter.geometry.outputAffine, [[1, 0, 0, 10], [0, 1, 0, 20], [0, 0, 1, 30]]);
  assert.deepEqual(Array.from(segmenter.input()), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(Array.from(segmenter.flippedInput()), [8, 7, 6, 5, 4, 3, 2, 1]);
  const posteriors = Float32Array.from({ length: 16 }, (_, i) => i / 16);
  segmenter.posteriors(posteriors, { flipped: true });
  assert.deepEqual(new Float32Array(exports.memory.buffer, exports.scratch, 16), posteriors);
  const { buffer, volumes, tissues } = segmenter.labels();
  assert.deepEqual(Array.from(buffer), [1, 2, 3, 4]);
  assert.equal(volumes.length, 33);
  assert.equal(volumes[32], 1.5);
  assert.deepEqual(Array.from(tissues.csf), [7, 8, 9]);
  segmenter.free();
});
