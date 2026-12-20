// SPDX-License-Identifier: Apache-2.0
// One DenoiseImage, N4 or greedy run of the Node runtime in its own worker thread, so that an abort
// can terminate it (the kernels run synchronously) and its heap is freed when it ends.
//   workerData: { tool: 'denoise' | 'n4', image: Uint8Array }  ->  message: Uint8Array (NIfTI)
//   workerData: { tool: 'n4', image, weight, profile: 'default' }  ->  N4's default settings weighted
//               by `weight` (Synb0-DisCo's T1w), in place of the EPI-reference settings
//   workerData: { tool: 'greedy', method, args }  ->  message: the method's result (@neurodesk/greedy's
//               worker methods, on its single-threaded build: the bytes a browser runs)
import { readFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';

const { tool, image } = workerData;
let output;
if (tool === 'greedy') {
  const { loadGreedySingleThread } = await import('@neurodesk/greedy/single');
  const greedy = await import('@neurodesk/greedy');
  const methods = {
    multichannelAffine: greedy.registerMultichannelAffineGreedy,
    multichannelSvf: greedy.registerMultichannelSvfGreedy,
    resliceAffine: greedy.resliceAffineGreedy,
    resliceChain: greedy.resliceChainGreedy,
  };
  const method = methods[workerData.method];
  if (!method) throw new Error(`Unknown greedy method ${workerData.method}.`);
  output = method({ api: await loadGreedySingleThread(), ...workerData.args });
} else if (tool === 'denoise') {
  const { loadDenoise } = await import('@neurodesk/ants-denoise/node');
  const denoiser = await loadDenoise();
  // DenoiseImage -n Gaussian -s 1 with its default patch (1) and search (2) radii.
  output = await denoiser.denoise({ image, noiseModel: 'Gaussian', shrinkFactor: 1, patchRadius: 1, searchRadius: 2 });
} else if (tool === 'n4') {
  const { createN4, epiReferenceArguments, n4Arguments } = await import('@neurodesk/n4');
  const { default: createModule } = await import('@neurodesk/n4/module');
  const wasmBinary = await readFile(new URL(import.meta.resolve('@neurodesk/n4/wasm')));
  const buildArguments = workerData.profile === 'default' ? n4Arguments : epiReferenceArguments;
  const n4 = await createN4({ createModule, wasmBinary, buildArguments });
  output = (await n4.correct({ image, weight: workerData.weight ?? null })).corrected;
} else {
  throw new Error(`Unknown tool ${tool}.`);
}
const ownBytes = (view) => (view.byteOffset === 0 && view.byteLength === view.buffer.byteLength ? view : view.slice());
if (output instanceof Uint8Array) {
  const bytes = ownBytes(output);
  parentPort.postMessage(bytes, [bytes.buffer]);
} else if (output && typeof output === 'object') {
  // greedy's { warp, inverseWarp }: transfer each Uint8Array buffer rather than cloning.
  const payload = { ...output };
  const transfer = new Set();
  for (const [key, value] of Object.entries(payload)) {
    if (value instanceof Uint8Array) {
      const bytes = ownBytes(value);
      payload[key] = bytes;
      transfer.add(bytes.buffer);
    }
  }
  parentPort.postMessage(payload, [...transfer]);
} else {
  // greedy's matrix text.
  parentPort.postMessage(output);
}
