// ANTs N4BiasFieldCorrection (@neurodesk/n4, WebAssembly) for MRI preprocessing, in a worker of
// its own: src/mri-preprocess-worker.js starts it for one correction and terminates it, which
// returns N4's heap (up to about 3.7 GB for a 450³ T1w) before SynthSeg runs.
//
// In:  { image, mask } uncompressed NIfTI bytes (the shifted float32 T1w and its Otsu mask)
// Out: { type: "log", line } … then { type: "done", bias } or { type: "error", message }
import { createN4 } from "@neurodesk/n4";
import n4ModuleUrl from "@neurodesk/n4/module?url";
import n4WasmUrl from "@neurodesk/n4/wasm?url";
import { mriPreprocessN4Arguments } from "@neurodesk/histo2mri/mri-preprocess";

async function fetchBinary(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Cannot load the N4 module (HTTP ${response.status}).`);
  return new Uint8Array(await response.arrayBuffer());
}

self.onmessage = async ({ data }) => {
  try {
    const [wasmBinary, { default: createModule }] = await Promise.all([
      fetchBinary(n4WasmUrl),
      import(/* @vite-ignore */ new URL(n4ModuleUrl, self.location.href).href),
    ]);
    const n4 = await createN4({ createModule, wasmBinary, buildArguments: mriPreprocessN4Arguments, threads: 1,
      onLog: (line) => self.postMessage({ type: "log", line }) });
    const { bias } = await n4.correct({ image: data.image, weight: data.mask });
    self.postMessage({ type: "done", bias }, [bias.buffer]);
  } catch (error) {
    self.postMessage({ type: "error", message: error?.message || String(error) });
  }
};
