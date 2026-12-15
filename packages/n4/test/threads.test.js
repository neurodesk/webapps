import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import createModule from "../wasm/n4-bias.mjs";
import { createN4 } from "../src/index.js";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function rampPhantom(n = 32) {
  const voxels = n ** 3;
  const image = new Uint8Array(352 + voxels * 4);
  const view = new DataView(image.buffer);
  view.setInt32(0, 348, true);
  [3, n, n, n, 1, 1, 1, 1].forEach((d, i) => view.setInt16(40 + 2 * i, d, true));
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  [1, 2, 2, 2, 1, 1, 1, 1].forEach((p, i) => view.setFloat32(76 + 4 * i, p, true));
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setInt16(254, 1, true);
  [[0, 2, 0], [1, 2, 0], [2, 2, 0]].forEach(([r, d, o]) => {
    view.setFloat32(280 + 16 * r + 4 * r, d, true);
    view.setFloat32(280 + 16 * r + 12, o, true);
  });
  image.set([0x6e, 0x2b, 0x31, 0x00], 344);
  const weight = new Uint8Array(352 + voxels);
  weight.set(image.subarray(0, 352));
  const wview = new DataView(weight.buffer);
  wview.setInt16(70, 2, true);
  wview.setInt16(72, 8, true);
  let k = 0;
  for (let z = 0; z < n; z++) {
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const inside = (x - n / 2) ** 2 + (y - n / 2) ** 2 + (z - n / 2) ** 2 < (n * 0.35) ** 2;
        view.setFloat32(352 + 4 * k, inside ? 100 * (0.6 + (0.8 * x) / (n - 1)) : 0, true);
        weight[352 + k] = inside ? 1 : 0;
        k++;
      }
    }
  }
  return { image, weight };
}

test("createN4 rejects invalid thread counts, refuses work after terminate(), and aborts if terminated during inflation", async () => {
  const wasmBinary = await readFile(new URL("../wasm/n4-bias.wasm", import.meta.url));
  for (const threads of [0, -1, 1.5, 129, "4", NaN]) {
    await assert.rejects(createN4({ createModule, wasmBinary, threads }), RangeError);
  }
  const n4 = await createN4({ createModule, wasmBinary, threads: 1 });
  n4.terminate();
  n4.terminate(); // idempotent
  const { image, weight } = rampPhantom(16);
  await assert.rejects(n4.correct({ image, weight }), /terminated/);

  // Calling terminate() while correct() awaits inflateNifti() must prevent entering WASM or spawning pthreads.
  let mod4;
  const inflight = await createN4({
    createModule: async (opts) => (mod4 = await createModule(opts)),
    wasmBinary,
    threads: 4,
  });
  const pending = inflight.correct({ image: gzipSync(image), weight: gzipSync(weight) });
  inflight.terminate();
  await assert.rejects(pending, /terminated/);
  assert.equal(mod4.PThread?.runningWorkers?.length ?? 0, 0);
  assert.equal(mod4.PThread?.unusedWorkers?.length ?? 0, 0);
});

test("createN4 runs 0 pthreads at 1 thread and 4 real ITK pool pthreads at 4 threads, tearing them down on terminate()", async () => {
  const wasmBinary = await readFile(new URL("../wasm/n4-bias.wasm", import.meta.url));
  const { image, weight } = rampPhantom(32);
  const options = { shrink: 2, bspline: [100, 3], convergence: [50, 0] };

  let mod1;
  let mod4;
  const oneA = await createN4({
    createModule: async (opts) => (mod1 = await createModule(opts)),
    wasmBinary,
    threads: 1,
  });
  const oneB = await createN4({ createModule, wasmBinary });
  const four = await createN4({
    createModule: async (opts) => (mod4 = await createModule(opts)),
    wasmBinary,
    threads: 4,
  });
  try {
    const resA = await oneA.correct({ image, weight, ...options });
    const resB = await oneB.correct({ image, weight, ...options });
    assert.equal(sha256(resA.corrected), sha256(resB.corrected));
    assert.equal(sha256(resA.bias), sha256(resB.bias));
    assert.equal(mod1.ENV.ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS, "1");
    assert.equal(mod1.PThread?.runningWorkers?.length ?? 0, 0);

    const res4 = await four.correct({ image, weight, ...options });
    assert.equal(mod4.ENV.ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS, "4");
    assert.equal(mod4.PThread.runningWorkers.length, 4);
    const a = new Float32Array(resA.corrected.buffer, resA.corrected.byteOffset + 352);
    const b = new Float32Array(res4.corrected.buffer, res4.corrected.byteOffset + 352);
    assert.equal(b.length, a.length);
    let maxDiff = 0;
    for (let i = 0; i < a.length; i++) maxDiff = Math.max(maxDiff, Math.abs(a[i] - b[i]));
    assert.ok(maxDiff < 0.1, `4-thread N4 maxDiff ${maxDiff} exceeded tolerance`);
  } finally {
    oneA.terminate();
    oneB.terminate();
    four.terminate();
  }
  assert.equal(mod4.PThread.runningWorkers.length, 0);
  assert.equal(mod4.PThread.unusedWorkers.length, 0);
});
