// Module worker entry: runs antsRegistration, antsApplyTransforms, ImageMath Laplacian, AverageImages, AverageAffineTransform and --apply
// off the main thread (argv[0] selects the program, as for run(argv)).
//
//   const worker = new Worker(new URL("@neurodesk/hmc-registration/worker", import.meta.url), { type: "module" });
//   worker.postMessage({ id, argv, inputs });  // inputs: { "fixed.nii": Uint8Array, ... }
//   worker.onmessage = ({ data }) => ...;      // { id, outputs, log } or { id, error, log }
//
// A message may carry `kernel: { module, wasm }` URLs when a bundler moved the kernel files, and
// optional `threads` (default 1; ITK Pool multi-threader when > 1). The kernel is loaded once,
// after its SHA-256 matches the pinned build, and serves later messages that request the same
// thread count. Changing `threads` terminates the previous kernel's pthreads and loads a new one;
// after an abort the next message loads a new one. Messages run one at a time, in order.
import { createHmcRegistration } from "./index.js";
import { HMC_REGISTRATION_WASM_SHA256 } from "./pin.js";

const DEFAULT_KERNEL = {
  module: new URL("../wasm/hmc-registration.mjs", import.meta.url).href,
  wasm: new URL("../wasm/hmc-registration.wasm", import.meta.url).href,
};

const hex = (buffer) => Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");

async function loadKernel({ module, wasm }, threads) {
  const response = await fetch(wasm);
  if (!response.ok) throw new Error(`Registration WebAssembly did not load (HTTP ${response.status}).`);
  const wasmBinary = new Uint8Array(await response.arrayBuffer());
  if (hex(await crypto.subtle.digest("SHA-256", wasmBinary)) !== HMC_REGISTRATION_WASM_SHA256) throw new Error("Registration WebAssembly checksum mismatch.");
  const { default: createModule } = await import(/* @vite-ignore */ module);
  if (typeof createModule !== "function") throw new Error("Registration module did not load.");
  return createHmcRegistration({ createModule, wasmBinary, threads });
}

let kernel = null;
let kernelThreads = null;
let queue = Promise.resolve();

async function handle(data) {
  let id;
  try {
    if (!data || typeof data !== "object") throw new TypeError("Registration worker message must be an object.");
    const { argv, inputs = {}, threads = 1 } = data;
    id = data.id;
    if (kernel && kernelThreads !== threads) {
      const previous = await kernel.catch(() => null);
      previous?.terminate?.();
      kernel = null;
      kernelThreads = null;
    }
    if (!kernel) {
      kernelThreads = threads;
      kernel = loadKernel({ ...DEFAULT_KERNEL, ...data.kernel }, threads).catch((error) => {
        kernel = null;
        kernelThreads = null;
        throw error;
      });
    }
    const { outputs, log } = (await kernel).run(argv, inputs);
    const buffers = new Set(Object.values(outputs).map((bytes) => bytes.buffer));
    self.postMessage({ id, outputs, log }, [...buffers]);
  } catch (error) {
    if (error?.aborted) {
      kernel = null;
      kernelThreads = null;
    }
    self.postMessage({ id, error: error?.message ?? String(error), log: Array.isArray(error?.log) ? error.log : [] });
  }
}

self.onmessage = ({ data }) => {
  queue = queue.catch(() => {}).then(() => handle(data));
  return queue;
};
