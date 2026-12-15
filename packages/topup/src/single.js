import { readFile } from "node:fs/promises";

const GLUE = new URL("../wasm-single/topup_rs_wasm.js", import.meta.url);
const BINARY = new URL("../wasm-single/topup_rs_wasm_bg.wasm", import.meta.url);

/**
 * The single-threaded topup WebAssembly build for Node, with the threaded build's exports (except
 * initThreadPool) and the same results byte for byte. memoryBytes() is its heap.
 */
export async function loadTopupSingleThread({ glue = GLUE, binary = BINARY } = {}) {
  const api = await import(glue.toString());
  const exports = api.initSync({ module: await readFile(binary) });
  return { ...api, memoryBytes: () => exports.memory.buffer.byteLength };
}
