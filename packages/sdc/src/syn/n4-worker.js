// SPDX-License-Identifier: Apache-2.0
// Module worker for one N4 run (browser runtimes of the SyN-SDC and Synb0-DisCo pipelines): the
// EPI-reference settings by default, or N4's default settings weighted by a brain mask for
// Synb0-DisCo's T1w. N4 is synchronous, so it runs here; the page terminates the worker to cancel.
//   in:  { image: Uint8Array, kernel: { module, wasm? }, weight?: Uint8Array, profile?: 'epi' | 'default' }
//        kernel: the @neurodesk/n4 module and wasm URLs;
//        without `wasm` the module loads the n4-bias.wasm beside it (new URL("n4-bias.wasm"),
//        which the composite site can point at its shared copy)
//   out: { output: Uint8Array } or { error }
import { createN4, epiReferenceArguments, n4Arguments } from '@neurodesk/n4';

self.onmessage = async ({ data }) => {
  try {
    const { default: createModule } = await import(/* @vite-ignore */ data.kernel.module);
    let wasmBinary;
    if (data.kernel.wasm) {
      const response = await fetch(data.kernel.wasm);
      if (!response.ok) throw new Error(`The N4 WebAssembly did not load (HTTP ${response.status}).`);
      wasmBinary = new Uint8Array(await response.arrayBuffer());
    }
    const buildArguments = data.profile === 'default' ? n4Arguments : epiReferenceArguments;
    const n4 = await createN4({ createModule, wasmBinary, buildArguments });
    const { corrected } = await n4.correct({ image: data.image, weight: data.weight ?? null });
    const output = corrected.slice();
    self.postMessage({ output }, [output.buffer]);
  } catch (error) {
    self.postMessage({ error: error?.message ?? String(error) });
  }
};
