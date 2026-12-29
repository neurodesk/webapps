// A module worker that runs the single-threaded Greedy build (wasm-single/), the bytes the Node
// command lines run, so a browser and Node give the same matrix. Serve src/ beside wasm-single/.
//   in:  { id, method, wasm?, ...args }   raw .nii bytes; wasm: moved .wasm URL
//        methods: 'affine' | 'rigid' | 'svf' | 'svfWithInverse' | 'multichannelAffine'
//                 | 'multichannelSvf' | 'multichannelCompositive' | 'reslice' | 'resliceAffine' | 'resliceChain' | 'invertWarp'
//        reslice methods accept optional `harmonizeSform: false` for qform-space transforms.
//   out: { id, result, heapBytes } | { id, error, heapBytes }   result: matrix text, warp, or { warp, inverseWarp }
import init, * as api from "../wasm-single/greedy_rs_wasm.js";
import {
  invertWarpGreedy,
  registerAffineGreedy,
  registerMultichannelAffineGreedy,
  registerMultichannelCompositiveGreedy,
  registerMultichannelSvfGreedy,
  registerRigidGreedy,
  registerSvfGreedy,
  registerSvfWithInverseGreedy,
  resliceAffineGreedy,
  resliceChainGreedy,
  resliceGreedy,
} from "./index.js";

const METHODS = {
  affine: registerAffineGreedy,
  rigid: registerRigidGreedy,
  svf: registerSvfGreedy,
  svfWithInverse: registerSvfWithInverseGreedy,
  multichannelAffine: registerMultichannelAffineGreedy,
  multichannelSvf: registerMultichannelSvfGreedy,
  multichannelCompositive: registerMultichannelCompositiveGreedy,
  reslice: resliceGreedy,
  resliceAffine: resliceAffineGreedy,
  resliceChain: resliceChainGreedy,
  invertWarp: invertWarpGreedy,
};
let ready = null;

self.onmessage = async ({ data: { id, method, wasm, ...args } }) => {
  let exports = null;
  try {
    ready ??= init(wasm ? { module_or_path: wasm } : undefined);
    exports = await ready;
    const register = METHODS[method];
    if (!register) throw new Error(`Unknown Greedy method ${method}.`);
    const result = register({ api, ...args });
    const transfer = [];
    if (result instanceof Uint8Array) transfer.push(result.buffer);
    else if (result && typeof result === "object") {
      if (result.warp instanceof Uint8Array) transfer.push(result.warp.buffer);
      if (result.inverseWarp instanceof Uint8Array) transfer.push(result.inverseWarp.buffer);
    }
    self.postMessage({ id, result, heapBytes: exports.memory.buffer.byteLength }, transfer);
  } catch (error) {
    self.postMessage({ id, error: error?.message ?? String(error), heapBytes: exports?.memory.buffer.byteLength ?? null });
  }
};
