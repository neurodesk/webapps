import { readFile } from 'node:fs/promises';
import createNiftyReg from '../wasm/niftyreg.mjs';
import { createNiftyRegRunner } from './index.js';

export * from './index.js';

let cachedWasmBinary = null;

export async function loadNodeNiftyReg({ onLog = () => {} } = {}) {
  if (!cachedWasmBinary) {
    const wasmUrl = new URL('../wasm/niftyreg.wasm', import.meta.url);
    cachedWasmBinary = new Uint8Array(await readFile(wasmUrl));
  }
  return createNiftyRegRunner({
    createModule: createNiftyReg,
    wasmBinary: cachedWasmBinary,
    onLog,
  });
}
