import { readFile } from 'node:fs/promises';
import { createAnts2D } from './ants2d.js';

export async function loadNodeAnts2D({ onLog } = {}) {
  const wasmUrl = new URL('../ants2d/wasm/ants2d.wasm', import.meta.url);
  const modUrl = new URL('../ants2d/wasm/ants2d.mjs', import.meta.url);
  const [wasmBinary, { default: createModule }] = await Promise.all([
    readFile(wasmUrl),
    import(modUrl),
  ]);
  return createAnts2D({ createModule, wasmBinary, onLog });
}
