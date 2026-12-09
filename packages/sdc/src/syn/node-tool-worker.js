// SPDX-License-Identifier: Apache-2.0
// One DenoiseImage, N4 or greedy run of the Node runtime in its own worker thread, so that an abort
// can terminate it (the kernels run synchronously) and its heap is freed when it ends.
//   workerData: { tool: 'denoise' | 'n4', image: Uint8Array }  ->  message: Uint8Array (NIfTI)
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
  const { createN4, epiReferenceArguments } = await import('@neurodesk/n4');
  const { default: createModule } = await import('@neurodesk/n4/module');
  const wasmBinary = await readFile(new URL(import.meta.resolve('@neurodesk/n4/wasm')));
  const n4 = await createN4({ createModule, wasmBinary, buildArguments: epiReferenceArguments });
  output = (await n4.correct({ image })).corrected;
} else {
  throw new Error(`Unknown tool ${tool}.`);
}
if (output instanceof Uint8Array) {
  const bytes = output.byteOffset === 0 && output.byteLength === output.buffer.byteLength ? output : output.slice();
  parentPort.postMessage(bytes, [bytes.buffer]);
} else {
  // greedy's matrix text, or its { warp, inverseWarp }.
  parentPort.postMessage(output);
}
