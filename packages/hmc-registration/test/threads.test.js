import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createHmcRegistration } from "../src/index.js";
import { readMatTransform } from "../src/mat.js";
import { KERNEL, loadHmcRegistration, readHmcRegistrationWasm } from "../src/node.js";
import createModule from "../wasm/hmc-registration.mjs";
import { ARGV, NATIVE_MAT_SHA256, assertRecoversShift } from "./expected.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("loadHmcRegistration rejects invalid thread counts and refuses work after terminate()", async () => {
  for (const threads of [0, -1, 1.5, 129, "4", NaN]) {
    await assert.rejects(loadHmcRegistration({ threads }), RangeError);
  }
  const kernel = await loadHmcRegistration({ threads: 1 });
  kernel.terminate();
  kernel.terminate();
  assert.throws(() => kernel.run(ARGV, {}), /terminated/);
});

test("1 thread spawns 0 pthreads and matches native affine byte-for-byte; 4 ITK pool threads run 4 pthreads and recover the shift", async () => {
  const fixed = await readFile(new URL("./data/fixed.nii", import.meta.url));
  const moving = await readFile(new URL("./data/moving.nii", import.meta.url));
  const wasmBinary = await readHmcRegistrationWasm();

  let mod1;
  let mod4;
  const one = await createHmcRegistration({
    createModule: async (opts) => (mod1 = await createModule(opts)),
    wasmBinary,
    threads: 1,
  });
  const four = await createHmcRegistration({
    createModule: async (opts) => (mod4 = await createModule(opts)),
    wasmBinary,
    threads: 4,
  });
  try {
    const res1 = one.run(ARGV, { "fixed.nii": fixed, "moving.nii": moving });
    assert.equal(sha256(res1.outputs["out0GenericAffine.mat"]), NATIVE_MAT_SHA256);
    assert.equal(mod1.ENV.ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS, "1");
    assert.equal(mod1.PThread?.runningWorkers?.length ?? 0, 0);

    const res4 = four.run(ARGV, { "fixed.nii": fixed, "moving.nii": moving });
    assert.equal(mod4.ENV.ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS, "4");
    assert.equal(mod4.PThread.runningWorkers.length, 4);
    assertRecoversShift(readMatTransform(res4.outputs["out0GenericAffine.mat"]));
  } finally {
    one.terminate();
    four.terminate();
  }
  assert.equal(mod4.PThread.runningWorkers.length, 0);
  assert.equal(mod4.PThread.unusedWorkers.length, 0);
});

test("worker queue recovers from a malformed message and reloads cleanly when threads changes", async () => {
  const fixed = await readFile(new URL("./data/fixed.nii", import.meta.url));
  const moving = await readFile(new URL("./data/moving.nii", import.meta.url));
  const replies = [];
  const saved = { self: globalThis.self, fetch: globalThis.fetch };
  globalThis.self = { postMessage: (message) => replies.push(message) };
  globalThis.fetch = async (url) => new Response(await readFile(new URL(url)));
  try {
    await import("../src/worker.js");
    const kernel = { module: KERNEL.module.href, wasm: KERNEL.wasm.href };
    const p1 = globalThis.self.onmessage({ data: null });
    const p2 = globalThis.self.onmessage({
      data: { id: 2, argv: ARGV, inputs: { "fixed.nii": fixed, "moving.nii": moving }, kernel, threads: 1 },
    });
    const p3 = globalThis.self.onmessage({
      data: { id: 3, argv: ARGV, inputs: { "fixed.nii": fixed, "moving.nii": moving }, kernel, threads: 2 },
    });
    const p4 = globalThis.self.onmessage({
      data: { id: 4, argv: ARGV, inputs: { "fixed.nii": fixed, "moving.nii": moving }, kernel, threads: 1 },
    });
    await Promise.all([p1, p2, p3, p4]);
    assert.equal(replies.length, 4);
    assert.match(replies[0].error, /must be an object/);
    assert.equal(replies[1].id, 2);
    assert.equal(sha256(replies[1].outputs["out0GenericAffine.mat"]), NATIVE_MAT_SHA256);
    assert.equal(replies[2].id, 3);
    assertRecoversShift(readMatTransform(replies[2].outputs["out0GenericAffine.mat"]));
    assert.equal(replies[3].id, 4);
    assert.equal(sha256(replies[3].outputs["out0GenericAffine.mat"]), NATIVE_MAT_SHA256);
  } finally {
    globalThis.self = saved.self;
    globalThis.fetch = saved.fetch;
  }
});
