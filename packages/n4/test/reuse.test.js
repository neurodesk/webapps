import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { syntheticNifti } from "../../../test-utils/nifti-fixture.mjs";
import { createN4, inflateNifti } from "../src/index.js";
import createModule from "../wasm/n4-bias.mjs";

test("a kernel trap is preserved even when restoring its stack also fails", async () => {
  const trap = new Error("kernel trap");
  let restored = false;
  const n4 = await createN4({ createModule: async () => ({
    stackSave: () => 1024,
    stackRestore: (stack) => {
      assert.equal(stack, 1024);
      restored = true;
      throw new Error("restore failure");
    },
    callMain: () => { throw trap; },
    FS: { mkdir() {}, writeFile() {}, readdir: () => [], rmdir() {} },
  }) });
  await assert.rejects(n4.correct({ image: new Uint8Array(0) }), (error) => error === trap);
  assert.equal(restored, true);
});

test("N4 uses the sform for the image and weight without changing the fit", async () => {
  const n4 = await createN4({ createModule, wasmBinary: await readFile(new URL("../wasm/n4-bias.wasm", import.meta.url)) });
  const image = syntheticNifti({ dims: [8, 8, 8], value: (i) => 100 + i % 53, gzip: false });
  const weight = syntheticNifti({ dims: [8, 8, 8], value: () => 1, gzip: false });
  const options = { shrink: 1, convergence: [1, 0], bspline: [20, 3] };
  const control = await n4.correct({ image, weight, ...options });
  for (const volume of [image, weight]) {
    volume.writeInt16LE(2, 254);
    volume.writeFloatLE(110, 268);
  }
  const result = await n4.correct({ image: gzipSync(image), weight, ...options });
  for (const key of ["corrected", "bias"]) {
    const origin = (bytes) => new DataView(bytes.buffer, bytes.byteOffset).getFloat32(292, true);
    assert.equal(origin(result[key]), origin(control[key]));
    assert.deepEqual(result[key].subarray(352), control[key].subarray(352));
  }
  assert.equal(weight.readFloatLE(268), 110);
});

test("N4 refuses unsupported shear before ITK reads the image or weight", async () => {
  const n4 = await createN4({ createModule, wasmBinary: await readFile(new URL("../wasm/n4-bias.wasm", import.meta.url)) });
  const image = syntheticNifti({ dims: [8, 8, 8], gzip: false });
  const sheared = Buffer.from(image);
  sheared.writeInt16LE(0, 252);
  sheared.writeFloatLE(0.25, 284);
  await assert.rejects(n4.correct({ image: sheared }), /sheared.*resample/i);
  await assert.rejects(n4.correct({ image, weight: sheared }), /sheared.*resample/i);
});

test("N4 decodes numeric kernel failures and restores the stack", async () => {
  let restored;
  const n4 = await createN4({ createModule: async () => ({
    stackSave: () => 128,
    stackRestore: (stack) => { restored = stack; },
    callMain: () => { throw 4096; },
    getExceptionMessage: () => "ITK failed to read the weights",
    FS: { mkdir() {}, writeFile() {}, readdir: () => [], rmdir() {} },
  }) });
  await assert.rejects(n4.correct({ image: syntheticNifti() }), /ITK failed to read the weights/);
  assert.equal(restored, 128);
});

test("N4 bounds a compressed series by its header while allowing more than one kernel volume", async () => {
  const volume = syntheticNifti({ dims: [8, 8, 8], gzip: false });
  const series = Buffer.concat([volume, volume.subarray(352)]);
  series.writeInt16LE(4, 40);
  series.writeInt16LE(2, 48);
  assert.deepEqual(await inflateNifti(gzipSync(series), volume.length), new Uint8Array(series));
  await assert.rejects(inflateNifti(gzipSync(series.subarray(0, -1))), /truncated/i);
  const padded = Buffer.concat([series, Buffer.alloc(16 * 1024)]);
  assert.deepEqual(await inflateNifti(gzipSync(padded), volume.length), new Uint8Array(padded));
  const oversized = Buffer.concat([series, Buffer.alloc(128 * 1024)]);
  await assert.rejects(inflateNifti(gzipSync(oversized)), /exceeds.*bytes/i);
});

test("N4 bounds float32 data by datatype even when bitpix disagrees", async () => {
  const raw = syntheticNifti({ dims: [16, 16, 16], gzip: false });
  for (const bitpix of [0, 8, 64]) {
    raw.writeInt16LE(bitpix, 72);
    assert.deepEqual(await inflateNifti(gzipSync(raw), raw.length), new Uint8Array(raw));
    await assert.rejects(inflateNifti(gzipSync(raw.subarray(0, -1))), /truncated/i);
  }
});

test("N4 checks gzip integrity and accepts a volume exactly at the decoded limit", async () => {
  const raw = syntheticNifti({ gzip: false });
  const gzip = gzipSync(raw);
  assert.deepEqual(await inflateNifti(gzip, raw.length), new Uint8Array(raw));
  await assert.rejects(inflateNifti(gzip, raw.length - 1), /exceeds.*bytes/i);
  await assert.rejects(inflateNifti(gzip.subarray(0, -2)), /truncated|damaged/i);
});

test("one N4 instance corrects 200 images without consuming its stack", async () => {
  let module;
  const n4 = await createN4({
    createModule: async (options) => (module = await createModule(options)),
    wasmBinary: await readFile(new URL("../wasm/n4-bias.wasm", import.meta.url)),
  });
  const image = syntheticNifti({ dims: [8, 8, 8], value: (i) => 100 + i % 53, gzip: false });
  const stack = module.stackSave();
  let expected;
  for (let run = 0; run < 200; run++) {
    const result = await n4.correct({ image, shrink: 1, convergence: [1, 0], bspline: [20, 3] });
    expected ??= result;
    assert.deepEqual(result, expected, `run ${run + 1}`);
    assert.equal(module.stackSave(), stack, `stack after run ${run + 1}`);
  }
});
