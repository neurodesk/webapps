import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { formatNonFiniteWarning, loadDegibbs, sanitizeNonFinite, sliceAxes } from "../src/wasm.js";
import { derivativeSidecar } from "../src/outputs.js";

const { degibbs } = await loadDegibbs(readFileSync(new URL("../src/degibbs.wasm", import.meta.url)));

test("a constant volume is unchanged", () => {
  const dims = [16, 12, 3];
  const out = degibbs(new Float32Array(16 * 12 * 3 * 2).fill(5), dims, 2);
  for (const value of out) assert.ok(Math.abs(value - 5) < 1e-4, `${value}`);
});

test("every slice is corrected the same way, whatever its position", () => {
  const dims = [16, 12, 2];
  const slice = Float32Array.from({ length: 16 * 12 }, (_, i) => ((i % 16) > 5 && (i % 16) < 11 ? 100 : 0));
  const data = new Float32Array(slice.length * 2);
  data.set(slice, 0);
  data.set(slice, slice.length);
  const out = degibbs(data, dims, 1);
  assert.deepEqual(out.subarray(0, slice.length), out.subarray(slice.length));
});

test("invalid options and sizes are refused", () => {
  assert.throws(() => degibbs(new Float32Array(8), [2, 2, 2], 1, { axes: [0, 0] }), /different in-plane axes/);
  assert.throws(() => degibbs(new Float32Array(7), [2, 2, 2], 1), /Expected 8 voxels/);
});

test("SliceEncodingDirection selects the in-plane axes", () => {
  assert.deepEqual(sliceAxes(undefined), [0, 1]);
  assert.deepEqual(sliceAxes("k-"), [0, 1]);
  assert.deepEqual(sliceAxes("j"), [0, 2]);
  assert.deepEqual(sliceAxes("i"), [1, 2]);
  assert.throws(() => sliceAxes("x"), /Unknown/);
});

test("non-finite voxels are treated as 0 without wiping out the slice, and all-non-finite images are refused", () => {
  const dims = [16, 12, 2];
  const sliceLen = dims[0] * dims[1];
  const data = new Float32Array(sliceLen * dims[2]);
  for (let z = 0; z < dims[2]; z++) {
    for (let y = 3; y < 9; y++) {
      for (let x = 4; x < 12; x++) data[x + dims[0] * (y + dims[1] * z)] = 100;
    }
  }
  // Place a few NaN voxels in slice 0 and leave slice 1 clean; also test NaN background.
  const withNans = data.slice();
  withNans[0] = Number.NaN;
  withNans[1] = Number.POSITIVE_INFINITY;
  withNans[2] = Number.NaN;
  const sanitized = sanitizeNonFinite(withNans);
  assert.equal(sanitized.nonFiniteCount, 3);
  const out = degibbs(withNans, dims, 1);
  assert.ok(out.every(Number.isFinite), "output must have no NaN/Inf voxels");
  // Slice 0 must match clean slice 1 since the 3 NaNs were on background voxels that became 0.
  assert.deepEqual(out.subarray(0, sliceLen), out.subarray(sliceLen));

  // One completely non-finite frame in a multi-frame image is named in invalidFrames and warning, while keeping the valid frame.
  const twoFrames = new Float32Array(sliceLen * dims[2] * 2);
  twoFrames.set(data, 0);
  twoFrames.fill(Number.NaN, sliceLen * dims[2]);
  const partial = sanitizeNonFinite(twoFrames, 2);
  assert.deepEqual(partial.invalidFrames, [2]);
  assert.match(formatNonFiniteWarning(partial.nonFiniteCount, partial.invalidFrames), /frame 2 has no finite voxels/);
  const partialSidecar = derivativeSidecar(null, { nonFiniteReplaced: partial.nonFiniteCount, invalidFrames: partial.invalidFrames });
  assert.deepEqual(partialSidecar.InvalidFrames, [2]);
  assert.match(partialSidecar.Description, /frame 2 had no finite voxels/);

  // All-NaN input is refused clearly.
  const allNan = new Float32Array(sliceLen * dims[2]).fill(Number.NaN);
  assert.throws(() => sanitizeNonFinite(allNan), /no finite voxels/);
  assert.throws(() => degibbs(allNan, dims, 1), /no finite voxels/);
});
