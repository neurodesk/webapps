import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createRegistration } from '../src/index.js';
import { loadRegistration, readRegistrationWasm } from '../src/node.js';
import createModule from '../wasm/syncro-registration.mjs';
import { syntheticNifti } from '../../../test-utils/nifti-fixture.mjs';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function shiftedPair() {
  const make = (dx) => new Uint8Array(syntheticNifti({
    dims: [20, 20, 20],
    pixdim: [2, 2, 2],
    gzip: false,
    value: (i) => {
      const x = i % 20;
      const y = Math.floor(i / 20) % 20;
      const z = Math.floor(i / 400);
      const r2 = (x - 10 - dx) ** 2 + (y - 10) ** 2 + (z - 10) ** 2;
      return Math.exp(-r2 / 18) * 100;
    },
  }));
  return { fixed: make(0), moving: make(1.5) };
}

test('loadRegistration validates thread count and refuses work after terminate()', async () => {
  for (const threads of [0, -2, 2.5, 129, '2', NaN]) {
    await assert.rejects(loadRegistration({ threads }), RangeError);
  }
  const reg = await loadRegistration({ threads: 1 });
  reg.terminate();
  reg.terminate();
  const { fixed, moving } = shiftedPair();
  assert.throws(() => reg.registerWithArgs({
    fixed,
    moving,
    buildArgs: (f, m, prefix, out) => [
      '--dimensionality', '3', '--float', '1', '--random-seed', '42',
      '--metric', `mattes[${f},${m},1,32]`,
      '--transform', 'Translation[0.1]',
      '--convergence', '[10,1e-6,5]',
      '--shrink-factors', '1', '--smoothing-sigmas', '0',
      '--output', `[${prefix},${out}]`,
    ],
  }), /terminated/);
});

test('1 thread runs 0 pthreads deterministically; 4 ITK pool threads run 4 pthreads and tear down on terminate()', async () => {
  const { fixed, moving } = shiftedPair();
  const wasmBinary = await readRegistrationWasm();
  const buildArgs = (f, m, prefix, out) => [
    '--dimensionality', '3', '--float', '1', '--random-seed', '42',
    '--metric', `mattes[${f},${m},1,32]`,
    '--transform', 'Translation[0.1]',
    '--convergence', '[20,1e-6,5]',
    '--shrink-factors', '1', '--smoothing-sigmas', '0',
    '--output', `[${prefix},${out}]`,
  ];
  let mod1;
  let mod4;
  const oneA = await createRegistration({
    createModule: async (opts) => (mod1 = await createModule(opts)),
    wasmBinary,
    threads: 1,
  });
  const oneB = await loadRegistration();
  const four = await createRegistration({
    createModule: async (opts) => (mod4 = await createModule(opts)),
    wasmBinary,
    threads: 4,
  });
  try {
    const a = oneA.registerWithArgs({ fixed, moving, buildArgs });
    const b = oneB.registerWithArgs({ fixed, moving, buildArgs });
    assert.equal(sha256(a.warped), sha256(b.warped));
    assert.equal(sha256(a.transforms['0GenericAffine.mat']), sha256(b.transforms['0GenericAffine.mat']));
    assert.equal(mod1.ENV.ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS, '1');
    assert.equal(mod1.PThread?.runningWorkers?.length ?? 0, 0);

    const c = four.registerWithArgs({ fixed, moving, buildArgs });
    assert.equal(mod4.ENV.ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS, '4');
    assert.equal(mod4.PThread.runningWorkers.length, 4);
    assert.ok(c.transforms['0GenericAffine.mat'].byteLength > 0);
    const va = new Float32Array(a.warped.buffer, a.warped.byteOffset + 352);
    const vc = new Float32Array(c.warped.buffer, c.warped.byteOffset + 352);
    assert.equal(vc.length, va.length);
    let maxDiff = 0;
    for (let i = 0; i < va.length; i++) maxDiff = Math.max(maxDiff, Math.abs(va[i] - vc[i]));
    assert.ok(maxDiff < 1.0, `4-thread registration maxDiff ${maxDiff} exceeded 1% of peak intensity`);
  } finally {
    oneA.terminate();
    oneB.terminate();
    four.terminate();
  }
  assert.equal(mod4.PThread.runningWorkers.length, 0);
  assert.equal(mod4.PThread.unusedWorkers.length, 0);
});
